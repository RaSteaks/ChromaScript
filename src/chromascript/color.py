"""ACES output rendering is applied exactly once; alpha is never color transformed."""

from __future__ import annotations

import hashlib
import math
import os
from collections import deque
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, wait
from functools import lru_cache
from multiprocessing import parent_process
from threading import Event
from typing import Any

import numpy as np
import PyOpenColorIO as ocio
from numpy.typing import NDArray

from .errors import ChromaError
from .models import OUTPUT_ENCODINGS

CONFIG_ID = "cg-config-v4.0.0_aces-v2.0_ocio-v2.5"
HDR_VIEW = "ACES 2.0 - HDR 1000 nits (Rec.2020)"
SDR_VIEW = "ACES 2.0 - SDR 100 nits (Rec.709)"
DISPLAYS = {
    "sRGB": "sRGB - Display",
    "Rec.709": "Rec.1886 Rec.709 - Display",
    "PQ": "Rec.2100-PQ - Display",
    "Display-P3": "Display P3 - Display",
    "P3-PQ": "ST2084-P3-D65 - Display",
    "Rec.709-Gamma2.2": "Gamma 2.2 Rec.709 - Display",
    "P3-Gamma2.6": "P3-D65 - Display",
}
HLG_DISPLAY = "Rec.2100-HLG - Display"
NUMERIC_GAMMAS = {"gamma2.2": 2.2, "gamma2.4": 2.4, "gamma2.6": 2.6}
GAMMA_DISPLAYS = {
    "P3-Gamma2.2": ("Display-P3", "Gamma 2.2 P3-D65 - Display", "P3-D65 - Display", 2.6, 2.2),
    "P3-Gamma2.4": ("Display-P3", "Gamma 2.4 P3-D65 - Display", "P3-D65 - Display", 2.6, 2.4),
    "Rec.709-Gamma2.6": (
        "Rec.709",
        "Gamma 2.6 Rec.709 - Display",
        "Rec.1886 Rec.709 - Display",
        2.4,
        2.6,
    ),
}

# One terminology owner serves the UI, model tools and native verification reports.
# Peak luminance belongs to the output view, never to the transfer function's name.
SPACE_LABELS = {
    "P3-D65": "P3-D65",
    "Rec.709": "Rec.709（BT.709）",
    "Rec.2020": "BT.2020（Rec.2020）",
    "ACEScct": "ACEScct（AP1，对数）",
    "ACEScg": "ACEScg（AP1，线性）",
    "ACES2065-1": "ACES2065-1（AP0，线性）",
}
GAMMA_LABELS = {
    "linear": "线性（Linear）",
    "acescct": "ACEScct（对数）",
    "gamma2.2": "Gamma 2.2",
    "gamma2.4": "Gamma 2.4",
    "gamma2.6": "Gamma 2.6",
    "srgb": "sRGB（IEC 61966-2-1）",
    "st2084": "PQ（SMPTE ST 2084）",
    "hlg": "HLG（ARIB STD-B67）",
}


@lru_cache(maxsize=1)
def config() -> Any:
    c = ocio.Config.CreateFromBuiltinConfig(CONFIG_ID)
    # The CG config has PQ views but omits an HLG display. OCIO's official display
    # transform supplies the 1000-nit HLG OOTF/OETF without hand-written gamma math.
    hlg = ocio.ColorSpace(ocio.REFERENCE_SPACE_DISPLAY, name=HLG_DISPLAY)
    hlg.setTransform(
        ocio.BuiltinTransform(style="DISPLAY - CIE-XYZ-D65_to_REC.2100-HLG-1000nit"),
        ocio.COLORSPACE_DIR_FROM_REFERENCE,
    )
    c.addColorSpace(hlg)
    for _, name, base, base_gamma, gamma in GAMMA_DISPLAYS.values():
        # Reuse OCIO's official D65 primaries/matrix, then change only the display
        # exponent. Mirrored negatives avoid clipping; alpha never enters processor().
        group = ocio.GroupTransform()
        group.appendTransform(
            c.getColorSpace(base).getTransform(ocio.COLORSPACE_DIR_FROM_REFERENCE)
        )
        exponent = ocio.ExponentTransform(value=[base_gamma / gamma] * 3 + [1.0])
        exponent.setNegativeStyle(ocio.NEGATIVE_MIRROR)
        group.appendTransform(exponent)
        display = ocio.ColorSpace(ocio.REFERENCE_SPACE_DISPLAY, name=name)
        display.setTransform(group, ocio.COLORSPACE_DIR_FROM_REFERENCE)
        c.addColorSpace(display)
    c.validate()
    return c


@lru_cache(maxsize=1)
def color_config_digest() -> str:
    # Like the CPU processors, this uses the process's fixed, validated config.
    # Keep mutable discovery payloads separate from the cached digest.
    return hashlib.sha256(config().serialize().encode()).hexdigest()


def color_info() -> dict[str, Any]:
    c = config()
    return {
        "id": CONFIG_ID,
        "aces_version": "2.0",
        "ocio_version": ocio.__version__,
        "sha256": color_config_digest(),
        "working_space": "ACEScg",
        # Expose the fixed shader/display contract through existing CLI and MCP discovery.
        "code_space": "ACEScg",
        "working_transfer": "linear",
        "preview": {"display": "sRGB", "view": SDR_VIEW},
        "spaces": list(c.getColorSpaceNames()),
        "displays": {d: list(c.getViews(d)) for d in c.getDisplays()},
        "outputs": list(OUTPUT_ENCODINGS),
        "output_encodings": {output: output_metadata(output) for output in OUTPUT_ENCODINGS},
        "hdr_view": HDR_VIEW,
        "limiting_gamut": "Rec.2020",
        "peak_nits": 1000,
        "hlg_extension": "DISPLAY - CIE-XYZ-D65_to_REC.2100-HLG-1000nit",
    }


@lru_cache(maxsize=32)
def color_processor(source: str, output: str) -> Any:
    c = config()
    src = "sRGB Encoded Rec.709 (sRGB)" if source == "sRGB" else source
    if output in {"ACEScg", "ACES2065-1", "ACEScct"}:
        return c.getProcessor(src, output)
    if output == "HLG":
        group = ocio.GroupTransform()
        group.appendTransform(
            ocio.DisplayViewTransform(src=src, display=DISPLAYS["PQ"], view=HDR_VIEW)
        )
        group.appendTransform(ocio.ColorSpaceTransform(src=DISPLAYS["PQ"], dst=HLG_DISPLAY))
        return c.getProcessor(group)
    if output in GAMMA_DISPLAYS:
        base, display, _, _, _ = GAMMA_DISPLAYS[output]
        group = ocio.GroupTransform()
        view = "ACES 2.0 - SDR 100 nits (P3 D65)" if base == "Display-P3" else SDR_VIEW
        group.appendTransform(ocio.DisplayViewTransform(src=src, display=DISPLAYS[base], view=view))
        # One ACES rendering transform, followed by display encoding only: changing
        # gamma must not apply tone mapping a second time or alter the P3 primaries.
        group.appendTransform(ocio.ColorSpaceTransform(src=DISPLAYS[base], dst=display))
        return c.getProcessor(group)
    # Utility/working spaces are pure color-space conversions, distinct from the
    # named display aliases which deliberately apply an ACES output transform.
    target = c.getColorSpace(output)
    if (
        output not in DISPLAYS
        and target
        and target.getReferenceSpaceType() == ocio.REFERENCE_SPACE_SCENE
    ):
        return c.getProcessor(src, output)
    if output not in DISPLAYS:
        raise ChromaError("unknown_color_output", f"Unknown output: {output}")
    # P3 uses the official P3 limiting gamut as well as P3 display encoding;
    # tagging a Rec.709 picture as P3 would not create wider-gamut pixels.
    view = (
        "ACES 2.0 - HDR 1000 nits (P3 D65)"
        if output == "P3-PQ"
        else "ACES 2.0 - SDR 100 nits (P3 D65)"
        if OUTPUT_ENCODINGS[output][0] == "P3-D65"
        else HDR_VIEW
        if output == "PQ"
        else SDR_VIEW
    )
    return c.getProcessor(
        ocio.DisplayViewTransform(src=src, display=DISPLAYS[output], view=view)
    )


@lru_cache(maxsize=32)
def processor(source: str, output: str) -> Any:
    return color_processor(source, output).getDefaultCPUProcessor()


@lru_cache(maxsize=1)
def _color_pool() -> tuple[int, ThreadPoolExecutor | None]:
    # Share one budget across concurrent previews. Spawned motion producers can
    # run four at once, so reserve only a quarter of that budget in each child.
    workers = min(12, (os.cpu_count() or 1) - 1)
    if parent_process() is not None:
        workers //= 4
    if workers < 2:
        return 1, None
    return workers, ThreadPoolExecutor(max_workers=workers, thread_name_prefix="color")


def process_strips(height: int, rows: int, process: Callable[[int], None]) -> None:
    """Run independent row groups synchronously, with at most one shared pool per process."""
    if height <= rows:
        process(0)
        return
    _, pool = _color_pool()
    starts = range(0, height, rows)
    if pool is None:
        for top in starts:
            process(top)
        return
    # submit() can enqueue work and then fail to start a thread without
    # returning its Future. Only publish the frame callback to a complete batch.
    ready = Event()
    accepted: Callable[[int], None] | None = None

    def run(top: int) -> None:
        ready.wait()
        if accepted is not None:
            accepted(top)

    try:
        pending = deque(pool.submit(run, top) for top in starts)
        accepted = process
    finally:
        ready.set()

    # Drain every reader before the caller can reuse the frame. Remove each
    # Future before re-raising in image order so its traceback cannot retain
    # the Future itself and the entire frame until cyclic collection.
    wait(pending)
    while pending:
        pending.popleft().result()


def transform(
    image: NDArray[np.float32], output: str, source: str = "ACEScg"
) -> NDArray[np.float32]:
    """Input/output are straight RGB(A); callers unassociate premultiplied files first."""
    result = np.array(image, dtype=np.float32, order="C", copy=True)
    apply_rgb(result, processor(source, output))
    return result


def apply_rgb(result: NDArray[np.float32], cpu: ocio.CPUProcessor) -> None:
    """Transform an owned, packed float32 buffer in place, leaving alpha untouched."""
    image = result[None, None, :] if result.ndim == 1 else result
    height, width, channels = image.shape
    identity = cpu.isNoOp()
    rows = height
    if width * height > 16_384:
        # OCIO releases the GIL for packed RGB. Balance disjoint rows across
        # cores and bound RGB scratch to 64K pixels per thread (at least one row).
        workers, _ = _color_pool()
        rows = max(1, min(65_536 // width, math.ceil(height / (3 * workers))))

    def apply_strip(top: int) -> None:
        strip = image[top : top + rows]
        if not np.isfinite(strip).all():
            raise ChromaError("non_finite_color", "Color transform received NaN or infinity")
        if identity:
            return
        # Even an identity alpha exponent can round alpha in native fast paths.
        rgb = np.ascontiguousarray(strip[..., :3])
        # Preserve scanline geometry. Treating each strip as one very wide
        # row via applyRGB raised resident memory during sustained playback.
        cpu.apply(ocio.PackedImageDesc(rgb, width, len(strip), 3))
        if not np.isfinite(rgb).all():
            raise ChromaError("non_finite_color", "Output transform produced non-finite values")
        if channels != 3:
            strip[..., :3] = rgb

    process_strips(height, rows, apply_strip)


def input_rgb(value: list[float], space: str) -> list[float]:
    return transform(np.array(value, dtype=np.float32), "ACEScg", source=space).tolist()


def tags(output: str) -> dict[str, str]:
    space, gamma = OUTPUT_ENCODINGS[output]
    if output == "ACEScct":
        # H.273 has no AP1 or ACEScct identifiers. Unspecified flags plus explicit
        # encoding metadata are honest; neither BT.709 nor generic logarithm fits.
        return {
            "primaries": "unknown",
            "transfer": "unknown",
            "matrix": "bt709",
            "zscale_matrix": "709",
        }
    if space == "P3-D65":
        # SMPTE 432 identifies P3-D65. The signalled 709 YCbCr matrix is only a
        # reversible packing of encoded RGB; it does not change the RGB primaries.
        return {
            "primaries": "smpte432",
            "transfer": {
                "gamma2.2": "bt470m",
                "gamma2.4": "unknown",
                "gamma2.6": "unknown",
                "srgb": "iec61966-2-1",
                "st2084": "smpte2084",
            }[gamma],
            "matrix": "bt709",
            "zscale_matrix": "709",
        }
    if output in {"PQ", "HLG"}:
        return {
            "primaries": "bt2020",
            "transfer": "smpte2084" if output == "PQ" else "arib-std-b67",
            "matrix": "bt2020nc",
            "zscale_matrix": "2020_ncl",
        }
    return {
        "primaries": "bt709",
        "transfer": "bt470m"
        if gamma == "gamma2.2"
        else "unknown"
        if gamma == "gamma2.6"
        else "iec61966-2-1"
        if gamma == "srgb"
        else "bt709",
        "matrix": "bt709",
        "zscale_matrix": "709",
    }


def video_tag_issue(output: str, container: str | None = None) -> str | None:
    """Only exact standardized video color identifiers satisfy delivery policy."""
    space, gamma = OUTPUT_ENCODINGS[output]
    if space in {"ACEScg", "ACES2065-1", "ACEScct"} or gamma in {"gamma2.4", "gamma2.6"}:
        return "此色域/Gamma 没有精确的标准视频标签；请选择 sRGB、Gamma 2.2、PQ 或 HLG，场景素材请保存 EXR。"
    if container == "mxf" and gamma == "srgb":
        return "当前 MXF 写入器无法保留 sRGB 传递函数标签；请选择 Gamma 2.2、PQ/HLG 或其他封装。"
    return None


def output_metadata(output: str) -> dict[str, Any]:
    """Describe the encoded samples, independently of a container's limited tag vocabulary."""
    space, gamma = OUTPUT_ENCODINGS[output]
    scene_linear = gamma == "linear"
    scene_log = gamma == "acescct"
    scene_referred = scene_linear or scene_log
    hdr = gamma in {"st2084", "hlg"}
    # These are the actual fixed ACES views used by processor(), not an editable
    # mastering-metadata value or an intrinsic maximum of PQ/HLG encoding.
    target_peak = None if scene_referred else 1000 if hdr else 100
    signal_standard = (
        "ACEScct"
        if scene_log
        else "ACES"
        if scene_linear
        else "SMPTE ST 2084 / P3-D65"
        if hdr and space == "P3-D65"
        else "ITU-R BT.2100"
        if hdr
        else "Display P3 (P3-D65 / sRGB)"
        if space == "P3-D65" and gamma == "srgb"
        else f"P3-D65 / Gamma {NUMERIC_GAMMAS[gamma]}"
        if space == "P3-D65"
        else "IEC 61966-2-1"
        if gamma == "srgb"
        else f"Rec.709 / Gamma {NUMERIC_GAMMAS[gamma]}"
        if gamma in {"gamma2.2", "gamma2.6"}
        else "ITU-R BT.709 / BT.1886"
    )
    return {
        "color_space_label": SPACE_LABELS[space],
        "transfer_function_label": GAMMA_LABELS[gamma],
        "profile_label": f"{SPACE_LABELS[space]} / {GAMMA_LABELS[gamma]}",
        "white_point": "D60" if scene_referred else "D65",
        "dynamic_range": "scene-log"
        if scene_log
        else "scene-linear"
        if scene_linear
        else "HDR"
        if hdr
        else "SDR",
        "signal_standard": signal_standard,
        "target_display_peak_nits": target_peak,
        "target_display_peak_editable": False,
        "limiting_gamut": None if scene_referred else space,
        "output_view": None
        if scene_referred
        else ("ACES 2.0 - HDR 1000 nits (P3 D65)" if hdr else "ACES 2.0 - SDR 100 nits (P3 D65)")
        if space == "P3-D65"
        else HDR_VIEW
        if hdr
        else SDR_VIEW,
        "color_space": space,
        "gamma": gamma,
        "output_transform": output,
        "reference": "scene" if scene_referred else "display",
        "exact_video_tags_available": video_tag_issue(output) is None,
        "resolve_input_color_space": "ACES (AP1)" if scene_log else space,
        # Video tag vocabularies do not independently describe these power curves.
        # Even Rec.709/BT.709 convention requires checking the intended Gamma 2.4.
        "requires_manual_video_interpretation": scene_log or gamma in {"gamma2.4", "gamma2.6"},
        "resolve_input_gamma": {
            "linear": "Linear",
            "acescct": "ACEScct",
            "gamma2.2": "Gamma 2.2",
            "gamma2.4": "Gamma 2.4",
            "gamma2.6": "Gamma 2.6",
            "srgb": "sRGB",
            "st2084": "ST2084",
            "hlg": "HLG",
        }[gamma],
        # Native header checks cannot certify an import in a particular Resolve version.
        "resolve_import_verified": False,
    }


def associate_rgb(pixels: NDArray[np.float32]) -> None:
    """Associate an owned RGBA buffer in its current color space."""
    # Channel views avoid broadcasting a strided three-channel view against RGBA.
    alpha = pixels[..., 3]
    for channel in range(3):
        pixels[..., channel] *= alpha


def unassociate_rgb(pixels: NDArray[np.float32]) -> None:
    """Recover straight RGB without dividing by zero or retaining hidden colors."""
    alpha = pixels[..., 3]
    covered = alpha > 0
    hidden = ~covered
    for channel in range(3):
        plane = pixels[..., channel]
        np.divide(plane, alpha, out=plane, where=covered)
        np.copyto(plane, 0, where=hidden)


def quantize_into(
    pixels: NDArray[np.float32], target: NDArray[np.uint8] | NDArray[np.uint16]
) -> None:
    """Clip and round encoded samples to the integer buffer's full range."""
    # Source pixels may be shared with another consumer. Only the clipped
    # strips are writable, and ties round to even before the integer cast.
    scale = np.iinfo(target.dtype).max
    rows = max(1, 65_536 // pixels.shape[1])

    def quantize_strip(top: int) -> None:
        block = np.clip(pixels[top : top + rows], 0, 1)
        block *= scale
        np.rint(block, out=block)
        target[top : top + rows] = block

    process_strips(pixels.shape[0], rows, quantize_strip)


def render_output(image: NDArray[np.float32], output: str, keep_alpha: bool) -> NDArray[np.float32]:
    """Flatten on black in scene-linear light before display rendering, when alpha is omitted."""
    pixels = np.array(image, dtype=np.float32, order="C", copy=True)
    if not keep_alpha:
        associate_rgb(pixels)
        pixels[..., 3] = 1.0
    # This buffer already belongs to the output. A second full-frame copy would
    # keep another 127 MiB live for a single UHD RGBA float frame.
    apply_rgb(pixels, processor("ACEScg", output))
    return pixels
