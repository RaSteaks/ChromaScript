"""Transport-neutral product service with revision-safe editing and durable jobs."""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Annotated, Any, Literal

import numpy as np
import psutil
from pydantic import Field, StrictBool, ValidationError

from .appearance import ColorAppearanceRequest, resolve_color
from .artifacts import archive_members, artifact_path, stream_zip
from .audio import AudioTimeline, freeze_audio
from .audio_review import AudioReviewOperations, review_capabilities
from .auditions import AuditionOperations
from .cloud_music import CloudMusicOperations, music_configuration
from .color import color_config_digest, color_info, transform, video_tag_issue
from .desktop import choose_directory, directory_picker_available, open_directory
from .encoding import available_encoders, pixel_format_info, probe
from .environment import runtime_identity
from .errors import ChromaError
from .exports import bundle_name
from .exports import export_directory as resolve_export_directory
from .gpu import Renderer
from .images import channel_extrema, file_hash, read_image
from .media_analysis import MediaAnalysisOperations, analysis_configuration
from .models import (
    Artifact,
    ColorPipeline,
    DeliveryConfiguration,
    DeliveryPreset,
    DeliveryRequest,
    Job,
    Project,
    Rational,
    RenderSettings,
    SceneSpec,
)
from .motion import MotionOperations, motion_identity
from .motion_sampling import MotionSamplingOperations, recover_samples
from .music import music_environment
from .operations import catalogue, operation
from .presets import FRAME_RATES, RESOLUTIONS, builtins
from .preview import LivePreviewRequest, SequenceLivePreviewRequest, preview_image
from .project_storage import ProjectStorageOperations, workspace_guard
from .sequence import WorkKind, read_sequence
from .sequence_render import SequenceRenderOperations
from .speech import public_configuration
from .store import Store, canonical, identifier, now
from .subtitles import (
    ProjectSubtitles,
    SubtitleSpec,
    export_subtitles,
    freeze_subtitles,
    read_subtitles,
    save_subtitles,
)
from .templates import TEMPLATES, blank_scene, template_list
from .thumbnails import (
    RevisionId,
    ThumbnailCanvas,
    ThumbnailFrames,
    ThumbnailHeight,
    work_thumbnails,
)
from .tools import tool_report


# Listening rounds share the registry but never own timeline mutations.
class Service(SequenceRenderOperations, ProjectStorageOperations, AuditionOperations, MotionOperations, MotionSamplingOperations, CloudMusicOperations, AudioReviewOperations, MediaAnalysisOperations):
    def __init__(self, root: Path, export_roots: list[Path] | None = None):
        self.operation_lock = threading.RLock()
        self.preview_busy_until = 0.0
        self._renderer_lock = threading.Lock()
        self.feedback_condition = threading.Condition()
        # Slow local listening reviews run independently of project editing/preview requests.
        self.audio_review_lock = threading.Lock()
        # Billable speech runs separately, so cloud latency never locks project edits.
        self.speech_lock = threading.Lock()
        # Independent generation lanes allow narration and score to overlap.
        self.music_generation_lock = threading.Lock()
        # Analysis is an independent cloud lane and always retains ZDR routing.
        self.media_analysis_lock = threading.Lock()
        self.store = Store(root)
        # The OS releases a crashed daemon's shared request leases. The exclusive
        # lease also covers legacy reservations that have no process metadata.
        with workspace_guard(self.store.root, exclusive="if_idle") as idle:
            if idle:
                self._recover_cloud_requests()
            recover_samples(self.store)
        self.export_roots = [self.store.root, *[p.resolve() for p in export_roots or []]]
        self._renderer: Renderer | None = None

    def _recover_cloud_requests(self) -> None:
        # A provider may already have charged the request. Preserve the key,
        # fingerprint and private files, and never issue a second request here.
        for _, db in self.store.scan_databases():
            pending = db.execute(
                "SELECT kind,id,data FROM records "
                "WHERE kind IN ('speech_request','music_request','analysis_request') "
                "AND json_extract(data,'$.status')='pending'"
            ).fetchall()
            for kind, rid, data in pending:
                record = json.loads(data)
                record.update(status="failed", error_code="cloud_interrupted")
                db.execute(
                    "UPDATE records SET data=? WHERE kind=? AND id=? AND data=?",
                    (canonical(record), kind, rid, data),
                )

    @property
    def renderer(self) -> Renderer:
        # GPU discovery and transient draws can now run alongside project reads.
        with self._renderer_lock:
            if self._renderer is None:
                self._renderer = Renderer()
            return self._renderer

    def project(self, id: str, writable: bool = False) -> dict[str, Any]:
        value = self.store.get("project", id)
        if writable and value["archived"]:
            raise ChromaError("project_archived", "Restore the project before editing")
        return value

    def scene(
        self, id: str, revision_id: str | None = None
    ) -> tuple[dict[str, Any], SceneSpec, str]:
        record, rev = self.store.work_revision("scene", id, revision_id)
        if rev["scene_id"] != id:
            raise ChromaError("revision_mismatch", "Revision belongs to another scene")
        return record, SceneSpec.model_validate(rev["scene"]), rev["id"]

    def preset(self, id: str) -> DeliveryPreset:
        # Executable presets always pass current validation, including legacy records.
        return DeliveryPreset.model_validate(self._preset_payload(id))

    def _preset_payload(self, id: str) -> dict[str, Any]:
        # Read/export must remain available when a historical preset no longer
        # satisfies current output constraints; never silently rewrite saved data.
        preset = builtins().get(id)
        return preset.model_dump() if preset is not None else self.store.get("preset", id)

    def page(self, values: list[dict[str, Any]], limit: int, offset: int) -> dict[str, Any]:
        if not 1 <= limit <= 200 or offset < 0:
            raise ChromaError("pagination", "limit must be 1..200 and offset non-negative")
        return {
            "items": values[offset : offset + limit],
            "total": len(values),
            "offset": offset,
            "limit": limit,
        }

    @operation(
        "Query GPU, formats, output sizes, frame rates and callable operations. "
        "Use compact=true for editor startup without the tool catalogue or media discovery.",
        serialized=False,
    )
    def get_capabilities(self, compact: StrictBool = False) -> dict[str, Any]:
        editor = {
            "version": "0.1.0",
            "executable": str(Path(sys.executable).with_name("chromascript")),
            "workspace": str(self.store.root),
            # Discovery must stay available even when a previous export path is now unwritable.
            "delivery_export": {
                "default_directory": str(self.store.root / "exports"),
                "allowed_roots": [],  # Retained for older clients; no startup restriction applies.
                "unrestricted": True,
                "directory_picker": directory_picker_available(),
            },
            "gpu": self.renderer.info,
            "resolutions": RESOLUTIONS,
            "frame_rates": FRAME_RATES,
            "color": color_info(),
        }
        if compact:
            return editor
        return {
            **editor,
            "subtitles": {
                "languages": ["zh", "en", "zh-en"], "format": "srt", "encoding": "utf-8",
                "read_operation": "chromascript.get_project_subtitles",
                "save_operation": "chromascript.set_project_subtitles",
                "documentation_resource": "chromascript://docs/subtitles",
                "storage": "project-owned immutable revisions", "automatic_delivery": True,
                "delivery_archive": "delivery-archive", "burn_in": False,
            },
            "audio": {"sample_rate": 48000, "channels": 2,
                      "storage": "signed 32-bit PCM WAV", "max_asset_seconds": 600,
                      "max_input_bytes": 128 * 1024**2,
                      "waveforms": ["sine", "triangle", "noise"],
                      # Discovery reports the real local runtime, without downloading instruments.
                      "music": music_environment(),
                      "model_review": review_capabilities(self.store),
                      "speech": public_configuration(self.store),
                      "cloud_music": music_configuration(self.store),
                      "cloud_analysis": analysis_configuration(self.store),
                      "timeline": "project-wide; frozen by each delivery; web previews synchronize saved tracks",
                      "guidelines_operation": "chromascript.get_audio_guidelines",
                      "documentation_resource": "chromascript://docs/audio",
                      "managed_directory": str(self.store.root / "audio"),
                      "web_preview_audio": True},
            "encoders": sorted(available_encoders()),
            "render_precision": "float32",
            "samples": [1, 4, 16],
            "operations": catalogue(),
            "limits": {"max_dimension": 8192, "max_frames": 216000},
            "acceptance_target": {"width": 3840, "height": 2160, "fps": "60/1", "frames": 300},
        }

    @operation("Inspect native runtime, GPU, disk, fixed OCIO configuration, and FFmpeg.")
    def check_environment(self) -> dict[str, Any]:
        tools = tool_report()
        ffmpeg = tools["ffmpeg"]["path"]
        return {
            "tools": tools,
            "python": sys.version,
            "gpu": self.renderer.info,
            "disk": shutil.disk_usage(self.store.root)._asdict(),
            "ffmpeg": subprocess.run(
                [ffmpeg, "-version"], capture_output=True, text=True, check=True
            ).stdout.splitlines()[0] if ffmpeg else None,
            "color": color_info(),
            "workspace": str(self.store.root),
        }

    @operation(
        "Estimate uncompressed working storage and bounded frame memory; speed requires measurement."
    )
    def estimate_render(
        self, settings: RenderSettings, preset_ids: list[str] | None = None
    ) -> dict[str, Any]:
        return self._estimate_outputs(settings, [self.preset(id) for id in preset_ids or []])

    def _estimate_outputs(
        self, settings: RenderSettings, outputs: list[DeliveryPreset]
    ) -> dict[str, Any]:
        # Estimates accept frozen output descriptions without a preset-library lookup.
        pixels = settings.width * settings.height
        cache = pixels * settings.frames * 16
        output = sum(
            pixels * settings.frames * (p.bit_depth / 8) * (4 if p.alpha else 3)
            for p in outputs
            if p.container in {"exr", "png", "tiff", "dpx"}
        )
        return {
            "cache_upper_bound_bytes": cache,
            "image_outputs_upper_bound_bytes": int(output),
            "minimum_free_bytes": int(cache + output + 1024**3),
            "frame_buffer_bytes": pixels * 16,
            "duration_seconds": settings.duration,
            "speed_estimate": None,
            "note": "压缩体积和速度取决于画面；视频编码另需磁盘空间。",
        }

    @operation("Read sequence editing and clip feedback (topic=sequence), scene, animation, subtitles (Chinese, English, bilingual; topic=subtitles), audio storage/production, color, delivery, or model workflow documentation.")
    def get_documentation(self, topic: str = "workflow") -> dict[str, Any]:
        from .documentation import DOCUMENTS

        if topic not in DOCUMENTS:
            raise ChromaError("unknown_topic", f"Available topics: {', '.join(DOCUMENTS)}")
        return {"topic": topic, "text": DOCUMENTS[topic]}

    @operation("Export Chinese, English or bilingual subtitles as a separate UTF-8 SRT file without overwriting. Never burns subtitles into video or changes scene source. For project-managed automatic delivery use set_project_subtitles instead. Read get_documentation(topic=subtitles).")
    def export_subtitles(self, spec: SubtitleSpec, destination: str) -> dict[str, Any]:
        return export_subtitles(spec, destination)

    @operation("Read selected project subtitles, current revision and managed SRT paths. Initial revision is 0. Read get_documentation(topic=subtitles) before set_project_subtitles; selected tracks automatically accompany future deliveries and ZIP downloads.")
    def get_project_subtitles(self, project_id: str) -> dict[str, Any]:
        self.project(project_id)
        record = read_subtitles(self.store, project_id)
        return {**record, "files": [
            {**entry, "local_path": str(self.store.file(entry["relative_path"]))}
            for entry in record["files"]
        ]}

    @operation("Save the COMPLETE selected subtitle tracks (zh, en, zh-en) under the workspace project folder with revision checking. Empty tracks disables subtitles in future deliveries. Every delivery freezes and copies selected SRTs into its output folder and ZIP; never burns into frames. Read get_documentation(topic=subtitles).")
    def set_project_subtitles(self, project_id: str, expected_revision_id: str, subtitles: ProjectSubtitles) -> dict[str, Any]:
        self.project(project_id, True)
        save_subtitles(self.store, project_id, expected_revision_id, subtitles)
        return self.get_project_subtitles(project_id)

    @operation("Create a local procedural-video project.")
    def create_project(self, name: str, description: str = "") -> dict[str, Any]:
        if not name.strip() or len(name) > 120:
            raise ChromaError("invalid_name", "Project name needs 1..120 characters")
        stamp = now()
        p = Project(
            id=identifier(), name=name, description=description, created_at=stamp, updated_at=stamp
        )
        # Persist the new-project default explicitly; implicit legacy pipelines
        # and built-in presets retain their original Gamma 2.4 interpretation.
        # One project database owns its record and pipeline from the first commit.
        self.store.prepare_project(p.model_dump())
        try:
            with self.store.connect(p.id) as db:
                db.executemany("INSERT INTO records VALUES (?,?,?)", [
                    ("pipeline", p.id, canonical(ColorPipeline(output="sRGB").model_dump())),
                    ("project", p.id, canonical(p.model_dump())),
                ])
        except BaseException:
            from .project_storage import remove_empty_project
            remove_empty_project(self.store, p.id)
            raise
        return {"project": p.model_dump()}

    @operation("List projects with bounded pagination.")
    def list_projects(
        self, include_archived: bool = False, limit: int = 50, offset: int = 0
    ) -> dict[str, Any]:
        return self.store.project_page(include_archived, limit, offset)

    def _project_pipeline(self, project_id: str) -> dict[str, Any]:
        try:
            return self.store.get("pipeline", project_id)
        except ChromaError as exc:
            if exc.code != "not_found":
                raise
            return ColorPipeline().model_dump()

    @operation("Read project, scenes, and default color pipeline. Omit audio for library-only reads with include_audio=false.")
    def get_project(self, project_id: str, include_audio: StrictBool = True) -> dict[str, Any]:
        project = self.project(project_id)
        directory = self.store.project_directory(project_id) if self.store.partitioned else None
        return {
            "project": project,
            "scenes": self.store.list("scene", project_id=project_id),
            "color_pipeline": self._project_pipeline(project_id),
            **({"audio": self.get_project_audio(project_id)} if include_audio else {}),
            "storage": {"directory": str(directory), "default_delivery_directory": str(directory / "交付")} if directory else None,
        }

    @operation("Update project name and description.")
    def update_project(
        self, project_id: str, name: str | None = None, description: str | None = None
    ) -> dict[str, Any]:
        self.project(project_id, True)
        if name is not None and (not name.strip() or len(name) > 120):
            raise ChromaError("invalid_name", "Project name needs 1..120 characters")

        def change(p: dict[str, Any]) -> dict[str, Any]:
            return {
                **p,
                **({"name": name} if name is not None else {}),
                **({"description": description} if description is not None else {}),
                "updated_at": now(),
            }

        if self.store.partitioned and name is not None:
            from .project_storage import update_project_record
            project = update_project_record(self.store, project_id, change)
        else:
            project = self.store.update("project", project_id, change)
        return {"project": project}

    @operation(
        "Clone current WGSL/animation scenes, video sequence, audio assets, timeline and selected subtitles into a new project, without render jobs or revision history."
    )
    def clone_project(self, project_id: str, name: str) -> dict[str, Any]:
        original = self.project(project_id)
        if not name.strip() or len(name) > 120:
            raise ChromaError("invalid_name", "Project name needs 1..120 characters")
        stamp, pid = now(), identifier()
        clone = Project(
            id=pid, name=name, description=original["description"], created_at=stamp, updated_at=stamp
        )
        self.store.prepare_project(clone.model_dump())
        rows = [
            ("project", pid, canonical(clone.model_dump())),
            ("pipeline", pid, canonical(self._project_pipeline(project_id))),
        ]
        # Clone only current source revisions. Review attestations belong to the
        # original revision, and render jobs/artifacts must not move to a new owner.
        work_ids: dict[tuple[str, str], str] = {}
        for kind, history in (("scene", "revision"), ("motion_scene", "motion_revision")):
            for scene in self.store.list(kind, project_id=project_id):
                _, spec, _ = (
                    self.scene(scene["id"]) if kind == "scene" else self._motion_scene(scene["id"])
                )
                sid, rid = identifier(), identifier()
                work_ids[kind, scene["id"]] = sid
                rows.extend(
                    [
                        (
                            kind,
                            sid,
                            canonical(
                                {
                                    "id": sid,
                                    "project_id": pid,
                                    "name": spec.name,
                                    "revision_id": rid,
                                    "updated_at": stamp,
                                }
                            ),
                        ),
                        (
                            history,
                            rid,
                            canonical(
                                {
                                    "id": rid,
                                    "scene_id": sid,
                                    "project_id": pid,
                                    "parent_revision_id": None,
                                    "scene": spec.model_dump(),
                                    "created_at": stamp,
                                }
                            ),
                        ),
                    ]
                )
        # Copy complete asset provenance; ordinary clients receive summaries.
        audio = self.get_project_audio(project_id, include_metadata=True)
        asset_ids: dict[str, str] = {}
        copied: list[Path] = []
        try:
            with self.store.connect(project_id) as db:
                sequence = read_sequence(db, project_id)
            if sequence["revision_id"] != "0":
                # A split clip still shares its work with the other half inside the copy.
                for track in sequence["sequence"]["tracks"]:
                    for clip in track["clips"]:
                        work = clip["work"]
                        work["id"] = work_ids[work["kind"], work["id"]]
                rows.append(("sequence", pid, canonical({
                    "project_id": pid, "revision_id": identifier(), "sequence": sequence["sequence"],
                })))
            for asset in audio["assets"]:
                aid = identifier()
                target = self.store.project_file(pid, f"audio/{aid}.wav", asset["name"])
                target.parent.mkdir(parents=True, exist_ok=True)
                # Independent bytes prevent either project from losing its sources
                # when the other's files change. Verify the copy against saved content.
                with (
                    self.store.file(asset["relative_path"]).open("rb") as src,
                    target.open("xb") as dst,
                ):
                    copied.append(target)
                    shutil.copyfileobj(src, dst)
                if file_hash(target) != asset["sha256"]:
                    raise ChromaError(
                        "audio_asset_changed",
                        "Audio source changed; cannot clone project",
                        asset_id=asset["id"],
                    )
                cloned = {
                    **copy.deepcopy(asset),
                    "id": aid,
                    "project_id": pid,
                    "relative_path": self.store.relative_file(target),
                    "created_at": stamp,
                }
                artifact = Artifact(
                    id=aid,
                    project_id=pid,
                    job_id="",
                    name=asset["name"],
                    kind="audio-source",
                    relative_path=cloned["relative_path"],
                    mime_type="audio/wav",
                    size_bytes=target.stat().st_size,
                    created_at=stamp,
                    metadata=cloned,
                )
                rows.extend(
                    [
                        ("audio_asset", aid, canonical(cloned)),
                        ("artifact", aid, canonical(artifact.model_dump())),
                    ]
                )
                asset_ids[asset["id"]] = aid
            selected_subtitles = read_subtitles(self.store, project_id)
            if selected_subtitles["revision_id"] != "0":
                # The clone owns independent files and a new revision, just like
                # its scene/audio sources. Never retain paths into the original.
                subtitle_revision = identifier()
                logical = f"subtitles/{pid}/{subtitle_revision}"
                directory = self.store.project_file(pid, logical)
                directory.mkdir(parents=True, exist_ok=False)
                subtitle_files = []
                for entry in selected_subtitles["files"]:
                    filename = f"subtitles.{entry['language']}.srt"
                    path = directory / filename
                    with self.store.file(entry["relative_path"]).open("rb") as src, path.open("xb") as dst:
                        copied.append(path)
                        shutil.copyfileobj(src, dst)
                    if file_hash(path) != entry["sha256"]:
                        raise ChromaError("subtitle_changed", "Subtitle source changed; cannot clone project")
                    subtitle_files.append({**entry, "relative_path": f"{logical}/{filename}"})
                subtitle_record = {**selected_subtitles, "project_id": pid,
                                   "revision_id": subtitle_revision, "files": subtitle_files}
                source = directory / "subtitles.json"
                copied.append(source)
                source.write_text(canonical(subtitle_record), encoding="utf-8")
                rows.extend([
                    ("subtitle_timeline", pid, canonical(subtitle_record)),
                    ("subtitle_revision", subtitle_revision, canonical(subtitle_record)),
                ])
            timeline = AudioTimeline.model_validate(audio["timeline"])
            for clip in timeline.clips:
                clip.asset_id = asset_ids[clip.asset_id]
                # A cloned project has no copied listening rounds; do not retain
                # provenance that points back across the project boundary.
                clip.audition_id = None
                clip.candidate_id = None
            rows.append(
                (
                    "audio_timeline",
                    pid,
                    canonical(
                        {
                            "project_id": pid,
                            "revision_id": identifier(),
                            "timeline": timeline.model_dump(),
                        }
                    ),
                )
            )
            # Publish all cloned records together; failures leave no partial project
            # or orphaned audio copies, and never delete or move original files.
            with self.store.connect(pid) as connection:
                connection.executemany("INSERT INTO records VALUES (?,?,?)", rows)
        except Exception as exc:
            for path in copied:
                path.unlink(missing_ok=True)
            from .project_storage import remove_empty_project
            remove_empty_project(self.store, pid)
            if isinstance(exc, (OSError, KeyError)):
                raise ChromaError(
                    "project_clone_failed", "Project copy failed; check audio sources and disk space"
                ) from exc
            raise
        return self.get_project(pid)

    @operation("Archive or restore a project after active jobs finish or are cancelled.")
    def archive_project(self, project_id: str, archived: bool = True) -> dict[str, Any]:
        self.project(project_id)
        if self.list_jobs(project_id, limit=1, active_only=True)["total"]:
            raise ChromaError("active_jobs", "Finish or cancel active jobs first")
        def change(p: dict[str, Any]) -> dict[str, Any]:
            return {**p, "archived": archived, "updated_at": now()}
        if self.store.partitioned:
            from .project_storage import update_project_record
            project = update_project_record(self.store, project_id, change)
        else:
            project = self.store.update("project", project_id, change)
        return {"project": project}

    @operation("List auditable built-in scene templates.")
    def list_templates(self) -> dict[str, Any]:
        return {"templates": template_list()}

    @operation("Read a complete editable SceneSpec including its WGSL.")
    def get_template(self, template_id: str) -> dict[str, Any]:
        if template_id not in TEMPLATES:
            raise ChromaError("unknown_template", "Choose an ID from list_templates")
        return {"template_id": template_id, "scene": TEMPLATES[template_id].model_dump()}

    @operation("Create a blank scene by default; optionally provide a template_id or complete shader spec. Templates are not required.")
    def create_scene(
        self, project_id: str, template_id: str | None = None, spec: SceneSpec | None = None
    ) -> dict[str, Any]:
        self.project(project_id, True)
        # Omitted template means an empty canvas, not an implicit visual example.
        if spec is None:
            spec = blank_scene() if template_id is None else SceneSpec.model_validate(self.get_template(template_id)["scene"])
        sid, rid = identifier(), identifier()
        self.store.put(
            "revision",
            rid,
            {
                "id": rid,
                "scene_id": sid,
                "project_id": project_id,
                "parent_revision_id": None,
                "scene": spec.model_dump(),
                "created_at": now(),
            },
        )
        self.store.put(
            "scene",
            sid,
            {
                "id": sid,
                "project_id": project_id,
                "name": spec.name,
                "revision_id": rid,
                "updated_at": now(),
            },
        )
        return self.get_scene(sid)

    @operation("Read current or historical scene code, parameter values, and revision ID.", serialized=False)
    def get_scene(self, scene_id: str, revision_id: str | None = None) -> dict[str, Any]:
        record, spec, rid = self.scene(scene_id, revision_id)
        return {"record": record, "scene": spec.model_dump(), "revision_id": rid}

    @operation(
        "Replace scene code/metadata using expected_revision_id; jobs retain frozen versions."
    )
    def update_scene(
        self, scene_id: str, spec: SceneSpec, expected_revision_id: str
    ) -> dict[str, Any]:
        original, _, _ = self.scene(scene_id)
        self.project(original["project_id"], True)
        rid = identifier()
        # History and current revision are one transaction across all clients.
        self.store.revise_scene(
            scene_id,
            expected_revision_id,
            {
                "id": rid,
                "scene_id": scene_id,
                "project_id": original["project_id"],
                "parent_revision_id": expected_revision_id,
                "scene": spec.model_dump(),
                "created_at": now(),
            },
        )
        return self.get_scene(scene_id)

    @operation("Change only selected parameter values with revision conflict detection.")
    def set_parameters(
        self, scene_id: str, values: dict[str, Any], expected_revision_id: str
    ) -> dict[str, Any]:
        _, spec, _ = self.scene(scene_id)
        data = spec.model_dump()
        data["values"] = {**data["values"], **values}
        return self.update_scene(scene_id, SceneSpec.model_validate(data), expected_revision_id)

    @operation("List immutable scene revisions.")
    def list_revisions(self, scene_id: str, limit: int = 50, offset: int = 0) -> dict[str, Any]:
        record = self.store.get("scene", scene_id)
        return self.store.revision_page(scene_id, limit, offset, project_id=record["project_id"])

    @operation("Restore a historical scene as a new revision.")
    def restore_revision(
        self, scene_id: str, revision_id: str, expected_revision_id: str
    ) -> dict[str, Any]:
        return self.update_scene(
            scene_id, self.scene(scene_id, revision_id)[1], expected_revision_id
        )

    @operation("Compile WGSL on the native GPU and return compiler diagnostics.")
    def validate_scene(self, scene_id: str, revision_id: str | None = None) -> dict[str, Any]:
        _, spec, rid = self.scene(scene_id, revision_id)
        return {**self.renderer.validate(spec), "revision_id": rid}

    @operation("Report transient preview pressure. Expires automatically after one second.", serialized=False)
    def report_preview_activity(self, busy: StrictBool) -> dict[str, Any]:
        self.preview_busy_until = time.monotonic() + 1.0 if busy else 0.0
        return {"busy": busy}

    def live_preview_pixels(self, request: LivePreviewRequest | SequenceLivePreviewRequest) -> np.ndarray:
        # Use the draft's logical coordinates and rational time at reduced raster
        # resolution; scene storage and full-quality delivery settings stay untouched.
        return self.renderer.render(
            request.spec,
            request.settings(),
            request.frame,
            resolution=(request.width, request.height),
        )

    @operation(
        "Render an unsaved draft as a bounded, single-sample sRGB PNG without creating a job.",
        serialized=False,
    )
    def render_live_preview(self, request: LivePreviewRequest | SequenceLivePreviewRequest) -> dict[str, Any]:
        return {
            "images": [preview_image(self.live_preview_pixels(request))],
            "frame": request.frame,
            "fps": request.fps.model_dump(),
            "samples": 1,
            "transient": True,
        }

    @operation("Read cached 8-bit sRGB PNG thumbnails for source frames of one saved work revision.", serialized=False)
    def render_work_thumbnails(self, kind: WorkKind, work_id: str, revision_id: RevisionId,
                               frames: ThumbnailFrames, height: ThumbnailHeight,
                               canvas: ThumbnailCanvas | None = None) -> dict[str, Any]:
        return work_thumbnails(self, kind, work_id, revision_id, frames, height, canvas)

    @operation("List fixed ACES configuration, spaces, displays, and checksum.")
    def list_color_spaces(self) -> dict[str, Any]:
        return color_info()

    @operation("List exact output views including PQ and the official HLG extension.")
    def list_output_transforms(self) -> dict[str, Any]:
        return color_info()

    @operation(
        "Save the project default color pipeline; explicit delivery presets remain authoritative."
    )
    def set_color_pipeline(self, project_id: str, pipeline: ColorPipeline) -> dict[str, Any]:
        self.project(project_id, True)
        transform(np.array([0.18] * 3, dtype=np.float32), pipeline.output)
        return {
            "pipeline": self.store.put("pipeline", project_id, pipeline.model_dump()),
            "configuration": color_info(),
        }

    @operation("Inspect a color or pick OKLCH appearance through the inverse ACES sRGB preview.")
    def resolve_color(self, request: ColorAppearanceRequest) -> dict[str, Any]:
        # Read-only conversion is shared by the picker, CLI and MCP; saving remains
        # an explicit revision-checked scene update through the existing operations.
        return resolve_color(request)

    @operation("Convert 1..4096 RGB samples using the fixed OCIO configuration.")
    def convert_colors(
        self, colors: list[list[float]], output: str = "ACEScg", source: str = "sRGB"
    ) -> dict[str, Any]:
        if not 1 <= len(colors) <= 4096 or any(len(c) != 3 for c in colors):
            raise ChromaError("color_samples", "Provide 1..4096 RGB triplets")
        values = transform(
            np.array(colors, dtype=np.float32).reshape(1, len(colors), 3), output, source
        )
        return {
            "colors": values.reshape(-1, 3).tolist(),
            "source": source,
            "output": output,
            "config": color_config_digest(),
        }

    @operation("Validate pipeline with neutral and high-exposure reference values.")
    def validate_color_pipeline(self, pipeline: ColorPipeline) -> dict[str, Any]:
        return {
            "valid": True,
            "pipeline": pipeline.model_dump(),
            "configuration": color_info(),
            "samples": self.convert_colors(
                [[0.18] * 3, [1.0] * 3, [16.0] * 3], pipeline.output, "ACEScg"
            ),
        }

    @operation("List standardized/custom presets and exact-combination verification evidence.")
    def list_delivery_presets(self) -> dict[str, Any]:
        presets = {
            **{id: preset.model_dump() for id, preset in builtins().items()},
            **{p["id"]: p for p in self.store.list("preset")},
        }
        encoders = available_encoders()
        evidence = self.store.list("evidence")
        items: list[dict[str, Any]] = []
        for record in presets.values():
            try:
                p = DeliveryPreset.model_validate(record)
            except ValidationError as error:
                # One unsupported historical output must not hide all other presets.
                # Keep its parameters/evidence readable, but never certify it as usable.
                items.append(
                    {
                        **record,
                        "availability": "unavailable",
                        "validation_error": error.errors()[0]["msg"],
                        "evidence": [e for e in evidence if e["preset_id"] == record["id"]],
                        "precision_note": "",
                    }
                )
                continue
            items.append(
                {
                    **p.model_dump(),
                    "availability": "experimental"
                    if p.container in {"exr", "png", "tiff", "dpx"} or p.codec in encoders
                    else "unavailable",
                    "evidence": [e for e in evidence if e["preset_id"] == p.id],
                    "precision_note": "This FFmpeg backend accepts at most 10-bit codec input"
                    if p.codec in {"prores_ks", "dnxhd"}
                    else "",
                }
            )
        return {"presets": items}

    @operation("Read complete preset parameters.")
    def get_delivery_preset(self, preset_id: str) -> dict[str, Any]:
        return {"preset": self._preset_payload(preset_id)}

    @operation("Save a custom preset under a new ID; built-ins cannot be overwritten.")
    def save_delivery_preset(self, preset: DeliveryPreset) -> dict[str, Any]:
        if preset.id in builtins():
            raise ChromaError("builtin_preset", "Copy the built-in to a distinct ID")
        custom = DeliveryPreset.model_validate({**preset.model_dump(), "builtin": False})
        return {"preset": self.store.put("preset", custom.id, custom.model_dump())}

    @operation("Import a versioned JSON preset.")
    def import_delivery_preset(self, preset: DeliveryPreset) -> dict[str, Any]:
        return self.save_delivery_preset(preset)

    @operation("Export complete preset JSON.")
    def export_delivery_preset(self, preset_id: str) -> dict[str, Any]:
        return {"filename": preset_id + ".json", "json": self._preset_payload(preset_id)}

    @operation("Validate exact output geometry, codec precision, alpha, and standard timebase.")
    def validate_delivery(self, preset_id: str, settings: RenderSettings) -> dict[str, Any]:
        return self._validate_output(self.preset(preset_id), settings)

    def _validate_output(
        self, original: DeliveryPreset, settings: RenderSettings
    ) -> dict[str, Any]:
        # The same physical checks cover legacy presets and directly configured outputs.
        if (
            original.family == "平台构图"
            and original.settings
            and (original.settings.width, original.settings.height)
            != (settings.width, settings.height)
        ):
            raise ChromaError(
                "preset_geometry",
                f"Preset needs {original.settings.width}x{original.settings.height}; use a matching batch item",
            )
        p = DeliveryPreset.model_validate(
            {**original.model_dump(), "settings": settings.model_dump()}
        )
        if p.container not in {"exr", "png", "tiff", "dpx"} and p.codec not in available_encoders():
            raise ChromaError("encoder_unavailable", f"Encoder {p.codec} unavailable")
        if p.container not in {"exr", "png", "tiff", "dpx"}:
            # Legacy presets must satisfy the same exact native-tag policy as direct outputs.
            if issue := video_tag_issue(p.color.output, p.container):
                raise ChromaError("video_color_tags", issue)
            descriptor = pixel_format_info(p.pixel_format)
            component_depths = [c["bit_depth"] for c in descriptor.get("components", [])[:3]]
            if not component_depths or min(component_depths) < p.bit_depth:
                raise ChromaError(
                    "precision_unavailable",
                    "Pixel input has less precision than the requested chain",
                )
            if p.alpha and (
                not descriptor["flags"].get("alpha")
                or p.codec not in {"prores_ks", "prores_videotoolbox", "ffv1"}
            ):
                raise ChromaError(
                    "alpha_unavailable",
                    "Codec/pixel-format combination does not support alpha here",
                )
        if (
            p.alpha
            and p.container == "mov"
            and not pixel_format_info(p.pixel_format)["flags"].get("alpha")
        ):
            raise ChromaError("alpha_unavailable", "Select an alpha-capable codec input")
        if p.codec in {"prores_ks", "dnxhd"} and p.bit_depth > 10:
            raise ChromaError(
                "precision_unavailable", "This backend cannot supply true 12-bit codec input"
            )
        if p.codec in {"v210", "r210"} and settings.width % 2:
            raise ChromaError("geometry", "10-bit uncompressed MOV requires even width")
        if p.codec == "dnxhd" and (settings.width < 256 or settings.height < 120):
            raise ChromaError("geometry", "DNxHR needs at least 256x120")
        if p.container == "mxf" and settings.fps.ffmpeg not in {
            "24/1",
            "25/1",
            "30/1",
            "50/1",
            "60/1",
            "24000/1001",
            "30000/1001",
            "60000/1001",
        }:
            raise ChromaError("timebase", "MXF needs a standard broadcast timebase")
        return {
            "valid": True,
            "preset": p.model_dump(),
            "estimate": self._estimate_outputs(settings, [original]),
            "evidence": [e for e in self.store.list("evidence") if e["preset_id"] == original.id],
        }

    def submit(
        self,
        scene_id: str,
        settings: RenderSettings,
        presets: list[DeliveryPreset],
        kind: Literal["frame", "preview", "sequence", "delivery", "probe"],
        key: str,
        revision_id: str | None = None,
        frame_indices: list[int] | None = None,
        export_directory: str | None = None,
    ) -> dict[str, Any]:
        record, spec, rid = self.scene(scene_id, revision_id)
        self.project(record["project_id"], True)
        if not key or len(key) > 200:
            raise ChromaError("idempotency_key", "Supply a key of 1..200 characters")
        if frame_indices is not None and (
            not frame_indices
            or len(frame_indices) > 256
            or min(frame_indices) < 0
            or max(frame_indices) > 10_000_000
            or len(set(frame_indices)) != len(frame_indices)
        ):
            raise ChromaError("frame_indices", "Provide 1..256 non-negative frame indices")
        for p in presets:
            self._validate_output(p, settings)
        frame_count = len(frame_indices) if frame_indices else settings.frames
        required = self._estimate_outputs(
            settings.model_copy(update={"frames": frame_count}), presets
        )["minimum_free_bytes"]
        if shutil.disk_usage(self.store.root).free < required:
            raise ChromaError(
                "disk_space", "Insufficient float-cache space", required_bytes=required
            )
        snapshot = {
            "scene": spec.model_dump(),
            "revision_id": rid,
            "settings": settings.model_dump(),
            "outputs": [p.model_dump() for p in presets],
            "kind": kind,
            "frame_indices": frame_indices,
            "color_configuration": color_info(),
            "renderer": "chromascript-0.1.0",
            "runtime": runtime_identity(),
            "gpu_backend": self.renderer.info,
        }
        destination = None
        if kind == "delivery":
            # Freeze the user-selected parent in the same identity
            # as the scene/outputs. Changing a destination requires a new request key.
            destination = self.get_delivery_export_options(export_directory, record["project_id"])["directory"]
            snapshot.update(export_directory=destination, export_root=destination)
            # Freeze audio content and edit revision alongside the visual recipe.
            if audio := freeze_audio(self.store, record["project_id"], settings):
                snapshot["audio"] = audio
            if subtitles := freeze_subtitles(self.store, record["project_id"], settings):
                snapshot["subtitles"] = subtitles
        digest = hashlib.sha256(canonical(snapshot).encode()).hexdigest()
        stamp = now()
        job = Job(
            id=identifier(),
            project_id=record["project_id"],
            scene_id=scene_id,
            revision_id=rid,
            kind=kind,
            status="queued",
            settings=settings,
            outputs=presets,
            frame_indices=frame_indices,
            created_at=stamp,
            updated_at=stamp,
            snapshot_hash=digest,
            idempotency_key=key,
        )
        if destination is not None:
            job.export_path = str(Path(destination) / bundle_name(spec.name, job.id))
        return {"job": self.store.create_job(key, digest, job.model_dump(), snapshot)}

    @operation("Queue one unbaked EXR frame and its sRGB PNG preview.")
    def render_frame(
        self,
        scene_id: str,
        frame: int = 0,
        width: int = 960,
        height: int = 540,
        samples: Literal[1, 4, 16] = 4,
        idempotency_key: str = "",
        revision_id: str | None = None,
        fps: Rational | None = None,
    ) -> dict[str, Any]:
        return self.submit(
            scene_id,
            RenderSettings(
                width=width,
                height=height,
                frames=1,
                start_frame=frame,
                samples=samples,
                fps=fps or Rational(),
            ),
            [],
            "frame",
            idempotency_key or identifier(),
            revision_id,
        )

    @operation("Queue selected keyframes, preserving original frame indices and timebase.")
    def render_keyframes(
        self,
        scene_id: str,
        frame_indices: list[int],
        settings: RenderSettings,
        idempotency_key: str = "",
        revision_id: str | None = None,
    ) -> dict[str, Any]:
        return self.submit(
            scene_id,
            settings,
            [],
            "frame",
            idempotency_key or identifier(),
            revision_id=revision_id,
            frame_indices=frame_indices,
        )

    @operation(
        "Queue a fixed sRGB motion preview, independent of delivery color; retrieve PNG artifacts as native model images."
    )
    def render_preview(
        self,
        scene_id: str,
        settings: RenderSettings | None = None,
        idempotency_key: str = "",
        revision_id: str | None = None,
    ) -> dict[str, Any]:
        return self.submit(
            scene_id,
            settings or RenderSettings(width=960, height=540, frames=120),
            # Never inherit a project/delivery Gamma for the browser's sRGB viewer.
            [self.preset("h264-srgb-preview")],
            "preview",
            idempotency_key or identifier(),
            revision_id,
        )

    @operation("Queue a floating-point EXR image sequence.")
    def render_sequence(
        self,
        scene_id: str,
        settings: RenderSettings,
        preset_id: str = "exr-16-zip",
        idempotency_key: str = "",
        revision_id: str | None = None,
    ) -> dict[str, Any]:
        p = self.preset(preset_id)
        if p.container != "exr":
            raise ChromaError("sequence_preset", "Choose an EXR master preset")
        # Sequence exports honor the same explicit immutable revision as previews.
        return self.submit(
            scene_id, settings, [p], "sequence", idempotency_key or identifier(), revision_id
        )

    @operation(
        "Submit frozen multi-preset delivery; identical idempotency keys never duplicate work."
    )
    def submit_delivery(
        self,
        scene_id: str,
        settings: RenderSettings,
        preset_ids: list[str],
        idempotency_key: str,
        revision_id: str | None = None,
        export_directory: str | None = None,
    ) -> dict[str, Any]:
        if not preset_ids or len(preset_ids) > 40 or len(set(preset_ids)) != len(preset_ids):
            raise ChromaError("preset_selection", "Choose 1..40 distinct presets")
        return self.submit(
            scene_id,
            settings,
            [self.preset(id) for id in preset_ids],
            "delivery",
            idempotency_key,
            revision_id,
            export_directory=export_directory,
        )

    @operation(
        "Read native folder-selection capabilities and validate any writable export directory without writing."
    )
    def get_delivery_export_options(self, export_directory: str | None = None, project_id: str | None = None) -> dict[str, Any]:
        # Explicit external destinations remain untouched; only the default follows the project.
        default = str(self.store.project_directory(project_id) / "交付") if project_id and self.store.partitioned else str(self.store.root / "exports")
        directory = resolve_export_directory(
            default if export_directory is None else export_directory
        )
        return {
            "directory": str(directory),
            "default_directory": default,
            "allowed_roots": [],
            "unrestricted": True,
            "directory_picker": directory_picker_available(),
        }

    @operation("Choose an export directory in the native system dialog; cancellation preserves the draft.", serialized=False)
    def choose_export_directory(self, initial_directory: str | None = None) -> dict[str, Any]:
        initial = Path(initial_directory) if initial_directory else self.store.root / "exports"
        return choose_directory(initial)

    @operation("Open an existing export directory in the local file manager.", serialized=False)
    def open_export_directory(self, directory: str) -> dict[str, Any]:
        return open_directory(directory)

    @operation("Query linked delivery dropdown options from the installed codec capabilities.")
    def get_delivery_options(
        self, configuration: DeliveryConfiguration | None = None, changed_field: str | None = None
    ) -> dict[str, Any]:
        from .delivery import delivery_options

        return delivery_options(configuration, changed_field)

    @operation("Validate user-selected delivery fields without creating or saving a preset.")
    def validate_delivery_configuration(
        self, configuration: DeliveryConfiguration, settings: RenderSettings
    ) -> dict[str, Any]:
        from .delivery import configured_output

        output = configured_output(configuration)
        result = self._validate_output(output, settings)
        result["output"] = result.pop("preset")
        return {**result, "configuration": configuration.model_dump()}

    @operation("Estimate storage for directly configured delivery formats.")
    def estimate_delivery(
        self, settings: RenderSettings, configurations: list[DeliveryConfiguration]
    ) -> dict[str, Any]:
        from .delivery import configured_output

        if not 1 <= len(configurations) <= 20:
            raise ChromaError("delivery_count", "请选择 1–20 个交付目标。")
        return self._estimate_outputs(settings, [configured_output(c) for c in configurations])

    @operation("Submit user-selected formats directly, without preset IDs or a saved preset.")
    def submit_configured_delivery(
        self,
        scene_id: str,
        settings: RenderSettings,
        configurations: list[DeliveryConfiguration],
        idempotency_key: str,
        revision_id: str | None = None,
        export_directory: str | None = None,
    ) -> dict[str, Any]:
        from .delivery import configured_output

        if not 1 <= len(configurations) <= 20:
            raise ChromaError("delivery_count", "请选择 1–20 个交付目标。")
        # Compare frozen outputs: Auto and explicit Video/Full can be identical
        # even when the user's editable configuration objects differ.
        outputs = [configured_output(c) for c in configurations]
        if len({canonical(output.model_dump()) for output in outputs}) != len(outputs):
            raise ChromaError("duplicate_deliveries", "交付设置重复，请调整或移除重复目标。")
        return self.submit(
            scene_id,
            settings,
            outputs,
            "delivery",
            idempotency_key,
            revision_id,
            export_directory=export_directory,
        )

    @operation(
        "List jobs with pagination. Optionally filter active jobs or changed IDs "
        "and return compact status summaries.",
        serialized=False,
    )
    def list_jobs(
        self,
        project_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
        kind: Literal["frame", "preview", "sequence", "delivery", "probe", "motion"] | None = None,
        summary: StrictBool = False,
        active_only: StrictBool = False,
        job_ids: Annotated[list[str], Field(min_length=1, max_length=200)] | None = None,
    ) -> dict[str, Any]:
        # Read transactions do not queue behind GPU previews or project mutations.
        return self.store.job_page(
            project_id, kind, limit, offset, summary=summary, active_only=active_only,
            job_ids=job_ids,
        )

    @operation(
        "Scan compact job statuses in stable project/job ID order. Pass next_cursor "
        "unchanged until null. Active-only scans skip jobs that have finished.",
        serialized=False,
    )
    def list_job_summaries(
        self, cursor: tuple[str, str] | None = None,
        limit: Annotated[int, Field(strict=True, ge=1, le=200)] = 200,
        active_only: StrictBool = False,
    ) -> dict[str, Any]:
        return self.store.job_summaries(cursor, limit, active_only)

    @operation("Read durable progress, errors, and artifact IDs.", serialized=False)
    def get_job(self, job_id: str) -> dict[str, Any]:
        job = self.store.get("job", job_id)
        return {
            "job": job,
            "artifacts": self.store.job_artifacts(job_id, project_id=job.get("project_id")),
        }

    @operation("Read a bounded tail of the worker log.")
    def get_job_log(self, job_id: str, max_chars: int = 8000) -> dict[str, Any]:
        self.store.get("job", job_id)
        if not 1 <= max_chars <= 64000:
            raise ChromaError("log_limit", "max_chars must be 1..64000")
        p = self.store.file(f"jobs/{job_id}/worker.log")
        return {"text": p.read_text(errors="replace")[-max_chars:] if p.exists() else ""}

    @operation("Cancel queued/running work; completed master frames remain resumable.")
    def cancel_job(self, job_id: str) -> dict[str, Any]:
        job = self.store.get("job", job_id)
        if job["status"] not in {"queued", "running"}:
            return {"job": job}
        # A completion racing cancellation must remain a completed job.
        job = self.store.update(
            "job",
            job_id,
            lambda j: (
                {**j, "status": "cancelled", "stage": "cancelled", "updated_at": now()}
                if j["status"] in {"queued", "running"}
                else j
            ),
        )
        if job["status"] != "cancelled":
            return self.get_job(job_id)
        if job.get("pid"):
            try:
                p = psutil.Process(job["pid"])
                if abs(p.create_time() - (job.get("process_started") or 0)) < 0.1:
                    os.killpg(p.pid, signal.SIGTERM)
            except (ProcessLookupError, psutil.NoSuchProcess):
                pass
        return self.get_job(job_id)

    @operation("Resume a failed/cancelled/interrupted job using its frozen code and color config.")
    def resume_job(self, job_id: str) -> dict[str, Any]:
        job = self.store.get("job", job_id)
        if job["status"] not in {"failed", "cancelled", "interrupted"}:
            raise ChromaError("job_state", "Job is not resumable")
        snapshot = self.store.get("snapshot", job_id)
        if self.store.partitioned:
            from .project_storage import delivery_root
            relocated = delivery_root(self.store, job_id)
            if relocated is not None and str(relocated) != job.get('export_path'):
                raise ChromaError('project_moved', '项目已搬移，旧任务的目标路径已冻结；请新建交付任务。')
        if hashlib.sha256(canonical(snapshot).encode()).hexdigest() != job["snapshot_hash"]:
            raise ChromaError("snapshot_corrupt", "Frozen configuration checksum mismatch")
        # Both engines freeze their runtime and OCIO configuration before caching masters.
        identity = motion_identity() if job["kind"] == "motion" else runtime_identity()
        if snapshot.get("runtime") != identity:
            raise ChromaError(
                "runtime_changed", "Renderer or dependencies changed; submit a new job"
            )
        if color_config_digest() != snapshot["color_configuration"]["sha256"]:
            raise ChromaError("config_changed", "Installed color configuration changed")
        self.store.update(
            "job",
            job_id,
            lambda j: {
                **j,
                "status": "queued",
                "stage": "queued",
                "pid": None,
                "process_started": None,
                "error": None,
                "updated_at": now(),
            },
        )
        return self.get_job(job_id)

    @operation("Retry export while reusing verified master frames.")
    def retry_export(self, job_id: str) -> dict[str, Any]:
        return self.resume_job(job_id)

    @operation("List managed artifacts with optional project/job filtering.", serialized=False)
    def list_artifacts(
        self,
        project_id: str | None = None,
        job_id: str | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        return self.store.artifact_page(project_id, job_id, limit, offset)

    @operation("Read artifact metadata; bounded PNGs can be returned as native MCP images.")
    def get_artifact(self, artifact_id: str, include_image: bool = False) -> dict[str, Any]:
        a = self.store.get("artifact", artifact_id)
        path = artifact_path(self.store, a)
        virtual = a.get("representation", "file") == "zip-stream"
        if virtual:
            archive_members(self.store, a)
        elif not path.exists():
            raise ChromaError("artifact_missing", "成果文件已移动或删除，请检查交付目录。")
        result: dict[str, Any] = {
            "artifact": a,
            "resource_uri": f"chromascript://artifacts/{artifact_id}",
            "local_path": None if virtual else str(path),
        }
        # Return usable local/media references without placing bearer secrets in URLs.
        if path.is_file() or virtual:
            from .runtime import endpoint

            try:
                descriptor = endpoint(self.store.root)
                result["url"] = descriptor["url"] + f"/api/artifacts/{artifact_id}"
                result["requires_local_session"] = True
            except ChromaError:
                pass
        if include_image:
            if (
                a["mime_type"] != "image/png" or a["size_bytes"] is None
                or a["size_bytes"] > 8 * 1024**2
            ):
                raise ChromaError("image_preview", "Select a bounded PNG preview")
            result["images"] = [
                {"mime_type": "image/png", "data": base64.b64encode(path.read_bytes()).decode()}
            ]
        if (
            a["mime_type"] in {"application/json", "text/plain"}
            and path.stat().st_size <= 2 * 1024**2
        ):
            result["text"] = path.read_text()
        return result

    @operation(
        "Copy a managed artifact or stream its on-demand ZIP to a writable destination without overwriting files.",
        serialized=False,
    )
    def export_artifact(self, artifact_id: str, destination: str) -> dict[str, Any]:
        a = self.store.get("artifact", artifact_id)
        source = artifact_path(self.store, a)
        virtual = a.get("representation", "file") == "zip-stream"
        members = archive_members(self.store, a) if virtual else []
        raw_target = Path(destination).expanduser()
        if not raw_target.is_absolute() or "\x00" in destination:
            raise ChromaError("export_directory", "请输入导出目标的绝对路径。")
        target = resolve_export_directory(str(raw_target.parent)) / raw_target.name
        if target.exists() or target.is_symlink():
            raise ChromaError("file_exists", "Choose a new destination")
        target.parent.mkdir(parents=True, exist_ok=True)
        created = False
        try:
            if virtual:
                # No daemon-side cache: the explicit user-selected output is the ZIP.
                with target.open("xb") as dst:
                    created = True
                    chunks = stream_zip(members)
                    try:
                        for chunk in chunks:
                            dst.write(chunk)
                    finally:
                        chunks.close()
            elif source.is_dir():
                shutil.copytree(source, target)
            else:
                # Exclusive creation keeps a concurrently created file intact too.
                with source.open("rb") as src, target.open("xb") as dst:
                    shutil.copyfileobj(src, dst)
        except FileExistsError as exc:
            raise ChromaError("file_exists", "Choose a new destination") from exc
        except ChromaError:
            if created:
                target.unlink(missing_ok=True)
            raise
        except OSError as exc:
            if created:
                target.unlink(missing_ok=True)
            raise ChromaError("export_failed", "导出写入失败，请检查磁盘空间和目录权限。") from exc
        return {"destination": str(target), "directory": str(target if source.is_dir() and not virtual else target.parent), "artifact_id": artifact_id}

    @operation("Inspect original image range, storage depth, negative/high values, and alpha.")
    def inspect_frame(self, artifact_id: str) -> dict[str, Any]:
        a = self.store.get("artifact", artifact_id)
        if not a["mime_type"].startswith("image/"):
            raise ChromaError("image_required", "Select an individual image artifact")
        pixels, metadata = read_image(artifact_path(self.store, a))
        # Count one stored channel at a time to avoid RGB-sized temporary masks.
        rgb = np.moveaxis(pixels[..., :3], -1, 0)
        return {
            "metadata": metadata,
            **channel_extrema(pixels),
            "mean": pixels.mean(axis=(0, 1)).tolist(),
            "negative_rgb_values": sum(int(np.count_nonzero(plane < 0)) for plane in rgb),
            "high_rgb_values": sum(int(np.count_nonzero(plane > 1)) for plane in rgb),
            "non_finite": pixels.size - int(np.count_nonzero(np.isfinite(pixels))),
            "alpha_present": pixels.shape[2] == 4,
        }

    @operation("Sample straight original image pixels using top-left integer coordinates.")
    def sample_pixels(self, artifact_id: str, points: list[list[int]]) -> dict[str, Any]:
        a = self.store.get("artifact", artifact_id)
        if not a["mime_type"].startswith("image/") or not 1 <= len(points) <= 4096:
            raise ChromaError("pixel_samples", "Select an image and 1..4096 points")
        pixels, metadata = read_image(artifact_path(self.store, a))
        values = []
        for point in points:
            if len(point) != 2 or not (
                0 <= point[0] < pixels.shape[1] and 0 <= point[1] < pixels.shape[0]
            ):
                raise ChromaError("pixel_bounds", "Coordinate outside image")
            x, y = point
            values.append({"x": x, "y": y, "values": pixels[y, x].tolist()})
        return {
            "pixels": values,
            "color_space": metadata.get(
                "chromascript:color_space", metadata.get("oiio:ColorSpace")
            ),
            "association": "straight",
        }

    @operation("Compare equal-size images in the same stored color space.")
    def compare_frames(self, first_artifact_id: str, second_artifact_id: str) -> dict[str, Any]:
        aa, bb = (
            self.store.get("artifact", first_artifact_id),
            self.store.get("artifact", second_artifact_id),
        )
        a, am = read_image(artifact_path(self.store, aa))
        b, bm = read_image(artifact_path(self.store, bb))
        first_space = (
            aa["metadata"].get("color_space")
            or am.get("chromascript:color_space")
            or am.get("oiio:ColorSpace")
        )
        second_space = (
            bb["metadata"].get("color_space")
            or bm.get("chromascript:color_space")
            or bm.get("oiio:ColorSpace")
        )
        if a.shape != b.shape or not first_space or first_space != second_space:
            raise ChromaError(
                "comparison_space", "Images must share size, channels, and color space"
            )
        diff = a.astype(np.float64) - b
        return {
            "max_absolute_error": float(np.abs(diff).max()),
            "mean_absolute_error": float(np.abs(diff).mean()),
            "rmse": float(np.sqrt(np.mean(diff**2))),
        }

    @operation("Inspect actual video streams, decoded frame count, timebase and color metadata.")
    def probe_media(self, artifact_id: str) -> dict[str, Any]:
        a = self.store.get("artifact", artifact_id)
        return {"probe": probe(artifact_path(self.store, a))}

    @operation("Read the completed delivery verification report.")
    def validate_delivery_output(self, job_id: str) -> dict[str, Any]:
        artifacts = [
            a
            for a in self.store.job_artifacts(job_id)
            if a["kind"] == "report"
        ]
        if not artifacts:
            raise ChromaError("report_pending", "The job has not produced a report yet")
        return json.loads(artifact_path(self.store, artifacts[0]).read_text())

    @operation(
        "Submit multiple resolutions/frame rates as idempotent, separately tracked batch jobs."
    )
    def submit_batch(
        self, scene_id: str, deliveries: list[DeliveryRequest], idempotency_key: str
    ) -> dict[str, Any]:
        if not 1 <= len(deliveries) <= 20 or not 1 <= len(idempotency_key) <= 180:
            raise ChromaError("batch_size", "Provide 1..20 deliveries and a 1..180 character key")
        _, _, revision = self.scene(scene_id)
        for item in deliveries:
            for preset_id in item.preset_ids:
                self.validate_delivery(preset_id, item.settings)
        jobs = []
        try:
            for index, item in enumerate(deliveries):
                jobs.append(
                    self.submit_delivery(
                        scene_id,
                        item.settings,
                        item.preset_ids,
                        f"{idempotency_key}:{index}",
                        revision,
                    )["job"]
                )
        except ChromaError as exc:
            raise ChromaError(
                exc.code, exc.message, **{**exc.details, "created_job_ids": [j["id"] for j in jobs]}
            ) from exc
        return {"jobs": jobs, "batch_key": idempotency_key}

    @operation(
        "Submit the project's default color output, selecting a suitable standardized preset."
    )
    def submit_default_delivery(
        self, scene_id: str, settings: RenderSettings, idempotency_key: str
    ) -> dict[str, Any]:
        from .delivery import delivery_options

        record, _, _ = self.scene(scene_id)
        output = ColorPipeline.model_validate(self._project_pipeline(record["project_id"])).output
        # Keep established preset identities for existing project defaults.
        selected = {
            "ACEScg": "exr-16-zip",
            "ACES2065-1": "aces2065-archive",
            "PQ": "hdr-pq",
            "HLG": "hdr-hlg",
        }.get(output)
        if selected:
            return self.submit_delivery(scene_id, settings, [selected], idempotency_key)

        # Scene log belongs in EXR. Display defaults require exact native tags,
        # even when the linked format picker would suggest a different encoding.
        if output == "ACEScct":
            request = DeliveryConfiguration(
                container="exr", codec="exr", color_output=output, alpha_mode="straight"
            )
        elif issue := video_tag_issue(output):
            raise ChromaError("video_color_tags", issue)
        elif output == "P3-PQ":
            request = DeliveryConfiguration(container="mp4", codec="hevc", color_output=output)
        else:
            request = DeliveryConfiguration(container="mov", codec="prores", color_output=output)
        configuration = DeliveryConfiguration.model_validate(
            delivery_options(request, "color_output")["configuration"]
        )
        if configuration.codec != request.codec or configuration.color_output != output:
            raise ChromaError(
                "delivery_unavailable", "本机没有匹配此项目色彩设置的默认交付格式。", output=output
            )
        return self.submit_configured_delivery(
            scene_id, settings, [configuration], idempotency_key
        )

    @operation(
        "Read the exact-combination verification matrix; format families are not blanket-certified."
    )
    def get_verification_matrix(
        self, preset_id: str | None = None, limit: int = 50, offset: int = 0
    ) -> dict[str, Any]:
        return self.page(
            [
                e
                for e in self.store.list("evidence")
                if preset_id is None or e["preset_id"] == preset_id
            ],
            limit,
            offset,
        )
