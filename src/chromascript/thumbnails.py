"""Revision-pinned sRGB display tiles. Only disposable PNGs enter the workspace cache."""

from __future__ import annotations

import base64
import hashlib
import subprocess
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from time import monotonic, sleep
from typing import TYPE_CHECKING, Annotated, Any

from PIL import Image
from pydantic import Field

from .color import color_config_digest
from .errors import ChromaError
from .models import MotionRate, MotionRenderSettings
from .motion import MotionSpec, browser_executable, motion_identity
from .motion_color import decode_float_frame
from .motion_render import render_float_frames
from .operations import Input
from .preview import preview_png
from .sequence import WorkKind
from .store import canonical
from .tools import motion_command, motion_runtime_root, require_tool

if TYPE_CHECKING:
    from .service import Service

ThumbnailFrames = Annotated[
    list[Annotated[int, Field(strict=True, ge=0, le=2_147_483_646)]],
    Field(min_length=1, max_length=32),
]
ThumbnailHeight = Annotated[int, Field(strict=True, ge=32, le=180)]
RevisionId = Annotated[str, Field(min_length=1)]


CanvasDimension = Annotated[int, Field(strict=True, ge=1, le=2_147_483_647)]


class ThumbnailCanvas(Input):
    """WGSL has no authored canvas or clock. Timeline callers supply the sequence's."""

    width: CanvasDimension = 1920
    height: CanvasDimension = 1080
    fps: MotionRate = Field(default_factory=MotionRate)


@lru_cache(maxsize=1)
def _runtime() -> str:
    # Numerical runtime, installed packages, browser build and OCIO belong to
    # this daemon. Include the PNG encoder path so changes invalidate old tiles.
    digest = hashlib.sha256(canonical(motion_identity()).encode())
    for name in ("preview.py", "thumbnails.py"):
        digest.update(Path(__file__).with_name(name).read_bytes())
    return digest.hexdigest()


@contextmanager
def _browser_slot(cache: Path) -> Iterator[None]:
    # CLI and MCP can run outside the HTTP process. The kernel releases the
    # workspace lease if a caller exits during a browser-backed batch.
    import fcntl

    with (cache / "browser.lock").open("a+b") as lock:
        deadline = monotonic() + 60
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if monotonic() >= deadline:
                    raise ChromaError(
                        "thumbnail_timeout", "等待缩略图渲染器超时，请稍后重试。"
                    ) from None
                sleep(0.1)
        yield


def _motion_tiles(
    spec: MotionSpec, directory: Path, frames: list[int], height: int
) -> dict[int, bytes]:
    # Preserve the authored aspect and logical dimensions, cap panoramic requests
    # at 512px wide. Report actual PNG dimensions even for a tiny source.
    dimension = min(512, max(1, round(height * max(spec.width, spec.height) / spec.height)))
    scale = min(1.0, dimension / max(spec.width, spec.height))
    width, rows = (max(1, int(side * scale + 0.5)) for side in (spec.width, spec.height))
    if spec.engine == "remotion-sdr-v1":
        runtime = motion_runtime_root()
        images = directory / "screenshots"
        try:
            result = subprocess.run(
                motion_command(runtime, "sdr-runtime.mjs", "frames"),
                cwd=runtime,
                capture_output=True,
                input=canonical(
                    {
                        "spec": spec.model_dump(),
                        "directory": str(directory),
                        "frames": str(images),
                        "frame_indices": frames,
                        "browser": browser_executable(),
                        "scale": scale,
                    }
                ),
                text=True,
                timeout=60,
            )
        except subprocess.TimeoutExpired as exc:
            raise ChromaError("thumbnail_timeout", "SDR 缩略图渲染超时，请稍后重试。") from exc
        if result.returncode:
            raise ChromaError("thumbnail_render", "SDR 缩略图渲染失败：" + result.stderr[-1000:])
        # Screenshot pixels already have the SDR display encoding.
        tiles = {
            int(p.stem.removeprefix("frame-")): p.read_bytes() for p in images.glob("frame-*.png")
        }
        if set(tiles) != set(frames):
            raise ChromaError("thumbnail_frame", "缩略图截图帧不完整。")
        return tiles

    tiles = {}

    def accept(frame: int, raw: Path) -> None:
        pixels = decode_float_frame(raw.read_bytes(), width, rows, source=spec.source_color_space)
        # The preview transform handles straight RGB; alpha bypasses OCIO.
        tiles[frame] = preview_png(pixels)

    render_float_frames(spec, directory, frames, accept, max_dimension=dimension)
    return tiles


def work_thumbnails(
    service: Service,
    kind: WorkKind,
    work_id: str,
    revision_id: str,
    frames: list[int],
    height: int,
    canvas: ThumbnailCanvas | None,
) -> dict[str, Any]:
    browser = False
    motion = None
    scene = None
    identity: dict[str, Any] = {"runtime": _runtime(), "ocio": color_config_digest()}
    if kind == "scene":
        _, scene, _ = service.scene(work_id, revision_id)
        canvas = canvas or ThumbnailCanvas()
        identity.update(canvas=canvas.model_dump(), gpu=service.renderer.info)
    else:
        if canvas is not None:
            raise ChromaError("thumbnail_canvas", "动画缩略图使用作品自身的画幅和帧率。")
        _, motion, _ = service._motion_scene(work_id, revision_id)
        if max(frames) >= motion.frames:
            raise ChromaError("frame_bounds", "缩略图帧索引超出作品范围。")
        browser = motion.engine != "python-float-v1"
        if browser:
            from . import motion_render

            driver = motion_render.RUNTIME if motion.engine == "three-float-v1" else None
            executable = str(driver) if driver else require_tool("chrome", "thumbnail_browser", "找不到本地动画渲染浏览器。")
            identity["browser"] = (executable, Path(executable).stat().st_mtime_ns)

    work = {"kind": kind, "id": work_id}
    key = hashlib.sha256(canonical([work, revision_id, height, identity]).encode()).hexdigest()
    cache = service.store.root / "cache" / "thumbnails"
    folder = cache / key
    folder.mkdir(parents=True, exist_ok=True)
    paths = {f: folder / f"{f}.png" for f in frames}
    if any(not p.is_file() for p in paths.values()):
        with _browser_slot(cache) if browser else nullcontext():
            missing = [f for f, p in paths.items() if not p.is_file()]
            if missing:
                with tempfile.TemporaryDirectory(dir=folder) as tmp:
                    staging = Path(tmp)
                    if motion:
                        tiles = _motion_tiles(motion, staging, missing, height)
                    else:
                        assert scene and canvas
                        scale = min(height / canvas.height, 512 / canvas.width)
                        settings = MotionRenderSettings(
                            width=max(1, round(canvas.width * scale)),
                            height=max(1, round(canvas.height * scale)),
                            samples=1,
                            fps=canvas.fps,
                        )
                        tiles = {}
                        for f in missing:
                            pixels = service.renderer.render(
                                scene, settings, f, resolution=(canvas.width, canvas.height)
                            )
                            tiles[f] = preview_png(pixels)
                    for f, data in tiles.items():
                        pending = staging / f"{f}.png"
                        pending.write_bytes(data)
                        pending.replace(paths[f])
    results = []
    for f in frames:
        data = paths[f].read_bytes()
        with Image.open(BytesIO(data)) as image:
            results.append(
                {
                    "frame": f,
                    "mime_type": "image/png",
                    "width": image.width,
                    "height": image.height,
                    "data": base64.b64encode(data).decode("ascii"),
                }
            )
    return {"work": work, "revision_id": revision_id, "frames": results}
