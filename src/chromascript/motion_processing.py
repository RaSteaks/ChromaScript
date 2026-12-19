"""Identical float decoding and verified master storage for serial/parallel exports."""

from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from time import monotonic
from typing import Any

import numpy as np

from .encoding import check_image_metadata
from .errors import ChromaError
from .images import channel_extrema, read_image, write_image
from .models import DeliveryPreset, MotionRenderSettings
from .motion import MotionOutput, MotionSpec
from .motion_color import decode_float_frame
from .presets import builtins


@dataclass
class PreparedFrame:
    index: int
    pixels: np.ndarray
    record: dict[str, Any] | None
    seconds: dict[str, float]


@lru_cache(maxsize=2)
def _master_preset(depth: int) -> DeliveryPreset:
    # The built-in EXR contract is immutable within a worker. Cache only that
    # reference; every individual file still gets native metadata/pixel checks.
    return builtins()[f"exr-{depth}-zip"]


def prepare_float_frame(
    index: int, raw: Path | memoryview, spec: MotionSpec | MotionRenderSettings, output: MotionOutput,
    config_hash: str, master: Path | None = None,
) -> PreparedFrame:
    start = monotonic()
    pixels = decode_float_frame(raw.read_bytes() if isinstance(raw, Path) else raw, spec.width, spec.height,
                                output.render_scale, spec.source_color_space if isinstance(spec, MotionSpec) else "ACEScg")
    seconds = {"float_decode": monotonic() - start}
    if master is None:
        return PreparedFrame(index, pixels, None, seconds)
    depth = output.master_bit_depth
    assert depth is not None
    start = monotonic()
    saved = write_image(master, pixels, depth=depth, config_hash=config_hash,
                        fps=((output.fps or spec.fps).numerator, (output.fps or spec.fps).denominator), frame_index=index,
                        disk_reserve_bytes=0)
    seconds["exr_write_and_hash"] = monotonic() - start
    start = monotonic()
    decoded, metadata = read_image(master)
    issues = check_image_metadata(metadata, _master_preset(depth))
    if issues or decoded.shape != pixels.shape:
        raise ChromaError("verification_failed", "EXR 实际存储或像素回读不符。", issues=issues)
    # Compare the entire decoded frame, but bound Half conversion, masks and
    # round-trip differences to a strip. Exact Float equality implies zero error.
    max_error = 0.0
    high = negative = 0
    for y in range(0, spec.height, 128):
        original = pixels[y:y + 128]
        stored = decoded[y:y + 128]
        expected = original if depth == 32 else original.astype(np.float16)
        if not np.array_equal(stored, expected):
            raise ChromaError("verification_failed", "EXR 实际存储或像素回读不符。", issues=issues)
        if depth == 16:
            max_error = max(max_error, float(np.max(np.abs(stored - original))))
        # Count stored components, including Half rounding, with one plane-sized
        # mask at a time. Alpha is excluded even on transparent pixels.
        for channel in range(3):
            plane = stored[..., channel]
            high += int(np.count_nonzero(plane > 1))
            negative += int(np.count_nonzero(plane < 0))
    record = {
        **saved, "metadata": metadata,
        **channel_extrema(decoded),
        "high_rgb_values": high,
        "negative_rgb_values": negative,
        "round_trip_max_error": max_error, "passed": True,
    }
    seconds["exr_verify"] = monotonic() - start
    # The video consumer receives actual stored pixels, including Half rounding.
    return PreparedFrame(index, decoded, record, seconds)
