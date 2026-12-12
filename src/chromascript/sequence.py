"""Saved video sequences and durable, work-scoped editor feedback."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
import wave
from collections.abc import Iterator
from typing import Annotated, Any, Literal

import numpy as np
from pydantic import Field, model_validator

from .errors import ChromaError
from .images import file_hash
from .models import MotionRate
from .operations import Input, operation
from .project_storage import atomic_text
from .store import Store, canonical, identifier, now

WorkKind = Literal["scene", "motion_scene"]
FeedbackStatus = Literal["pending", "claimed", "resolved", "dismissed"]
ClipId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")]
Frame = Annotated[int, Field(strict=True, ge=0)]
PositiveInt = Annotated[int, Field(strict=True, gt=0)]
Name = Annotated[str, Field(min_length=1, max_length=120)]


class SequenceWorkRef(Input):
    kind: WorkKind
    id: Annotated[str, Field(min_length=1)]


class VideoClip(Input):
    id: ClipId
    work: SequenceWorkRef
    start_frame: Frame
    source_start_frame: Frame
    duration_frames: PositiveInt
    label: Annotated[str, Field(max_length=120)] = ""


class VideoTrack(Input):
    name: str = "V1"
    enabled: Annotated[bool, Field(strict=True)] = True
    clips: list[VideoClip] = Field(default_factory=list, max_length=256)

    @model_validator(mode="after")
    def no_overlap(self) -> VideoTrack:
        # Half-open intervals permit two cuts to share the same edit boundary.
        end = 0
        for clip in sorted(self.clips, key=lambda clip: clip.start_frame):
            if clip.start_frame < end:
                raise ValueError("Clips on one video track must not overlap")
            end = clip.start_frame + clip.duration_frames
        return self


class SequenceTimeline(Input):
    width: PositiveInt = 1920
    height: PositiveInt = 1080
    fps: MotionRate = Field(default_factory=MotionRate)
    tracks: list[VideoTrack] = Field(
        default_factory=lambda: [VideoTrack()], min_length=1, max_length=8
    )

    def payload(self) -> dict[str, Any]:
        return self.model_dump(exclude={"fps": {"schema_version"}})

    @model_validator(mode="after")
    def unique_clip_ids(self) -> SequenceTimeline:
        ids = [clip.id for track in self.tracks for clip in track.clips]
        if len(ids) != len(set(ids)):
            raise ValueError("Clip IDs must be unique across the sequence")
        return self


def _record(db: sqlite3.Connection, kind: str, identity: str) -> dict[str, Any] | None:
    row = db.execute("SELECT data FROM records WHERE kind=? AND id=?", (kind, identity)).fetchone()
    return json.loads(row[0]) if row else None


def read_sequence(db: sqlite3.Connection, project_id: str) -> dict[str, Any]:
    return _record(db, "sequence", project_id) or {
        "project_id": project_id,
        "revision_id": "0",
        "sequence": SequenceTimeline().payload(),
    }


def _check_revision(record: dict[str, Any], expected: str) -> None:
    if record["revision_id"] != expected:
        raise ChromaError(
            "revision_conflict",
            "Read the current revision and preserve your draft",
            current_revision_id=record["revision_id"],
        )


def _work(db: sqlite3.Connection, project_id: str, kind: WorkKind, identity: str) -> dict[str, Any]:
    record = _record(db, kind, identity)
    if record is None or record["project_id"] != project_id:
        raise ChromaError(
            "sequence_work", "Referenced work does not exist in this project", work_id=identity
        )
    return record


def _history(kind: WorkKind) -> str:
    return "revision" if kind == "scene" else "motion_revision"


def _clips(record: dict[str, Any]) -> Iterator[dict[str, Any]]:
    return (clip for track in record["sequence"]["tracks"] for clip in track["clips"])


class SequenceOperations:
    store: Store
    feedback_condition: threading.Condition

    def project(self, id: str, writable: bool = False) -> dict[str, Any]:
        raise NotImplementedError

    @operation(
        "Read the saved video sequence and current metadata for each distinct referenced work.",
        serialized=False,
    )
    def get_project_sequence(self, project_id: str) -> dict[str, Any]:
        self.project(project_id)
        with self.store.connect(project_id) as db:
            # All pointers and metadata belong to one snapshot even while another daemon saves.
            db.execute("BEGIN")
            record = read_sequence(db, project_id)
            works = {}
            for kind, identity in dict.fromkeys(
                (c["work"]["kind"], c["work"]["id"]) for c in _clips(record)
            ):
                row = db.execute(
                    """
                    SELECT json_extract(w.data,'$.name'), r.id, json_extract(r.data,'$.scene.engine'),
                        json_extract(r.data,'$.scene.frames'), json_extract(r.data,'$.scene.fps'),
                        json_extract(r.data,'$.scene.width'), json_extract(r.data,'$.scene.height')
                    FROM records w JOIN records r ON r.kind=? AND r.id=json_extract(w.data,'$.revision_id')
                    WHERE w.kind=? AND w.id=? AND json_extract(w.data,'$.project_id')=?
                """,
                    (_history(kind), kind, identity, project_id),
                ).fetchone()
                name, rid, engine, frames, fps, width, height = row or (
                    identity,
                    "",
                    "unknown",
                    None,
                    None,
                    None,
                    None,
                )
                rate = json.loads(fps) if fps else None
                if rate:
                    rate.pop("schema_version", None)
                # Untagged motion revisions predate the float engine. Match
                # get_motion_scene and the compositor without rewriting history.
                if kind == "motion_scene" and engine is None:
                    engine = "remotion-sdr-v1"
                # WGSL works have no intrinsic duration, size or frame rate; the sequence samples them.
                works[f"{kind}:{identity}"] = {
                    "kind": kind,
                    "id": identity,
                    "name": name,
                    "revision_id": rid,
                    "engine": "wgsl" if row and kind == "scene" else engine,
                    "frames": frames,
                    "fps": rate,
                    "width": width,
                    "height": height,
                    "missing": row is None,
                }
        return {**record, "works": works}

    @operation("Replace a project's video sequence at expected_revision_id (initially 0).")
    def set_project_sequence(
        self, project_id: str, expected_revision_id: str, sequence: SequenceTimeline
    ) -> dict[str, Any]:
        self.project(project_id, True)
        with self.store.connect(project_id) as db:
            db.execute("BEGIN IMMEDIATE")
            _check_revision(read_sequence(db, project_id), expected_revision_id)
            for kind, identity in {
                (c.work.kind, c.work.id) for track in sequence.tracks for c in track.clips
            }:
                _work(db, project_id, kind, identity)
            record = {
                "project_id": project_id,
                "revision_id": identifier(),
                "sequence": sequence.payload(),
            }
            db.execute(
                "INSERT OR REPLACE INTO records VALUES ('sequence',?,?)",
                (project_id, canonical(record)),
            )
        return record

    @operation(
        "Duplicate a saved work's complete current revision into an independent work in the same project."
    )
    def duplicate_work(
        self, project_id: str, kind: WorkKind, work_id: str, name: Name | None = None
    ) -> dict[str, Any]:
        self.project(project_id, True)
        with self.store.connect(project_id) as db:
            db.execute("BEGIN IMMEDIATE")
            original = _work(db, project_id, kind, work_id)
            revision = _record(db, _history(kind), original["revision_id"])
            if revision is None:
                raise ChromaError("not_found", "Work revision is missing")
            identity, rid, stamp = identifier(), identifier(), now()
            name = name or original["name"]
            # Embedded source graphs, glTF assets and sidecar files are copied together.
            revision.update(
                id=rid,
                scene_id=identity,
                parent_revision_id=None,
                created_at=stamp,
                project_id=project_id,
            )
            revision["scene"]["name"] = name
            record = {
                **original,
                "id": identity,
                "revision_id": rid,
                "name": name,
                "updated_at": stamp,
            }
            db.executemany(
                "INSERT INTO records VALUES (?,?,?)",
                [
                    (_history(kind), rid, canonical(revision)),
                    (kind, identity, canonical(record)),
                ],
            )
        return {"kind": kind, "id": identity, "revision_id": rid, "name": name}

    @operation(
        "Read cached, channel-merged linear sample minima/maxima for an audio waveform.",
        serialized=False,
    )
    def get_audio_peaks(
        self,
        project_id: str,
        asset_id: str,
        buckets: Annotated[int, Field(strict=True, ge=16, le=8192)],
    ) -> dict[str, Any]:
        self.project(project_id)
        asset = self.store.get("audio_asset", asset_id)
        if asset["project_id"] != project_id:
            raise ChromaError("audio_project", "Audio asset belongs to a different project")
        cache = self.store.file(f"cache/audio-peaks/{asset['sha256']}/{buckets}.json")
        try:
            return {"asset_id": asset_id, **json.loads(cache.read_text())}
        except FileNotFoundError:
            pass
        path = self.store.file(asset["relative_path"])
        if not path.is_file() or file_hash(path) != asset["sha256"]:
            raise ChromaError(
                "audio_asset_changed", "Audio source is missing or changed", asset_id=asset_id
            )
        # AudioOperations._save_audio normalizes imported/generated assets to signed little-endian PCM32.
        # Partition sample frames before reducing both channels; averaging would cancel
        # opposite-polarity stereo peaks. Empty buckets contain silence.
        peaks = []
        with wave.open(str(path), "rb") as reader:
            count, rate = reader.getnframes(), reader.getframerate()
            for index in range(buckets):
                length = (index + 1) * count // buckets - index * count // buckets
                pcm = np.frombuffer(reader.readframes(length), dtype="<i4")
                peaks.append(
                    [int(pcm.min()) / 2**31, int(pcm.max()) / 2**31] if pcm.size else [0.0, 0.0]
                )
        result = {
            "duration_seconds": count / rate,
            "sample_rate": rate,
            "buckets": buckets,
            "peaks": peaks,
        }
        # Identical immutable audio may belong to different projects/assets.
        atomic_text(cache, canonical(result))
        return {"asset_id": asset_id, **result}

    @operation(
        "Send feedback for one clip in the saved sequence. Its work and source frame are frozen with the message."
    )
    def send_clip_feedback(
        self,
        project_id: str,
        sequence_revision_id: str,
        clip_id: ClipId,
        message: Annotated[str, Field(min_length=1, max_length=4000)],
        frame: Frame | None = None,
    ) -> dict[str, Any]:
        self.project(project_id, True)
        with self.store.connect(project_id) as db:
            if self.store.partitioned:
                db.execute("ATTACH DATABASE ? AS workspace", (str(self.store.path),))
            db.execute("BEGIN IMMEDIATE")
            record = read_sequence(db, project_id)
            _check_revision(record, sequence_revision_id)
            clip = next((c for c in _clips(record) if c["id"] == clip_id), None)
            if clip is None:
                raise ChromaError("clip_not_found", "Clip does not exist in this saved sequence")
            work = clip["work"]
            current = _work(db, project_id, work["kind"], work["id"])
            source_frame = None
            if frame is not None:
                offset = frame - clip["start_frame"]
                if not 0 <= offset < clip["duration_frames"]:
                    raise ChromaError(
                        "feedback_frame", "Feedback frame must be inside the selected clip"
                    )
                source_frame = clip["source_start_frame"] + offset
            # One transaction holds both the workspace counter and project row. A poll cursor
            # can never pass a number allocated by a writer whose item has yet to commit.
            seq = db.execute(
                "INSERT INTO clip_feedback_clock VALUES (1,1) ON CONFLICT(id) DO UPDATE SET seq=seq+1 RETURNING seq"
            ).fetchone()[0]
            stamp = now()
            item = {
                "id": identifier(),
                "seq": seq,
                "project_id": project_id,
                "clip_id": clip_id,
                "sequence_revision_id": sequence_revision_id,
                "work": work,
                "base_revision_id": current["revision_id"],
                "frame": frame,
                "source_frame": source_frame,
                "message": message,
                "status": "pending",
                "note": "",
                "result_revision_id": None,
                "created_at": stamp,
                "updated_at": stamp,
                "delivered_at": None,
            }
            db.execute(
                "INSERT INTO records VALUES ('clip_feedback',?,?)", (item["id"], canonical(item))
            )
        with self.feedback_condition:
            self.feedback_condition.notify_all()
        return item

    @operation("List saved clip feedback in this project, newest first.", serialized=False)
    def list_clip_feedback(
        self,
        project_id: str,
        status: FeedbackStatus | None = None,
        clip_id: ClipId | None = None,
        limit: Annotated[int, Field(strict=True, ge=1, le=200)] = 50,
        offset: Frame = 0,
    ) -> dict[str, Any]:
        self.project(project_id)
        where = "kind='clip_feedback' AND json_extract(data,'$.project_id')=?"
        params = [project_id]
        if status is not None:
            where += " AND json_extract(data,'$.status')=?"
            params.append(status)
        if clip_id is not None:
            where += " AND json_extract(data,'$.clip_id')=?"
            params.append(clip_id)
        with self.store.connect(project_id) as db:
            db.execute("BEGIN")
            total = db.execute(f"SELECT count(*) FROM records WHERE {where}", params).fetchone()[0]
            rows = db.execute(
                f"SELECT data FROM records WHERE {where} ORDER BY json_extract(data,'$.seq') DESC LIMIT ? OFFSET ?",
                (*params, limit, min(offset, total)),
            ).fetchall()
        return {
            "items": [json.loads(row[0]) for row in rows],
            "total": total,
            "limit": limit,
            "offset": offset,
        }

    def _feedback_window(
        self, project_id: str | None, after: int, *, bootstrap: bool = False
    ) -> dict[str, Any]:
        if bootstrap:
            # Register portable folders (and their known sequence numbers) before the handshake.
            self.store.database_owners()
        with self.store.connect() as db:
            row = db.execute("SELECT seq FROM clip_feedback_clock WHERE id=1").fetchone()
        high = row[0] if row else 0
        if high <= after:
            if not bootstrap and project_id is None:
                # An idle channel may be the first reader of a restored folder.
                self.store.database_owners()
            return {"items": [], "cursor": after}
        where = "kind='clip_feedback' AND json_extract(data,'$.seq') BETWEEN ? AND ?"
        params: list[Any] = [after + 1, high]
        if project_id is not None:
            where += " AND json_extract(data,'$.project_id')=?"
            params.append(project_id)
        if bootstrap:
            where += " AND json_extract(data,'$.status')='pending' AND json_extract(data,'$.delivered_at') IS NULL"
        items: list[dict[str, Any]] = []
        # Enumerate projects AFTER sampling the workspace clock. Commits after that
        # boundary belong to the next poll, even when they create a whole new project.
        for _, db in self.store.scan_databases(project_id):
            items.extend(
                json.loads(row[0])
                for row in db.execute(f"SELECT data FROM records WHERE {where}", params)
            )
        items.sort(key=lambda item: item["seq"])
        cursor = high if bootstrap else after
        if items:
            cursor = max(cursor, items[-1]["seq"])
        return {"items": items, "cursor": cursor}

    @operation(
        "Read the current feedback cursor and pending items that still need channel delivery.",
        serialized=False,
    )
    def get_clip_feedback_channel_state(self) -> dict[str, Any]:
        return self._feedback_window(None, 0, bootstrap=True)

    @operation(
        "Wait up to 50 seconds for feedback newer than the workspace cursor (any status).",
        serialized=False,
    )
    def wait_for_clip_feedback(
        self,
        project_id: str | None = None,
        after: Frame | None = None,
        timeout_seconds: Annotated[int, Field(strict=True, ge=1, le=50)] = 25,
    ) -> dict[str, Any]:
        if project_id is not None:
            self.project(project_id)
        deadline = time.monotonic() + timeout_seconds
        with self.feedback_condition:
            while True:
                window = self._feedback_window(project_id, after or 0)
                remaining = deadline - time.monotonic()
                if window["items"] or remaining <= 0:
                    return window
                # Same-daemon sends wake immediately; independent daemons share only SQLite.
                self.feedback_condition.wait(min(1.0, remaining))

    @operation(
        "Record successful channel notification delivery without claiming or resolving the feedback."
    )
    def mark_clip_feedback_delivered(self, feedback_id: str) -> dict[str, Any]:
        def acknowledge(item: dict[str, Any]) -> dict[str, Any]:
            if item["delivered_at"] is None:
                item["updated_at"] = item["delivered_at"] = now()
            return item

        item = self.store.update("clip_feedback", feedback_id, acknowledge)
        with self.feedback_condition:
            self.feedback_condition.notify_all()
        return item

    @operation(
        "Claim pending clip feedback, then resolve it with a new current work revision or dismiss it."
    )
    def update_clip_feedback(
        self,
        feedback_id: str,
        status: Literal["claimed", "resolved", "dismissed"],
        note: str | None = None,
        result_revision_id: str | None = None,
    ) -> dict[str, Any]:
        owner = self.store.locate("clip_feedback", feedback_id)
        with self.store.connect(owner) as db:
            db.execute("BEGIN IMMEDIATE")
            item = _record(db, "clip_feedback", feedback_id)
            if item is None:
                raise ChromaError("not_found", "Feedback does not exist")
            expected_status = "pending" if status == "claimed" else "claimed"
            if item["status"] != expected_status:
                raise ChromaError(
                    "feedback_state",
                    f"Feedback must be {expected_status} to transition to {status}",
                )
            if status == "resolved":
                work = item["work"]
                current = _work(db, item["project_id"], work["kind"], work["id"])
                if current["revision_id"] == item["base_revision_id"]:
                    raise ChromaError(
                        "feedback_revision",
                        "Resolve feedback after saving a new revision of its work",
                    )
                if result_revision_id is not None:
                    _check_revision(current, result_revision_id)
                result_revision_id = current["revision_id"]
            elif result_revision_id is not None:
                raise ChromaError(
                    "feedback_revision", "Only resolved feedback has a result revision"
                )
            item.update(status=status, result_revision_id=result_revision_id, updated_at=now())
            if note is not None:
                item["note"] = note
            db.execute(
                "UPDATE records SET data=? WHERE kind='clip_feedback' AND id=?",
                (canonical(item), feedback_id),
            )
        with self.feedback_condition:
            self.feedback_condition.notify_all()
        return item
