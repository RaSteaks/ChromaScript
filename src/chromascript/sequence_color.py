"""Bring display-referred screenshot RGB into the sequence's linear ACEScg composite."""

from functools import lru_cache
from typing import Any

import numpy as np

from .appearance import inverse_preview
from .color import DISPLAYS, HLG_DISPLAY, apply_rgb, config, processor, transform
from .errors import ChromaError
from .motion_color import SOURCE_SPACE


@lru_cache(maxsize=2)
def graphics_white(output: str) -> dict[str, Any]:
    # Convert actual HLG display codes through OCIO's matched 1000-nit display
    # encoding before measuring absolute luminance with the ST 2084 EOTF.
    hlg_to_pq = config().getProcessor(HLG_DISPLAY, DISPLAYS["PQ"]).getDefaultCPUProcessor()

    def measure(scale: float) -> tuple[list[float], float]:
        encoded = transform(np.full(3, scale, dtype=np.float32), output).tolist()
        pq = hlg_to_pq.applyRGB(encoded) if output == "HLG" else encoded
        signal = np.maximum(pq, 0) ** (32 / 2523)
        nits = 10000 * (
            np.maximum(signal - 3424 / 4096, 0) / (2413 / 128 - 2392 / 128 * signal)
        ) ** (16384 / 2610)
        return encoded, float(nits @ [0.2627, 0.6780, 0.0593])

    low, high = 0.0, 1.0
    while measure(high)[1] < 203 and high < 1024:
        high *= 2
    for _ in range(32):
        mid = (low + high) / 2
        if measure(mid)[1] < 203:
            low = mid
        else:
            high = mid
    encoded, actual = measure(high)
    if abs(actual - 203) > 0.05:
        raise ChromaError("sequence_white", "当前 OCIO 输出变换无法重现 203 cd/m² 图形白。")
    return {
        "view": output,
        "scene_linear_scale": high,
        "encoded_white_rgb": encoded,
        "target_nits": 203,
        "measured_nits": actual,
    }


def sdr_mapping(video: str) -> dict[str, Any]:
    if video in {"none", "hlg", "pq", "prores-hq-hlg", "prores-hq-pq"}:
        # A display-independent EXR uses the PQ reference placement for SDR inserts.
        return graphics_white("HLG" if video.endswith("hlg") else "PQ")
    return {"view": "sRGB", "method": "inverse configured ACES SDR view"}


def screenshot_to_aces(pixels: np.ndarray, mapping: dict[str, Any]) -> np.ndarray:
    # Both paths own one float copy. The inverse view and the linear change of
    # primaries use the same bounded RGB strips as forward display rendering.
    rgba = np.array(pixels, dtype=np.float32, order="C", copy=True)
    if mapping["view"] == "sRGB":
        # An SDR graphic has already been display rendered. Inverting the same
        # output view preserves its appearance on a subsequent forward transform.
        apply_rgb(rgba, inverse_preview())
        return rgba
    rgb = pixels[..., :3]
    rgba[..., :3] = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    apply_rgb(rgba, processor(SOURCE_SPACE, "ACEScg"))
    rgba[..., :3] *= mapping["scene_linear_scale"]
    return rgba
