"""Local daemon discovery; stdio clients do not own render-worker lifetimes."""

from __future__ import annotations

import json
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import httpx

from .config import read_config
from .errors import ChromaError
from .project_storage import inspect_workspace


def endpoint(root: Path) -> dict[str, Any]:
    try:
        info = json.loads((root / "server.json").read_text())
        if not isinstance(info, dict) or info.get("workspace") != str(root.resolve()):
            raise ValueError("Workspace mismatch")
        # Discovery files are data from the selected folder. Only the literal
        # loopback origin written by serve may receive native credentials.
        match = re.fullmatch(r"http://127\.0\.0\.1:([0-9]{1,5})", str(info.get("url", "")))
        if (not match or not 1 <= int(match[1]) <= 65535
                or type(info.get("pid")) is not int or info["pid"] <= 0
                or not isinstance(info.get("token"), str) or not info["token"]):
            raise ValueError("Invalid daemon record")
        return info
    except (OSError, ValueError, KeyError) as exc:
        raise ChromaError("daemon_offline", "Start chromascript serve for this workspace") from exc


def verify_health(info: dict[str, Any], response: httpx.Response) -> None:
    """Check the unauthenticated response against the exact record used for the POST."""
    try:
        health = response.json() if response.is_success else None
    except ValueError:
        health = None
    if isinstance(health, dict) and health.get("workspace") == info["workspace"]:
        if type(health.get("pid")) is int and health["pid"] == info["pid"]:
            return
        # Pre-desktop daemons reported their workspace but no process ID.
        if "pid" not in health and "desktop_protocol" not in health and "desktop_protocol" not in info:
            return
    raise ChromaError("daemon_offline", "Local listener does not match this workspace service")


def live_endpoint(root: Path) -> dict[str, Any]:
    info = endpoint(root)
    try:
        response = httpx.get(info["url"] + "/health", timeout=0.8, trust_env=False)
    except httpx.HTTPError as exc:
        raise ChromaError("daemon_offline", "Local service health check failed") from exc
    verify_health(info, response)
    return info


def ensure_daemon(root: Path) -> dict[str, Any]:
    root = root.resolve()
    try:
        return live_endpoint(root)
    except ChromaError:
        pass
    config = read_config()
    # Ports are workspace-specific: an explicit CLI workspace must not take over
    # the port configured for another desktop window.
    port = config.port if config and config.port and config.workspace == root else 8765
    if inspect_workspace(root) == "new":
        from .store import Store

        # Establish the same workspace schema as serve before creating daemon.log,
        # so the child can distinguish our bootstrap log from an unrelated file.
        Store(root)
    log_path = root / "daemon.log"
    with log_path.open("ab") as log:
        # Match manual serve's fixed web address; never silently choose a random port.
        subprocess.Popen(
            [
                sys.executable,
                "-m",
                "chromascript.cli",
                "--workspace",
                str(root),
                "serve",
                "--port",
                str(port),
            ],
            stdout=log,
            stderr=log,
            start_new_session=True,
        )
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        try:
            return live_endpoint(root)
        except ChromaError:
            pass
        time.sleep(0.2)
    raise ChromaError("daemon_start", "Daemon did not become ready; inspect workspace/daemon.log")


def operation_timeout(operation: str) -> float | httpx.Timeout:
    """Keep CLI and MCP deadlines aligned with operations owned by the daemon."""
    if operation == "choose_export_directory":
        # The native panel allows five minutes. Include time to return its result.
        return 330
    if operation in {
        "wait_for_clip_feedback", "render_motion_output_preview", "render_motion_frame",
        "render_work_thumbnails", "export_artifact", "export_project_folder",
        "migrate_workspace_storage", "create_audition", "create_audio", "import_audio",
        "create_music", "inspect_soundfont", "review_audio", "generate_speech",
        "generate_music", "analyze_media",
    }:
        # Preserve a bounded connection timeout while the service manages long reads.
        return httpx.Timeout(60, read=None)
    return 60


def call(
    root: Path, name: str, arguments: dict[str, Any], autostart: bool = True
) -> dict[str, Any]:
    operation = name.removeprefix("chromascript.")
    try:
        info = live_endpoint(root)
    except ChromaError:
        if not autostart:
            raise
        # Discovery is read-only, including when a different service has reused the port.
        info = ensure_daemon(root)

    def post(server: dict[str, Any]) -> httpx.Response:
        return httpx.post(
            server["url"] + "/api/operations/" + operation,
            json=arguments,
            headers={"Authorization": "Bearer " + server["token"]},
            trust_env=False,
            timeout=operation_timeout(operation),
        )

    try:
        response = post(info)
    except httpx.ConnectError:
        if not autostart:
            raise
        # Only failure to establish the connection proves the request never
        # reached the service. Re-read its port/token after a restart, once.
        response = post(ensure_daemon(root))
    data = response.json()
    if not response.is_success:
        error = data.get("error", {})
        raise ChromaError(
            error.get("code", "http_error"),
            error.get("message", response.text),
            **error.get("details", {}),
        )
    return data
