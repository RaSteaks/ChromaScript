"""Transient, bounded draft previews; no revisions, frame caches or jobs are written."""

from __future__ import annotations

import base64
import time
from io import BytesIO
from typing import Any, Literal

import numpy as np
from numpy.typing import NDArray
from PIL import Image, PngImagePlugin
from pydantic import Field

from .color import SDR_VIEW, transform
from .models import Model, MotionRate, MotionRenderSettings, Rational, RenderSettings, SceneSpec

PREVIEW_MAX_DIMENSION = 1280
PREVIEW_SHORT_DIMENSION = 720


class LivePreviewRequest(Model):
    spec: SceneSpec
    width: int = Field(default=3840, ge=16, le=8192)
    height: int = Field(default=2160, ge=16, le=8192)
    fps: Rational = Field(default_factory=Rational)
    frame: int = Field(default=0, ge=0, le=10_000_000)
    # Only the transient raster changes. Shader coordinates/time and all
    # persisted RenderSettings continue to use the original logical canvas.
    quality: Literal["standard", "reduced", "draft"] = "standard"

    def proxy_size(self, minimum: int) -> tuple[int, int]:
        # Fit a landscape/portrait 720p raster without upscaling small sources.
        # Bounding both edges also prevents square drafts exceeding the pixel budget.
        scale = min(
            1.0, PREVIEW_MAX_DIMENSION / max(self.width, self.height),
            PREVIEW_SHORT_DIMENSION / min(self.width, self.height),
        )
        # Keep both axes on the same scale until the shorter side reaches its
        # minimum. Never enlarge a proxy to satisfy an adaptive quality hint.
        factor = {"standard": 1.0, "reduced": 0.75, "draft": 0.5}[self.quality]
        scale = min(scale, max(scale * factor, minimum / min(self.width, self.height)))
        return max(minimum, round(self.width * scale)), max(minimum, round(self.height * scale))

    def settings(self) -> RenderSettings:
        width, height = self.proxy_size(16)
        return RenderSettings(
            width=width,
            height=height,
            fps=self.fps,
            frames=1,
            samples=1,
        )


class SequenceLivePreviewRequest(LivePreviewRequest):
    """Sequence source in-points and logical canvases use the motion renderer's range."""

    sequence_canvas: Literal[True]
    width: int = Field(ge=1, le=2_147_483_647, strict=True)
    height: int = Field(ge=1, le=2_147_483_647, strict=True)
    fps: MotionRate
    frame: int = Field(ge=0, le=2_147_483_646, strict=True)

    def settings(self) -> MotionRenderSettings:
        width, height = self.proxy_size(1)
        return MotionRenderSettings(width=width, height=height, fps=self.fps, samples=1, frames=1)


class PreviewPacer:
    """One worker's cooperative yield, only between fully consumed frames."""

    def __init__(self) -> None:
        self.last_frame = time.monotonic()
        self.waited = 0.0
        self.work = 0.0

    def between_frames(self, busy_until: float) -> None:
        now = time.monotonic()
        elapsed = now - self.last_frame
        self.work += elapsed
        self.last_frame = now
        if now >= busy_until:
            return
        # Spend at most 5% on explicit waits, leaving headroom for scheduling
        # overhead. Charge actual sleep and never catch up unused idle budget.
        delay = min(0.012, busy_until - now, elapsed * 0.05, self.work * 0.05 - self.waited)
        if delay >= 0.001:
            time.sleep(delay)
            self.last_frame = time.monotonic()
            self.waited += self.last_frame - now


def preview_png(image: NDArray[np.float32]) -> bytes:
    """Encode only a display copy; alpha bypasses OCIO and stays unassociated."""
    display = transform(image, "sRGB")
    # Quantize only the owned display buffer. Keep the original float frame
    # intact for sampling, without another pair of frame-sized temporaries.
    np.clip(display, 0, 1, out=display)
    np.multiply(display, 255, out=display)
    np.rint(display, out=display)
    pixels = display.astype(np.uint8)
    metadata = PngImagePlugin.PngInfo()
    metadata.add(b"sRGB", b"\x00")
    stream = BytesIO()
    # Fast in-memory PNG avoids EXR I/O, durable artifact records and video encoding.
    Image.fromarray(pixels).save(stream, format="PNG", pnginfo=metadata, compress_level=1)
    return stream.getvalue()


def preview_image(image: NDArray[np.float32]) -> dict[str, Any]:
    return {
        "data": base64.b64encode(preview_png(image)).decode("ascii"),
        "mime_type": "image/png",
        "width": image.shape[1],
        "height": image.shape[0],
        "display": "sRGB",
        "view": SDR_VIEW,
        "alpha_mode": "straight",
        "bit_depth": 8,
    }
