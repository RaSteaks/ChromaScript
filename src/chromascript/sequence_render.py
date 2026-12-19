"""Freeze a multi-work timeline and feed its linear composite into the motion worker."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
from bisect import bisect_left
from collections.abc import Callable, Generator
from contextlib import ExitStack, closing
from itertools import batched
from pathlib import Path
from typing import Any

import numpy as np
import psutil
from PIL import Image

from .audio import freeze_audio
from .color import color_info, process_strips
from .encoding import available_encoders
from .errors import ChromaError
from .exports import DESTINATION_LAYOUT, bundle_name, volume_identity
from .exports import export_directory as resolve_directory
from .gpu import Renderer
from .models import Job, MotionRenderSettings, SceneSpec
from .motion import (
    MotionOutput,
    MotionSpec,
    browser_executable,
    motion_identity,
    require_motion_renderer,
    resolve_motion_output,
)
from .motion_color import decode_float_frame
from .motion_render import iter_float_frames
from .motion_storage import estimate_storage
from .motion_timing import MotionTiming, motion_time_plan
from .motion_video_plan import resolve_video_execution
from .operations import operation
from .sequence import (
    SequenceOperations,
    SequenceTimeline,
    VideoClip,
    _check_revision,
    _clips,
    _history,
    _record,
    _work,
    read_sequence,
)
from .sequence_color import screenshot_to_aces, sdr_mapping
from .store import Store, canonical, identifier, now
from .subtitles import freeze_subtitles
from .tools import motion_command, motion_runtime_root

SDR_BATCH = 8


def sequence_output(settings: MotionRenderSettings, output: MotionOutput | None) -> MotionOutput:
    if output is None:
        output = MotionOutput(render_scale=1)
    elif "render_scale" not in output.model_fields_set:
        output = output.model_copy(update={"render_scale": 1})
    if (
        output.render_scale != 1
        or output.temporal_samples != 1
        or output.render_workers != 1
        or output.fps is not None
        and output.fps != settings.fps
    ):
        raise ChromaError("sequence_output", "序列交付使用序列帧率、原始尺寸、单路和每帧一次采样。")
    if output.video in {"rec709", "prores-4444-acescct"}:
        raise ChromaError("sequence_output", "此序列不支持所选视频编码。")
    if output.video != "none" and (settings.width % 2 or settings.height % 2):
        raise ChromaError("motion_dimensions", "视频交付需要偶数宽高。")
    return resolve_motion_output("sequence-v1", output)


def sequence_settings(timeline: SequenceTimeline) -> MotionRenderSettings:
    end = max(
        (c.start_frame + c.duration_frames for t in timeline.tracks for c in t.clips), default=0
    )
    if not end:
        raise ChromaError("sequence_empty", "请先在序列中添加片段。")
    if end > 2_147_483_647 or max(timeline.width, timeline.height) > 2_147_483_647:
        raise ChromaError("sequence_range", "序列尺寸或帧数超出渲染规格。")
    return MotionRenderSettings(
        width=timeline.width, height=timeline.height, frames=end, fps=timeline.fps, samples=1
    )


class SequenceRenderOperations(SequenceOperations):
    def _sequence_record(self, project_id: str, expected: str) -> dict[str, Any]:
        self.project(project_id)
        with self.store.connect(project_id) as db:
            record = read_sequence(db, project_id)
        _check_revision(record, expected)
        return record

    @operation(
        "Resolve the saved sequence duration, rational rate, and output sampling.", serialized=False
    )
    def get_sequence_time_plan(
        self, project_id: str, expected_revision_id: str, output: MotionOutput | None = None
    ) -> dict[str, Any]:
        record = self._sequence_record(project_id, expected_revision_id)
        settings = sequence_settings(SequenceTimeline.model_validate(record["sequence"]))
        plan = motion_time_plan(settings, sequence_output(settings, output))
        return {
            "plan": plan.model_dump(),
            "settings": settings.model_dump(),
            "source_duration": settings.duration,
            "output_duration": settings.duration,
        }

    @operation(
        "Estimate sequence delivery storage at the saved raster and rational timebase.",
        serialized=False,
    )
    def estimate_sequence_render(
        self,
        project_id: str,
        expected_revision_id: str,
        output: MotionOutput | None = None,
        export_directory: str | None = None,
    ) -> dict[str, Any]:
        record = self._sequence_record(project_id, expected_revision_id)
        timeline = SequenceTimeline.model_validate(record["sequence"])
        settings = sequence_settings(timeline)
        output = sequence_output(settings, output)
        destination = self._sequence_destination(project_id, export_directory)
        return _estimate(self.store, settings, timeline, output, destination, project_id)

    def _sequence_destination(self, project_id: str, directory: str | None) -> Path:
        if directory is None:
            directory = str(
                self.store.project_directory(project_id) / "交付"
                if self.store.partitioned
                else self.store.root / "exports"
            )
        return resolve_directory(directory)

    @operation(
        "Freeze a saved sequence, work revisions and soundtrack. Queue one ACEScg composite and verified delivery."
    )
    def submit_sequence_render(
        self,
        project_id: str,
        expected_revision_id: str,
        output: MotionOutput | None = None,
        export_directory: str | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        project = self.project(project_id, True)
        if idempotency_key is not None and not 1 <= len(idempotency_key) <= 200:
            raise ChromaError("idempotency_key", "请求标识需要 1–200 字符。")
        key = idempotency_key or identifier()
        destination = self._sequence_destination(project_id, export_directory)
        with self.store.connect(project_id) as db:
            # The project write lock also keeps freeze_audio's separate readers on the
            # same revision as all video pointers until the last asset has been captured.
            db.execute("BEGIN IMMEDIATE")
            record = read_sequence(db, project_id)
            _check_revision(record, expected_revision_id)
            timeline = SequenceTimeline.model_validate(record["sequence"])
            settings = sequence_settings(timeline)
            output = sequence_output(settings, output)
            works = {}
            for kind, identity in dict.fromkeys(
                (c["work"]["kind"], c["work"]["id"]) for c in _clips(record)
            ):
                work = _work(db, project_id, kind, identity)
                revision = _record(db, _history(kind), work["revision_id"])
                if revision is None or revision["scene_id"] != identity:
                    raise ChromaError("sequence_work", "序列引用的作品修订缺失。")
                source = revision["scene"]
                if kind == "motion_scene":
                    source = {**source, "engine": source.get("engine", "remotion-sdr-v1")}
                works[f"{kind}:{identity}"] = {"revision_id": revision["id"], "spec": source}
            # Freeze selected SRTs against the full cut while the project revision is locked.
            subtitles = freeze_subtitles(self.store, project_id, settings)
            audio = freeze_audio(self.store, project_id, settings)
            audio_record = audio or _record(db, "audio_timeline", project_id) or {"revision_id": "0"}
            # Admission and the frozen mix use the same soundtrack, including a
            # saved empty timeline whose revision matters on an idempotent retry.
            estimate = _estimate(self.store, settings, timeline, output, destination, project_id)

        active = [c for t in timeline.tracks if t.enabled for c in t.clips]
        if any(c.source_start_frame + c.duration_frames > 2_147_483_647 for c in active):
            raise ChromaError("sequence_range", "源片段帧范围超出渲染规格。")
        engines = {
            works[f"{c.work.kind}:{c.work.id}"]["spec"].get("engine", "wgsl") for c in active
        }
        require_motion_renderer(engines)
        tracks = sum(t.enabled and bool(t.clips) for t in timeline.tracks)
        if (
            settings.width * settings.height * (128 + 96 * tracks) + settings.frames * 1024
            > psutil.virtual_memory().available * 0.7
        ):
            raise ChromaError("motion_memory", "当前可用内存不足以渲染此序列。")
        if not estimate["sufficient"]:
            raise ChromaError("disk_space", "序列导出空间不足。", estimate=estimate)
        prior = self.store.request_snapshot(key)
        if prior is not None:
            execution = prior.get("video_execution")
        else:
            # The composite is a CPU float producer even when a clip used a GPU.
            plan = resolve_video_execution("sequence-v1", output, settings, self.store.root)
            if plan and plan.preset.codec not in available_encoders():
                raise ChromaError("motion_encoder", f"本机 FFmpeg 缺少 {plan.preset.codec}。")
            execution = plan.model_dump() if plan else None
        name = project["name"] + "-序列"
        snapshot = {
            "kind": "motion",
            "engine": "sequence-v1",
            "project_id": project_id,
            "revision_id": expected_revision_id,
            "scene": {"name": name},
            "sequence": record["sequence"],
            "works": works,
            "audio": audio,
            **({"subtitles": subtitles} if subtitles else {}),
            "audio_revision_id": audio_record["revision_id"],
            "runtime": motion_identity(),
            "color_configuration": color_info(),
            "sdr_mapping": sdr_mapping(output.video) if "remotion-sdr-v1" in engines else None,
            "settings": settings.model_dump(),
            "output": output.model_dump(),
            "video_execution": execution,
            "time_plan": motion_time_plan(settings, output).model_dump(),
            "export_directory": str(destination),
            "export_root": str(destination),
            "storage_layout": DESTINATION_LAYOUT,
            "destination_volume": volume_identity(destination),
        }
        digest = hashlib.sha256(canonical(snapshot).encode()).hexdigest()
        stamp = now()
        job = Job(
            id=identifier(),
            project_id=project_id,
            scene_id=project_id,
            revision_id=expected_revision_id,
            kind="motion",
            status="queued",
            settings=settings,
            created_at=stamp,
            updated_at=stamp,
            snapshot_hash=digest,
            idempotency_key=key,
        )
        job.export_path = str(destination / bundle_name(name, job.id))
        return {
            "job": self.store.create_job(key, digest, job.model_dump(), snapshot),
            "video_execution": execution,
        }


def _estimate(
    store: Store,
    settings: MotionRenderSettings,
    timeline: SequenceTimeline,
    output: MotionOutput,
    destination: Path,
    project_id: str,
) -> dict[str, Any]:
    result = estimate_storage(store, settings, "sequence-v1", output, destination, project_id)
    # Each active track may retain a bounded screenshot batch or one RGBA32F
    # transport while another track is sampled. The composite adds one raw frame.
    tracks = sum(t.enabled and bool(t.clips) for t in timeline.tracks)
    extra = settings.width * settings.height * tracks * max(16, SDR_BATCH * 4)
    for field in (
        "intermediate_budget_bytes",
        "estimated_peak_bytes",
        "destination_required_bytes",
    ):
        result[field] += extra
    result["destination_sufficient"] = (
        result["destination_free_bytes"] >= result["destination_required_bytes"]
    )
    result["sufficient"] = result["workspace_sufficient"] and result["destination_sufficient"]
    return result


def _sdr_frames(
    spec: MotionSpec,
    indices: list[int],
    directory: Path,
    mapping: dict[str, Any],
    record: Callable[[str, dict[str, Any]], None],
) -> Generator[np.ndarray, None, None]:
    plan = motion_time_plan(spec.settings(), MotionTiming())
    runtime = motion_runtime_root()
    browser = browser_executable()
    for batch in batched(indices, SDR_BATCH):
        with tempfile.TemporaryDirectory(dir=directory) as temporary:
            root = Path(temporary)
            request = {
                "spec": spec.model_dump(),
                "directory": temporary,
                "frames": str(root / "frames"),
                "browser": browser,
                "python": sys.executable,
                "frame_indices": batch,
                "time_plan": plan.model_dump(),
                "sequence_identity": True,
            }
            try:
                result = subprocess.run(
                    motion_command(runtime, "sdr-runtime.mjs", "frames"),
                    input=canonical(request),
                    cwd=runtime,
                    capture_output=True,
                    text=True,
                    timeout=60 * len(batch),
                )
            except subprocess.TimeoutExpired as exc:
                raise ChromaError("motion_timeout", "序列 SDR 截图超时。") from exc
            if result.returncode:
                raise ChromaError("motion_render", f"序列 SDR 截图失败：{result.stderr[-3000:]}")
            renderer_info = json.loads((root / "renderer.json").read_text())
            for frame in batch:
                with Image.open(root / "frames" / f"frame-{frame}.png") as image:
                    # Pillow exposes the decoded mode; check PNG IHDR sample depth
                    # as well, since converting a 16-bit PNG to RGB can hide rounding.
                    if image.format != "PNG" or image.mode not in {"RGB", "RGBA"}:
                        raise ChromaError("motion_frame", "序列 SDR 来源需要 RGB 或 RGBA PNG。")
                    with open(image.filename, "rb") as header:
                        depth = header.read(25)[24]
                    if depth != 8:
                        raise ChromaError("motion_frame", "序列 SDR 截图必须是每通道 8 位。")
                    record(
                        spec.engine, {**renderer_info, "format": image.format, "bit_depth": depth}
                    )
                    if image.size != (spec.width, spec.height):
                        raise ChromaError("motion_frame", "序列截图尺寸不符。")
                    yield screenshot_to_aces(
                        np.asarray(image.convert("RGBA"), dtype=np.float32) / 255, mapping
                    )


def iter_sequence_frames(
    snapshot: dict[str, Any], work: Path, indices: list[int], expected: dict[str, Any] | None
) -> Generator[tuple[int, memoryview], None, None]:
    from .motion_worker import atomic_json

    timeline = SequenceTimeline.model_validate(snapshot["sequence"])
    settings = sequence_settings(timeline)
    source_ends: dict[str, int] = {}
    for track in timeline.tracks:
        if not track.enabled:
            continue
        for clip in track.clips:
            key = f"{clip.work.kind}:{clip.work.id}"
            source_ends[key] = max(
                source_ends.get(key, 0), clip.source_start_frame + clip.duration_frames
            )
    producers = dict(expected or {})
    renderer = None
    work.mkdir(parents=True, exist_ok=True)

    def record(engine: str, actual: dict[str, Any]) -> None:
        if engine in producers and producers[engine] != actual:
            raise ChromaError("gpu_changed", "序列帧来源运行环境已改变，请重新提交。")
        if engine not in producers:
            producers[engine] = actual
            # Record each newly encountered engine before any dependent reusable EXR.
            atomic_json(work / "gpu-verified.json", producers)
            atomic_json(work / "gpu.json", producers)

    def clip_frames(
        clip: VideoClip, source_indices: list[int]
    ) -> Generator[np.ndarray, None, None]:
        nonlocal renderer
        key = f"{clip.work.kind}:{clip.work.id}"
        source = snapshot["works"][key]["spec"]
        if clip.work.kind == "scene":
            if renderer is None:
                renderer = Renderer()
            record("wgsl", renderer.info)
            scene = SceneSpec.model_validate(source)
            for frame in source_indices:
                yield renderer.render(scene, settings, frame)
            return
        spec = MotionSpec.model_validate(
            {
                **source,
                "width": settings.width,
                "height": settings.height,
                "fps": settings.fps.model_dump(),
                "frames": max(source.get("frames", 150), source_ends[key]),
            }
        )
        with tempfile.TemporaryDirectory(dir=work) as temporary:
            path = Path(temporary)
            if spec.engine == "remotion-sdr-v1":
                yield from _sdr_frames(spec, source_indices, path, snapshot["sdr_mapping"], record)
                return
            with closing(
                iter_float_frames(spec, path, source_indices, expected_gpu=producers.get(key))
            ) as frames:
                for _, raw in frames:
                    if key not in producers or spec.engine == "three-float-v1":
                        probe = json.loads((path / "gpu.json").read_text())
                        if spec.engine == "three-float-v1":
                            # A full probe also includes source space, layer graphs and sampling;
                            # those are work-specific. The device itself must match across works.
                            record(
                                spec.engine, {name: probe[name] for name in ("renderer", "vendor")}
                            )
                        record(key, probe)
                    yield decode_float_frame(
                        raw.read_bytes(), spec.width, spec.height, source=spec.source_color_space
                    )

    def track_frames(clips: list[VideoClip]) -> Generator[np.ndarray | None, None, None]:
        offset = 0
        for clip in sorted(clips, key=lambda c: c.start_frame):
            start = bisect_left(indices, clip.start_frame, lo=offset)
            end = bisect_left(indices, clip.start_frame + clip.duration_frames, lo=start)
            for _ in range(offset, start):
                yield None
            if end > start:
                source_indices = [
                    indices[i] - clip.start_frame + clip.source_start_frame for i in range(start, end)
                ]
                yield from clip_frames(clip, source_indices)
            offset = end
        for _ in range(offset, len(indices)):
            yield None

    atomic_json(work / "gpu.json", producers)
    with ExitStack() as stack:
        tracks = [
            stack.enter_context(closing(track_frames(t.clips)))
            for t in timeline.tracks
            if t.enabled
        ]
        for index in indices:
            composite = np.zeros((settings.height, settings.width, 4), dtype=np.float32)
            for producer in tracks:
                layer = next(producer)
                if layer is None:
                    continue
                _composite_over(composite, layer)
                del layer  # Release the source before advancing another track.
            # Already associated in AP1. The shared transport decoder flips rows
            # and unassociates exactly once before writing straight-alpha masters.
            # The compositor and consumer share one process. A contiguous view
            # keeps this frame alive without a full-size file round trip.
            yield index, memoryview(composite.astype("<f4", copy=False)).cast("B")
            del composite  # Release our reference before allocating the next raster.
        for producer in tracks:
            next(producer, None)  # ACK the final browser frame and check producer exit.


def _composite_over(composite: np.ndarray, layer: np.ndarray) -> None:
    # The destination is bottom-up associated AP1. Each task owns disjoint rows
    # and completes before the next track so the compositing order is unchanged.
    source = layer[::-1]
    rows = max(1, 262_144 // composite.shape[1])

    def blend(top: int) -> None:
        target = composite[top : top + rows]
        foreground = source[top : top + rows]
        alpha = foreground[..., 3]
        remaining = 1 - alpha
        # Multiply only straight RGB by coverage, one plane at a time. Source
        # alpha is already coverage and must not be multiplied by itself.
        for channel in range(3):
            target[..., channel] *= remaining
            target[..., channel] += foreground[..., channel] * alpha
        target[..., 3] *= remaining
        target[..., 3] += alpha

    process_strips(composite.shape[0], rows, blend)
