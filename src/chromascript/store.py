"""SQLite state and immutable snapshots survive transport and daemon restarts."""

from __future__ import annotations

import fcntl
import heapq
import json
import logging
import sqlite3
import time
from collections.abc import Iterator
from contextlib import ExitStack, closing, contextmanager
from datetime import datetime, timezone
from itertools import islice
from pathlib import Path
from typing import Any, Callable, Literal
from uuid import uuid4

import httpx

from .errors import ChromaError

# Partial indexes keep the hot queue and history scans off scene and snapshot
# blobs. SQLite stores rowid last, preserving the original insertion order.
JOB_TIME = (
    "coalesce(json_extract(data,'$.created_at'),json_extract(data,'$.updated_at'),"
    "json_extract(data,'$.checked_at'),'')"
)
ACTIVE_JOBS = "json_extract(data,'$.status') IN ('queued','running')"
PAGE_DATABASES = 12
JOB_INDEXES = f"""
CREATE INDEX IF NOT EXISTS jobs_by_row ON records(kind) WHERE kind='job';
CREATE INDEX IF NOT EXISTS jobs_by_project ON records(json_extract(data,'$.project_id')) WHERE kind='job';
CREATE INDEX IF NOT EXISTS active_jobs ON records(kind) WHERE kind='job' AND {ACTIVE_JOBS};
CREATE INDEX IF NOT EXISTS active_job_ids ON records(kind,id) WHERE kind='job' AND {ACTIVE_JOBS};
CREATE INDEX IF NOT EXISTS artifacts_by_row ON records(kind) WHERE kind='artifact';
CREATE INDEX IF NOT EXISTS artifacts_by_project ON records(json_extract(data,'$.project_id')) WHERE kind='artifact';
CREATE INDEX IF NOT EXISTS artifacts_by_job ON records(json_extract(data,'$.job_id')) WHERE kind='artifact';
CREATE INDEX IF NOT EXISTS scenes_by_project ON records(kind,json_extract(data,'$.project_id'))
    WHERE kind='scene' OR kind='motion_scene';
CREATE INDEX IF NOT EXISTS revisions_by_scene ON records(json_extract(data,'$.scene_id'))
    WHERE kind='revision';
CREATE INDEX IF NOT EXISTS feedback_by_project ON records(
    json_extract(data,'$.project_id'),json_extract(data,'$.seq'),id,json_extract(data,'$.updated_at')
) WHERE kind='clip_feedback';
"""
PROJECT_JOB_INDEXES = JOB_INDEXES + f"""
CREATE INDEX IF NOT EXISTS jobs_by_time ON records({JOB_TIME}) WHERE kind='job';
CREATE INDEX IF NOT EXISTS artifacts_by_time ON records({JOB_TIME}) WHERE kind='artifact';
CREATE INDEX IF NOT EXISTS scenes_by_time ON records(kind,json_extract(data,'$.project_id'),{JOB_TIME})
    WHERE kind='scene' OR kind='motion_scene';
CREATE INDEX IF NOT EXISTS revisions_by_time ON records(json_extract(data,'$.scene_id'),{JOB_TIME})
    WHERE kind='revision';
"""

# The Dock needs a label, not the full settings, presets or artifacts.
JOB_SUMMARY = """json_object('id',id,'project_id',json_extract(data,'$.project_id'),
    'status',json_extract(data,'$.status'),'kind',json_extract(data,'$.kind'),
    'progress',json_extract(data,'$.progress'),'scene_id',json_extract(data,'$.scene_id'),
    'export_path',json_extract(data,'$.export_path'),
    'name',coalesce(json_extract(data,'$.name'),CASE WHEN json_extract(data,'$.export_path')
        IS NULL THEN json_extract(data,'$.outputs[0].name') END))"""


def record_time(record: dict[str, Any]) -> str:
    return str(record.get("created_at", record.get("updated_at", record.get("checked_at", ""))))


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def identifier() -> str:
    return uuid4().hex


def canonical(value: Any) -> str:
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    )


class Store:
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "state.sqlite3"
        self.on_job_change: Callable[[dict[str, Any]], None] | None = None
        self.preview_busy_until = 0.0
        self._last_progress: tuple[str, float] | None = None
        with self.connect() as connection:
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute(
                "CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id))"
            )
            connection.executescript(JOB_INDEXES)
            connection.execute(
                "CREATE TABLE IF NOT EXISTS requests (key TEXT PRIMARY KEY, hash TEXT NOT NULL, job_id TEXT NOT NULL)"
            )
            connection.execute(
                "CREATE TABLE IF NOT EXISTS job_notifications (job_id TEXT PRIMARY KEY, token TEXT NOT NULL)"
            )

            # Shared by all project databases. Keep the last assigned cursor even
            # when a project folder with the most recent feedback goes offline.
            connection.execute(
                "CREATE TABLE IF NOT EXISTS clip_feedback_clock (id INTEGER PRIMARY KEY CHECK(id=1), seq INTEGER NOT NULL)"
            )

        # A copied project folder can rebuild an absent management database;
        # the project files remain authoritative and credentials stay global.
        if not self.partitioned and any((self.root / name).is_dir() for name in ('项目', '已归档')):
            with self.connect() as connection:
                if not connection.execute('SELECT 1 FROM records LIMIT 1').fetchone():
                    from .project_storage import CATALOG, LAYOUT
                    connection.executescript(CATALOG)
                    connection.execute("INSERT OR IGNORE INTO workspace_meta VALUES ('layout',?)", (LAYOUT,))

    @property
    def partitioned(self) -> bool:
        # Read the small layout flag rather than caching it across an online migration.
        if not self.path.exists():
            return False
        with closing(sqlite3.connect(self.path)) as db:
            try:
                row = db.execute("SELECT value FROM workspace_meta WHERE key='layout'").fetchone()
            except sqlite3.OperationalError:
                return False
        return bool(row and row[0] == 'project-folders-v1')

    def project_directory(self, project_id: str) -> Path:
        from .project_storage import project_dirs
        if not self.partitioned:
            raise ChromaError('project_layout', '请先迁移项目目录布局。')
        directory = project_dirs(self).get(project_id)
        if directory is None:
            raise ChromaError('project_offline', '项目文件夹不存在或未登记，请恢复文件夹；不会新建空数据库。', project_id=project_id)
        return directory

    def prepare_project(self, project: dict[str, Any]) -> Path | None:
        if not self.partitioned:
            return None
        from .project_storage import prepare_project
        return prepare_project(self, project)

    def project_file(self, project_id: str, logical: str, name: str | None = None) -> Path:
        from .project_storage import project_file
        return project_file(self, project_id, logical, name)

    def relative_file(self, path: Path) -> str:
        from .project_storage import logical_path
        return logical_path(self, path)

    def connect(
        self, project_id: str | None = None, *, track_changes: bool = True,
    ) -> sqlite3.Connection:
        if project_id is not None and self.partitioned:
            from .project_storage import connect_project
            return connect_project(
                self, project_id, self.project_directory(project_id), track_changes=track_changes,
            )
        return sqlite3.connect(self.path, timeout=30)

    def _sources(
        self, project_id: str | None = None, *, include_workspace: bool = False
    ) -> Iterator[tuple[str, Path]]:
        from .project_storage import project_dirs

        # Discover once per scan. Filtered catalogues include legacy records and
        # skip offline folders, whereas a direct project read reports offline.
        if project_id is not None and not include_workspace and self.partitioned:
            yield project_id, self.project_directory(project_id)
            return
        directories = project_dirs(self) if self.partitioned else {}
        yield "", self.root
        for pid, directory in directories.items():
            if project_id is None or pid == project_id:
                yield pid, directory

    @contextmanager
    def _existing_database(
        self, owner: str, directory: Path, *, track_changes: bool = False
    ) -> Iterator[sqlite3.Connection]:
        from .project_storage import connect_project

        if owner:
            with connect_project(self, owner, directory, track_changes=track_changes) as db:
                yield db
            return
        with closing(sqlite3.connect(self.path.as_uri() + "?mode=rw", uri=True, timeout=30)) as db, db:
            yield db

    def scan_databases(
        self, project_id: str | None = None, *, include_workspace: bool = False,
        track_changes: bool = True,
    ) -> Iterator[tuple[str | None, sqlite3.Connection]]:
        """Visit existing databases once, retaining the directory map only for this scan."""
        for owner, directory in self._sources(project_id, include_workspace=include_workspace):
            with self._existing_database(owner, directory, track_changes=track_changes) as db:
                yield owner or None, db

    def database_owners(self) -> list[str | None]:
        if not self.partitioned:
            return [None]
        from .project_storage import project_dirs
        return [None, *project_dirs(self)]

    @contextmanager
    def _record_database(
        self, kind: str, identity: str, *, track_changes: bool = False,
    ) -> Iterator[tuple[str | None, sqlite3.Connection]]:
        """Use the verified connection for the read or transaction that follows."""
        if not self.partitioned:
            with self._existing_database("", self.root) as db:
                yield None, db
            return
        # Empty projects normally have no saved timeline or pipeline yet.
        # Their identity is the project ID, so a missing derived index entry
        # does not require a scan of unrelated databases.
        if kind in ("audio_timeline", "subtitle_timeline", "pipeline", "sequence"):
            directory = self.project_directory(identity)
            with self._existing_database(identity, directory, track_changes=track_changes) as db:
                yield identity, db
            return
        with closing(self.connect()) as db:
            cached = db.execute('SELECT project_id FROM record_index WHERE kind=? AND id=?', (kind, identity)).fetchone()
        if cached:
            # An offline project is an explicit error, never a fallback write to workspace.
            pid = str(cached[0])
            directory = self.project_directory(pid)
            with self._existing_database(pid, directory, track_changes=track_changes) as db:
                if db.execute('SELECT 1 FROM records WHERE kind=? AND id=?', (kind, identity)).fetchone():
                    yield pid, db
                    return
        # A restored project can be missing from the derived record index.
        # Keep the with-block here: breaking out of a scan generator would
        # send GeneratorExit to an outstanding write transaction.
        for owner, directory in self._sources():
            with self._existing_database(owner, directory, track_changes=track_changes) as db:
                if db.execute('SELECT 1 FROM records WHERE kind=? AND id=?', (kind, identity)).fetchone():
                    yield owner or None, db
                    return
        with self._existing_database("", self.root) as db:
            yield None, db

    def locate(self, kind: str, identity: str) -> str | None:
        if not self.partitioned:
            return None
        with self._record_database(kind, identity) as (owner, _):
            return owner

    def owner(self, kind: str, identity: str, value: dict[str, Any]) -> str | None:
        if not self.partitioned:
            return None
        if kind in ('project', 'pipeline', 'audio_timeline', 'sequence'):
            return identity
        if value.get('project_id'):
            return str(value['project_id'])
        for related, rid in (('scene', value.get('scene_id')), ('motion_scene', value.get('scene_id')), ('job', value.get('job_id')), ('job', identity)):
            if rid:
                owner = self.locate(related, rid)
                if owner:
                    return owner
        return self.locate(kind, identity)

    def legacy_record(self, kind: str, identity: str) -> tuple[str] | None:
        # Unattributed old paid requests remain global to preserve no-resubmit guarantees.
        with self.connect() as db:
            return db.execute('SELECT data FROM records WHERE kind=? AND id=?', (kind, identity)).fetchone()

    def project_records(self, project_id: str) -> list[tuple[str, str, str]]:
        with self.connect(project_id) as db:
            return db.execute('SELECT kind,id,data FROM records ORDER BY kind,id').fetchall()

    def get(self, kind: str, id: str) -> dict[str, Any]:
        with self._record_database(kind, id) as (_, connection):
            record = connection.execute(
                "SELECT data FROM records WHERE kind=? AND id=?", (kind, id)
            ).fetchone()
        if not record:
            raise ChromaError("not_found", f"{kind} {id} does not exist")
        return json.loads(record[0])

    def work_revision(
        self, kind: Literal["scene", "motion_scene"], scene_id: str, revision_id: str | None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        # Work and immutable revision share an owner. Resolve both in a single
        # read instead of rediscovering every project directory for the revision.
        history = "revision" if kind == "scene" else "motion_revision"
        with self._record_database(kind, scene_id) as (_, db):
            row = db.execute(
                """SELECT work.data, rev.data FROM records work
                   LEFT JOIN records rev ON rev.kind=?
                    AND rev.id=coalesce(?, json_extract(work.data,'$.revision_id'))
                   WHERE work.kind=? AND work.id=?""",
                (history, revision_id or None, kind, scene_id),
            ).fetchone()
        if not row:
            raise ChromaError("not_found", f"{kind} {scene_id} does not exist")
        record = json.loads(row[0])
        # Preserve the caller's revision_mismatch error for an explicit ID
        # owned by a different project, as well as legacy record lookup.
        if row[1] is None:
            return record, self.get(history, revision_id or record["revision_id"])
        return record, json.loads(row[1])

    def motion_unchanged(self, scene_id: str, revision_id: str, reviewed_at: str | None) -> bool:
        # Check the live pointer, revision and attestation together on the same
        # verified connection. No source graph or embedded asset crosses SQLite.
        with self._record_database("motion_scene", scene_id) as (_, db):
            row = db.execute(
                """SELECT json_extract(review.data,'$.reviewed_at')
                   FROM records work
                   JOIN records revision ON revision.kind='motion_revision'
                     AND revision.id=json_extract(work.data,'$.revision_id')
                   LEFT JOIN records review ON review.kind='motion_color_review'
                     AND review.id=revision.id
                   WHERE work.kind='motion_scene' AND work.id=? AND revision.id=?""",
                (scene_id, revision_id),
            ).fetchone()
        return row is not None and row[0] == reviewed_at

    def put(self, kind: str, id: str, value: dict[str, Any]) -> dict[str, Any]:
        if kind == 'project':
            self.prepare_project(value)
        with self.connect(self.owner(kind, id, value)) as connection:
            connection.execute(
                "INSERT INTO records VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data",
                (kind, id, canonical(value)),
            )
            notification = self._queue_job_change(connection, id) if kind == "job" else None
        if kind == "job":
            assert notification is not None
            self.notify_job(value, notification)
        return value

    def update(
        self, kind: str, id: str, change: Callable[[dict[str, Any]], dict[str, Any]]
    ) -> dict[str, Any]:
        with self._record_database(kind, id, track_changes=True) as (_, connection):
            connection.execute("BEGIN IMMEDIATE")
            record = connection.execute(
                "SELECT data FROM records WHERE kind=? AND id=?", (kind, id)
            ).fetchone()
            if not record:
                raise ChromaError("not_found", f"{kind} {id} does not exist")
            value = change(json.loads(record[0]))
            connection.execute(
                "UPDATE records SET data=? WHERE kind=? AND id=?", (canonical(value), kind, id)
            )
            notification = self._queue_job_change(connection, id) if kind == "job" else None
        if kind == "job":
            assert notification is not None
            self.notify_job(value, notification)
        return value

    def _queue_job_change(self, connection: sqlite3.Connection, job_id: str) -> str:
        # The outbox commits with the job, so a worker exit or failed HTTP hop
        # cannot lose its terminal update. Coalesce progress to one row per job.
        token = identifier()
        connection.execute(
            "INSERT INTO job_notifications VALUES (?,?) "
            "ON CONFLICT(job_id) DO UPDATE SET token=excluded.token",
            (job_id, token),
        )
        return token

    def job_signal(self, job_id: str) -> dict[str, Any]:
        # A worker notification invalidates the editor's own read. Only the
        # committed routing fields and status are needed at this boundary.
        with self._record_database("job", job_id) as (_, db):
            row = db.execute(
                "SELECT json_extract(data,'$.project_id'), json_extract(data,'$.kind'), "
                "json_extract(data,'$.status') FROM records WHERE kind='job' AND id=?", (job_id,),
            ).fetchone()
        if row is None:
            raise ChromaError("not_found", f"job {job_id} does not exist")
        return {"id": job_id, "project_id": row[0], "kind": row[1], "status": row[2]}

    def flush_job_notifications(self) -> None:
        if self.on_job_change is not None:
            for _, db in self.scan_databases(track_changes=False):
                self._flush_notifications(db)

    def _flush_notifications(self, db: sqlite3.Connection) -> None:
        publish = self.on_job_change
        if publish is None:
            return
        pending = db.execute(
            "SELECT r.data, n.job_id, n.token FROM job_notifications n "
            "CROSS JOIN records r ON r.kind='job' AND r.id=n.job_id LIMIT 128"
        ).fetchall()
        if not pending:
            return
        for data, _, _ in pending:
            publish(json.loads(data))
        # Publish outside the write transaction. Acknowledge only the tokens
        # observed in this database so concurrent worker updates survive.
        db.executemany(
            "DELETE FROM job_notifications WHERE job_id=? AND token=?",
            [(job_id, token) for _, job_id, token in pending],
        )
        # Release the write lock before opening the dispatcher's read snapshot.
        db.commit()

    def notify_job(self, job: dict[str, Any], notification: str) -> None:
        # Notify only after COMMIT: a browser responding to the signal must see
        # the corresponding durable state. In-daemon writes need no HTTP hop.
        if self.on_job_change:
            self.on_job_change(job)
            self._ack_job_change(job["id"], notification)
            return
        # Several tile callbacks may commit before the editor can repaint.
        # The outbox retains the newest version even if this worker exits.
        # Never delay queued, completed, cancelled or failed notifications.
        if job.get("status") == "running":
            stamp = time.monotonic()
            last = self._last_progress
            if last and last[0] == job["id"] and stamp - last[1] < 0.1:
                return
            self._last_progress = (job["id"], stamp)
        try:
            info = json.loads((self.root / "server.json").read_text())
        except (OSError, ValueError):
            return
        if info.get("workspace") != str(self.root) or not info.get("job_events"):
            return
        # Independent render workers signal the owning daemon over authenticated
        # loopback HTTP. Failures leave the committed outbox entry for the daemon
        # to publish even after this worker exits; rendering never waits for retry.
        try:
            response = httpx.post(
                info["url"] + "/api/job-events",
                json={"job_id": job["id"]},
                headers={"Authorization": "Bearer " + info["token"]},
                timeout=1,
                trust_env=False,
            )
            response.raise_for_status()
            # Missing/expired feedback lets detached workers run at full speed.
            self.preview_busy_until = (
                time.monotonic() + 0.5 if response.headers.get("X-Preview-Busy") == "1" else 0.0
            )
            self._ack_job_change(job["id"], notification)
        except (httpx.HTTPError, KeyError) as exc:
            logging.getLogger(__name__).warning("Job notification unavailable: %s", type(exc).__name__)

    def _ack_job_change(self, job_id: str, token: str) -> None:
        # A newer commit can race delivery. Acknowledge only the version sent,
        # never delete the replacement notification for the same job.
        with self._record_database("job", job_id) as (_, connection):
            connection.execute(
                "DELETE FROM job_notifications WHERE job_id=? AND token=?", (job_id, token)
            )

    def dispatch_candidates(
        self, *, flush_notifications: bool = False,
    ) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
        """Check every live worker but materialize only the oldest queued job per database."""
        partitioned = self.partitioned
        order = f"{JOB_TIME}, rowid" if partitioned else "rowid"
        # Keep the partial-index predicate explicit even for one status: the
        # SQLite planner cannot infer it from an equality on the JSON field.
        query = (
            f"SELECT data FROM records WHERE kind='job' AND {ACTIVE_JOBS} "
            "AND json_extract(data,'$.status')=?"
        )
        running: list[dict[str, Any]] = []
        oldest = None
        for _, db in self.scan_databases(track_changes=False):
            if flush_notifications:
                self._flush_notifications(db)
            db.execute("BEGIN")
            running.extend(json.loads(row[0]) for row in db.execute(query, ("running",)))
            row = db.execute(f"{query} ORDER BY {order} LIMIT 1", ("queued",)).fetchone()
            if row:
                candidate = json.loads(row[0])
                # Reversing the former stable newest-first list chose the last
                # database on ties, and the lowest rowid inside that database.
                if oldest is None or record_time(candidate) <= record_time(oldest):
                    oldest = candidate
        return running, oldest

    def project_page(self, include_archived: bool, limit: int, offset: int) -> dict[str, Any]:
        where = "kind='project'"
        if not include_archived:
            where += " AND NOT json_extract(data,'$.archived')"
        return self._record_page(None, where, [], "data", limit, offset, time_index=None)

    def scene_page(
        self, kind: Literal["scene", "motion_scene"], project_id: str, limit: int, offset: int,
        *, include_metadata: bool = False,
    ) -> dict[str, Any]:
        # Literal predicates also let SQLite choose the matching partial index.
        where = "kind='motion_scene'" if kind == "motion_scene" else "kind='scene'"
        where += " AND json_extract(data,'$.project_id')=?"
        fields = "data"
        if kind == "motion_scene" and include_metadata:
            # Resolve only the selected revision in the same snapshot. Do not
            # transfer code/assets to Python or synthesize a missing revision.
            fields = """coalesce((
                SELECT json_set(records.data,
                    '$.engine',coalesce(json_extract(rev.data,'$.scene.engine'),'remotion-sdr-v1'),
                    '$.frames',json_extract(rev.data,'$.scene.frames'))
                FROM records AS rev
                WHERE rev.kind='motion_revision' AND rev.id=json_extract(records.data,'$.revision_id')
            ), records.data)"""
        return self._record_page(
            project_id, where, [project_id], fields, limit, offset, time_index="scenes_by_time",
        )

    def revision_page(
        self, scene_id: str, limit: int, offset: int, *, project_id: str | None = None,
    ) -> dict[str, Any]:
        # The revision API omits source graphs. Strip them before crossing the
        # SQLite boundary, even for a scene with a large history.
        return self._record_page(
            project_id, "kind='revision' AND json_extract(data,'$.scene_id')=?",
            [scene_id], "json_remove(data,'$.scene')", limit, offset, time_index="revisions_by_time",
        )

    def job_page(
        self, project_id: str | None, kind: str | None, limit: int, offset: int,
        *, summary: bool, active_only: bool, job_ids: list[str] | None,
    ) -> dict[str, Any]:
        where = "kind='job'"
        args: list[str] = []
        if project_id is not None:
            where += " AND json_extract(data,'$.project_id')=?"
            args.append(project_id)
        if kind is not None:
            where += " AND json_extract(data,'$.kind')=?"
            args.append(kind)
        if active_only:
            where += f" AND {ACTIVE_JOBS}"
        if job_ids is not None:
            where += f" AND id IN ({','.join('?' for _ in job_ids)})"
            args.extend(job_ids)
        fields = JOB_SUMMARY if summary else "data"
        return self._record_page(
            project_id, where, args, fields, limit, offset,
            time_index=None if active_only or job_ids is not None else "jobs_by_time",
        )

    def job_summaries(
        self, cursor: tuple[str, str] | None, limit: int, active_only: bool
    ) -> dict[str, Any]:
        # Immutable owner/job IDs keep a disappearing active row from shifting
        # the next page. No repeated COUNT or timestamp merge on desktop sync.
        start_owner, start_id = cursor or ("", "")
        where = "kind='job' AND id>?"
        if active_only:
            where += f" AND {ACTIVE_JOBS}"
        items: list[dict[str, Any]] = []
        last_owner = ""
        for owner, directory in sorted(self._sources()):
            if owner < start_owner:
                continue
            after = start_id if owner == start_owner else ""
            with self._existing_database(owner, directory) as db:
                rows = db.execute(
                    f"SELECT {JOB_SUMMARY} FROM records WHERE {where} ORDER BY id LIMIT ?",
                    (after, limit + 1 - len(items)),
                )
                for (data,) in rows:
                    if len(items) == limit:
                        return {"items": items, "next_cursor": [last_owner, items[-1]["id"]]}
                    items.append(json.loads(data))
                    last_owner = owner
        return {"items": items, "next_cursor": None}

    def artifact_page(
        self, project_id: str | None, job_id: str | None, limit: int, offset: int
    ) -> dict[str, Any]:
        where = "kind='artifact'"
        args = []
        if project_id is not None:
            where += " AND json_extract(data,'$.project_id')=?"
            args.append(project_id)
        if job_id is not None:
            where += " AND json_extract(data,'$.job_id')=?"
            args.append(job_id)
        return self._record_page(
            project_id, where, args, "data", limit, offset,
            time_index="artifacts_by_time" if job_id is None else None,
        )

    def _record_page(
        self, project_id: str | None, where: str, args: list[str], fields: str,
        limit: int, offset: int, *, time_index: str | None, retry: bool = True,
    ) -> dict[str, Any]:
        if not 1 <= limit <= 200 or offset < 0:
            raise ChromaError("pagination", "limit must be 1..200 and offset non-negative")
        order = f"{JOB_TIME} DESC, rowid DESC" if self.partitioned else "rowid DESC"
        total = 0
        locations = list(self._sources(project_id, include_workspace=True))
        # Keep a bounded number of WAL snapshots open. Between batches retain
        # only (time, source, rowid, record ID), never skipped JSON payloads.
        winners: list[tuple[str, int, int, str]] = []
        payloads: dict[tuple[str, int, int, str], str] = {}
        earlier: dict[int, list[int]] = {}
        for start in range(0, len(locations), PAGE_DATABASES):
            last = start + PAGE_DATABASES >= len(locations)
            with ExitStack() as snapshots:
                sources: dict[int, tuple[sqlite3.Connection, str]] = {}
                batch = locations[start : start + PAGE_DATABASES]
                for index, (owner, directory) in enumerate(batch, start):
                    db = snapshots.enter_context(self._existing_database(owner, directory))
                    db.execute("BEGIN")
                    count = db.execute(f"SELECT count(*) FROM records WHERE {where}", args).fetchone()[0]
                    if not count:
                        continue
                    total += count
                    table = f"records INDEXED BY {time_index}" if owner and time_index else "records"
                    sources[index] = (db, table)

                if last and offset >= total:
                    return {"items": [], "total": total, "limit": limit, "offset": offset}
                if last and not winners and len(sources) == 1:
                    # Single-project and legacy pages skip directly in SQLite.
                    db, table = next(iter(sources.values()))
                    rows = db.execute(
                        f"SELECT {fields} FROM {table} WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                        (*args, limit, offset),
                    )
                    items = [json.loads(data) for (data,) in rows]
                    return {"items": items, "total": total, "limit": limit, "offset": offset}

                streams = [
                    db.execute(
                        f"SELECT {JOB_TIME}, ?, rowid, id FROM {table} WHERE {where} ORDER BY {order}",
                        (index, *args),
                    )
                    for index, (db, table) in sources.items()
                ]
                # Stable merge keeps the earlier source first on a tie and
                # preserves each database's descending rowid order.
                merged = heapq.merge(winners, *streams, key=lambda row: row[0], reverse=True)
                winners = list(islice(merged, offset if last else 0, min(total, offset + limit)))
                del merged
                if last:
                    for key in winners:
                        _, index, rowid, _ = key
                        if index < start:
                            earlier.setdefault(index, []).append(rowid)
                        else:
                            db = sources[index][0]
                            payloads[key] = db.execute(
                                f"SELECT {fields} FROM records WHERE rowid=?", (rowid,)
                            ).fetchone()[0]

        # Reopen only earlier sources represented on this page. Match identity,
        # sort key and filter as well as rowid, which SQLite can reuse on delete.
        for index, rowids in earlier.items():
            with self._existing_database(*locations[index]) as db:
                marks = ",".join("?" for _ in rowids)
                rows = db.execute(
                    f"SELECT {JOB_TIME}, rowid, id, {fields} FROM records "
                    f"WHERE rowid IN ({marks}) AND {where}", (*rowids, *args),
                )
                for stamp, rowid, identity, data in rows:
                    payloads[stamp, index, rowid, identity] = data
        if any(key not in payloads for key in winners):
            # An active job may have finished between batches. Refresh once
            # instead of returning another record or a silently truncated page.
            if retry:
                return self._record_page(
                    project_id, where, args, fields, limit, offset, time_index=time_index, retry=False,
                )
            raise ChromaError("page_changed", "列表在读取期间发生变化，请重新读取。")
        items = [json.loads(payloads[key]) for key in winners]
        return {"items": items, "total": total, "limit": limit, "offset": offset}

    def job_artifacts(
        self, job_id: str, *, project_id: str | None = None,
    ) -> list[dict[str, Any]]:
        values = [
            json.loads(row[0])
            for _, db in self.scan_databases(
                project_id, include_workspace=True, track_changes=False,
            )
            for row in db.execute(
                "SELECT data FROM records WHERE kind='artifact' AND json_extract(data,'$.job_id')=? ORDER BY rowid DESC",
                (job_id,),
            )
        ]
        if self.partitioned:
            values.sort(key=record_time, reverse=True)
        return values

    def list(self, kind: str, *, project_id: str | None = None) -> list[dict[str, Any]]:
        where = "kind=?"
        args = [kind]
        if project_id is not None:
            if kind in ("project", "pipeline", "audio_timeline", "sequence"):
                where += " AND id=?"
            else:
                where += " AND json_extract(data,'$.project_id')=?"
            args.append(project_id)
        values: list[dict[str, Any]] = []
        for owner, connection in self.scan_databases(
            project_id, include_workspace=True, track_changes=False,
        ):
            # A migrated project can also own legacy records through a scene
            # or job reference. Only the shared database needs the JSON filter.
            if owner is not None and project_id is not None:
                rows = connection.execute(
                    "SELECT data FROM records WHERE kind=? ORDER BY rowid DESC", (kind,),
                )
            else:
                rows = connection.execute(f"SELECT data FROM records WHERE {where} ORDER BY rowid DESC", args)
            values.extend(json.loads(row[0]) for row in rows)
        if self.partitioned:
            values.sort(key=record_time, reverse=True)
            if kind == 'evidence':
                # A configuration hash can occur in multiple portable projects.
                # Keep each local proof, but expose the newest proof in the shared catalogue.
                newest: dict[str, dict[str, Any]] = {}
                for value in values:
                    newest.setdefault(value['id'], value)
                values = list(newest.values())
        return values

    def request_snapshot(self, key: str) -> dict[str, Any] | None:
        # Reuse frozen execution evidence after daemon restarts, including when
        # only a portable project's authoritative request index is available.
        for _, connection in self.scan_databases(track_changes=False):
            previous = connection.execute(
                "SELECT job_id FROM requests WHERE key=?", (key,)
            ).fetchone()
            if previous:
                return self.get("snapshot", previous[0])
        return None

    def create_job(self, key: str, snapshot_hash: str, job: dict[str, Any], snapshot: dict[str, Any]) -> dict[str, Any]:
        if not self.partitioned:
            return self._create_job(key, snapshot_hash, job, snapshot)
        # A workspace lock preserves cross-project idempotency; project requests
        # are authoritative and scanned if the derived global index was interrupted.
        with (self.root / 'requests.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            for _, db in self.scan_databases(track_changes=False):
                previous = db.execute('SELECT hash,job_id FROM requests WHERE key=?', (key,)).fetchone()
                if previous:
                    if previous[0] != snapshot_hash:
                        raise ChromaError('idempotency_conflict', 'This key already names different render settings')
                    return self.get('job', previous[1])
            result = self._create_job(key, snapshot_hash, job, snapshot)
            with self.connect() as db:
                db.execute('INSERT INTO requests VALUES (?,?,?)', (key, snapshot_hash, job['id']))
            return result

    def _create_job(
        self, key: str, snapshot_hash: str, job: dict[str, Any], snapshot: dict[str, Any]
    ) -> dict[str, Any]:
        # A transaction makes idempotency robust even when two clients submit at once.
        with self.connect(job['project_id']) as connection:
            connection.execute("BEGIN IMMEDIATE")
            previous = connection.execute(
                "SELECT hash,job_id FROM requests WHERE key=?", (key,)
            ).fetchone()
            if previous:
                if previous[0] != snapshot_hash:
                    raise ChromaError(
                        "idempotency_conflict", "This key already names different render settings"
                    )
                return json.loads(
                    connection.execute(
                        "SELECT data FROM records WHERE kind='job' AND id=?", (previous[1],)
                    ).fetchone()[0]
                )
            connection.execute(
                "INSERT INTO records VALUES ('snapshot',?,?)", (job["id"], canonical(snapshot))
            )
            connection.execute(
                "INSERT INTO records VALUES ('job',?,?)", (job["id"], canonical(job))
            )
            connection.execute(
                "INSERT INTO requests VALUES (?,?,?)", (key, snapshot_hash, job["id"])
            )
            notification = self._queue_job_change(connection, job["id"])
        self.notify_job(job, notification)
        return job

    def file(self, relative: str) -> Path:
        if self.partitioned:
            from .project_storage import resolve_file
            mapped = resolve_file(self, relative)
            if mapped is not None:
                return mapped
        path = (self.root / relative).resolve()
        if not path.is_relative_to(self.root) or path == self.root:
            raise ChromaError(
                "path_outside_workspace", "File must be inside the configured workspace"
            )
        return path

    def revise_scene(
        self, scene_id: str, expected: str, revision: dict[str, Any], *, motion: bool = False
    ) -> None:
        """Commit history and current pointer together; rejected edits leave no phantom revision."""
        # React source has its own namespace; it must never be read as WGSL/ACEScg.
        kind, history = ("motion_scene", "motion_revision") if motion else ("scene", "revision")
        with self._record_database(kind, scene_id, track_changes=True) as (_, connection):
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT data FROM records WHERE kind=? AND id=?", (kind, scene_id)
            ).fetchone()
            if not row:
                raise ChromaError("not_found", "Scene does not exist")
            scene = json.loads(row[0])
            if scene["revision_id"] != expected:
                raise ChromaError(
                    "revision_conflict",
                    "Read the latest scene before editing",
                    current_revision_id=scene["revision_id"],
                )
            connection.execute(
                "INSERT INTO records VALUES (?,?,?)", (history, revision["id"], canonical(revision))
            )
            scene.update(
                revision_id=revision["id"], name=revision["scene"]["name"], updated_at=now()
            )
            connection.execute(
                "UPDATE records SET data=? WHERE kind=? AND id=?",
                (canonical(scene), kind, scene_id),
            )
