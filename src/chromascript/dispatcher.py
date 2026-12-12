"""One bounded worker per workspace; independent processes outlive MCP connections."""

from __future__ import annotations

import fcntl
import subprocess
import sys
import threading
from typing import Any

import psutil

from .store import Store, now


class Dispatcher:
    def __init__(self, store: Store):
        self.store = store
        self.stop_event = threading.Event()
        self.wake = threading.Event()
        self.children: dict[str, subprocess.Popen[Any]] = {}
        self.lock_file = (store.root / "dispatcher.lock").open("a")
        fcntl.flock(self.lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self.thread = threading.Thread(
            target=self.loop, daemon=True, name="chromascript-dispatcher"
        )

    def start(self) -> None:
        self.thread.start()

    def close(self) -> None:
        # Do not kill independent workers on a transport/server shutdown.
        self.stop_event.set()
        self.wake.set()
        self.thread.join(timeout=3)
        self.lock_file.close()

    def loop(self) -> None:
        while not self.stop_event.is_set():
            self.wake.clear()
            try:
                self.tick()
            except Exception as exc:
                print(f"Dispatcher: {exc}", file=sys.stderr, flush=True)
            # Commits wake the queue immediately. Still check for missed worker
            # notifications and orphaned processes after a daemon restart.
            if not self.stop_event.is_set():
                self.wake.wait(0.5 if self.children else 2.0)

    def tick(self) -> None:
        # Recover committed worker signals even when the final HTTP notification
        # failed and the browser's SSE connection is still healthy.
        self.store.flush_job_notifications()
        for id, child in list(self.children.items()):
            if child.poll() is not None:
                del self.children[id]
        running = False
        jobs, queued = self.store.dispatch_candidates()
        for job in jobs:
            alive = False
            try:
                p = psutil.Process(job["pid"])
                alive = (
                    p.is_running()
                    and p.status() != psutil.STATUS_ZOMBIE
                    and abs(p.create_time() - (job["process_started"] or 0)) < 0.1
                )
            except (psutil.NoSuchProcess, TypeError, psutil.AccessDenied):
                pass
            if alive:
                running = True
            else:
                # The worker may finish after the queue read but before this transaction.
                # Only interrupt the same still-running process we actually checked.
                def interrupt_if_current(
                    j: dict[str, Any], observed: dict[str, Any] = job
                ) -> dict[str, Any]:
                    if (
                        j["status"] != "running"
                        or j.get("pid") != observed.get("pid")
                        or j.get("process_started") != observed.get("process_started")
                    ):
                        return j
                    return {
                        **j,
                        "status": "interrupted",
                        "stage": "interrupted",
                        "updated_at": now(),
                    }

                current = self.store.update("job", job["id"], interrupt_if_current)
                running = running or current["status"] == "running"
        if running:
            return
        # Reuse this tick's queue snapshot. The transactional claim below still
        # checks for cancellation, and later submissions enter the next tick.
        if queued is None:
            return
        job = queued
        path = self.store.file(f"jobs/{job['id']}/worker.log")
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("ab") as log:
            child = subprocess.Popen(
                [sys.executable, "-m", "chromascript.worker", str(self.store.root), job["id"]],
                stdout=log,
                stderr=log,
                start_new_session=True,
            )
        self.children[job["id"]] = child
        born = psutil.Process(child.pid).create_time()

        # Only attach PID to a still-queued job. Cancellation racing dispatch also
        # terminates the new process before it can perform substantial work.
        def claim(j: dict[str, Any]) -> dict[str, Any]:
            if j["status"] != "queued":
                child.terminate()
                return j
            return {
                **j,
                "status": "running",
                "stage": "starting",
                "pid": child.pid,
                "process_started": born,
                "updated_at": now(),
            }

        self.store.update("job", job["id"], claim)
