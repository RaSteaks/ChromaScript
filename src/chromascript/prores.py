"""Measured Apple ProRes capability (4444 and 422 HQ engine), independent of decoder labels."""

from __future__ import annotations

import hashlib
import json
import platform
import subprocess
import tempfile
import threading
import time
from functools import lru_cache
from pathlib import Path
from typing import Any

import numpy as np

from .errors import ChromaError
from .models import ColorPipeline, DeliveryPreset, MotionRate, MotionRenderSettings
from .tools import require_tool, tool_path
from .video_transport import VideoFrame

_lock = threading.Lock()
_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_hq_lock = threading.Lock()
_hq_cache: dict[str, tuple[float, dict[str, Any]]] = {}


def intermediate_preset() -> DeliveryPreset:
    return DeliveryPreset(
        id="motion-prores-4444-acescct", name="ProRes 4444 · ACEScct · 12-bit",
        family="调色中间片", container="mov", codec="prores_videotoolbox",
        profile="4", pixel_format="p416le", bit_depth=12, data_range="limited",
        color=ColorPipeline(output="ACEScct"), color_metadata_policy="declared-scene",
    )


def prores_identity() -> str:
    executable = tool_path("ffmpeg")
    stat = Path(executable).stat() if executable else None
    # OS media frameworks are part of the encoder, not just the FFmpeg binary.
    return hashlib.sha256(repr((
        executable, stat.st_size if stat else None, stat.st_mtime_ns if stat else None,
        platform.platform(),
    )).encode()).hexdigest()


def prores_capability(root: Path) -> dict[str, Any]:
    """Check low two bits in all three components; retain bounded diagnostic logs."""
    try:
        identity = prores_identity()
    except OSError as exc:
        return {"available": False, "reason": f"无法检查本机编码器：{exc}"}
    key = str(root.resolve()) + identity
    with _lock:
        cached = _cache.get(key)
        if cached and (cached[1]["available"] or time.monotonic() - cached[0] < 10):
            return cached[1]
        evidence: dict[str, Any] = {
            "available": False, "identity": identity, "reason": "",
            "backend": "prores_videotoolbox", "hardware_verified": False,
            "transport": "p416le", "tested_precision_bits": 12,
            "tested_dimensions": [64, 32], "tested_frame_rate": "24/1",
            "profile": "4444", "alpha": False, "matrix": "bt709", "range": "limited",
        }
        executable = tool_path("ffmpeg")
        if platform.system() != "Darwin" or not executable:
            evidence["reason"] = "12-bit 4444 需要 macOS Apple VideoToolbox 与 FFmpeg。"
            return evidence
        directory = root / "capabilities" / ("prores4444-" + identity[:16])
        logs = bytearray()
        try:
            directory.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=directory) as temporary:
                target = Path(temporary) / "probe.mov"
                width, height = 64, 32
                values = []
                payload = bytearray()
                for component in range(3):
                    for base in (512, 2048, 3500):
                        for offset in range(4):
                            codes = [2048, 2048, 2048]
                            codes[component] = base + offset
                            values.append(codes)
                            # P416 uses 16-bit words. Preserve all 12 meaningful bits.
                            payload.extend(np.full((height, width), codes[0] << 4, "<u2").tobytes())
                            uv = np.empty((height, width, 2), "<u2")
                            uv[..., 0], uv[..., 1] = codes[1] << 4, codes[2] << 4
                            payload.extend(uv.tobytes())
                args = [
                    executable, "-v", "warning", "-nostdin", "-y", "-f", "rawvideo",
                    "-pixel_format", "p416le", "-video_size", f"{width}x{height}",
                    "-framerate", "24", "-color_range", "tv", "-colorspace", "bt709",
                    "-color_primaries", "unknown", "-color_trc", "unknown",
                    "-i", "pipe:0", "-an",
                    "-c:v", "prores_videotoolbox", "-profile:v", "4",
                    "-pix_fmt", "p416le", "-allow_sw", "1",
                    "-color_range", "tv", "-colorspace", "bt709",
                    "-color_primaries", "unknown", "-color_trc", "unknown", str(target),
                ]
                result = subprocess.run(args, input=payload, capture_output=True, timeout=15)
                logs.extend(result.stderr)
                result.check_returncode()
                decoded = subprocess.run([
                    executable, "-v", "error", "-xerror", "-nostdin", "-i", str(target),
                    "-an", "-pix_fmt", "yuv444p12le", "-f", "rawvideo", "pipe:1",
                ], capture_output=True, timeout=15)
                logs.extend(decoded.stderr)
                decoded.check_returncode()
                pixels = np.frombuffer(decoded.stdout, "<u2").reshape(len(values), 3, height, width)
                expected = np.asarray(values, dtype=np.int32)[:, :, None, None]
                error = int(np.abs(pixels.astype(np.int32) - expected).max())
                evidence.update(available=error == 0, max_code_error=error,
                                method="36-flat-frames-adjacent-12bit-Y-Cb-Cr",
                                decoded_means=pixels.mean(axis=(2, 3)).tolist())
                if error:
                    evidence["reason"] = "原生编码未保留测试中的相邻 12-bit 码值。"
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            evidence["reason"] = "Apple 12-bit 编码会话验证失败；请检查本机媒体服务后刷新。"
            logs.extend(str(exc).encode())
        try:
            (directory / "probe.log").write_bytes(logs)
            (directory / "probe.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2))
        except OSError as exc:
            # Optional capability diagnostics must not disable existing formats.
            evidence.update(available=False, reason=f"无法保存 12-bit 验证记录：{exc}")
        _cache[key] = time.monotonic(), evidence
        return evidence


def hq_hardware_preset(preset: DeliveryPreset) -> DeliveryPreset:
    """The same ProRes 422 HQ delivery, encoded by the device's Apple ProRes engine.

    Only the encoder changes. Profile, opaque 10-bit 4:2:2 storage, colour tags and
    the MOV container stay identical, so decoded verification compares like with like.
    """
    if preset.codec != "prores_ks" or preset.profile != "3":
        raise ChromaError("motion_output", "仅 ProRes 422 HQ 提供硬件编码选择。")
    return preset.model_copy(update={"codec": "prores_videotoolbox"})


def _hq_flat_frames(width: int, height: int) -> tuple[list[list[int]], bytes]:
    values: list[list[int]] = []
    payload = bytearray()
    for component in range(3):
        # Low, mid, nominal-high and legal super-white codes (limited range stores 4-1019).
        for base in (100, 512, 900, 1000):
            for offset in range(4):
                codes = [512, 512, 512]
                codes[component] = base + offset
                values.append(codes)
                # P210 holds MSB-aligned 10-bit words; the low six bits stay zero.
                payload.extend(np.full((height, width), codes[0] << 6, "<u2").tobytes())
                uv = np.empty((height, width // 2, 2), "<u2")
                uv[..., 0], uv[..., 1] = codes[1] << 6, codes[2] << 6
                payload.extend(uv.tobytes())
    return values, bytes(payload)


def _hq_production_probe(output: str, peak: float, directory: Path) -> dict[str, Any]:
    """Encode one delivered transfer through the production command and verify the file."""
    from .encoding import check_probe, encode
    from .motion import motion_video_preset

    video = {"sRGB": "prores-hq-srgb", "PQ": "prores-hq-pq", "HLG": "prores-hq-hlg"}[output]
    preset = hq_hardware_preset(motion_video_preset(video))
    width, height = 64, 32
    settings = MotionRenderSettings(width=width, height=height, frames=2,
                                    fps=MotionRate(numerator=30000, denominator=1001))
    ramp = np.zeros((height, width, 4), np.float32)
    # HLG reaches above nominal white so a clipping engine cannot pass silently.
    ramp[..., :3] = np.linspace(0, peak, width, dtype=np.float32)[None, :, None]
    ramp[..., 3] = 1
    path = directory / f"{video}.mov"
    info = encode(preset, settings, path, [ramp, ramp], lambda _: None)
    checked = check_probe(info, preset, settings)
    result: dict[str, Any] = {
        "output": output, "passed": checked["passed"], "issues": checked["issues"],
        "profile": checked["video"].get("profile"), "pix_fmt": checked["video"].get("pix_fmt"),
        "color_transfer": checked["video"].get("color_transfer"), "colr": info.get("container_color"),
    }
    if output == "HLG" and checked["passed"]:
        decoded = subprocess.run([
            require_tool("ffmpeg"), "-v", "error", "-nostdin", "-i", str(path), "-frames:v", "1",
            "-pix_fmt", "yuv422p10le", "-f", "rawvideo", "pipe:1",
        ], capture_output=True, check=True, timeout=30).stdout
        result["max_luma_code"] = int(np.frombuffer(decoded, "<u2")[:width * height].max())
        if result["max_luma_code"] <= 940:
            result.update(passed=False, issues=["硬件编码裁切了 HLG 超白。"])
    return result


def prores_hq_capability(root: Path) -> dict[str, Any]:
    """Device check for the ProRes 422 HQ hardware choice, run when export options load.

    A successful hardware-only session proves an engine exists; decoded adjacent codes,
    super-white, colour tags and the exact rational rate prove it keeps the delivery
    contract. Success is cached per FFmpeg/OS identity; failures are retried after 10 s.
    """
    try:
        identity = prores_identity()
    except OSError as exc:
        return {"available": False, "reason": f"无法检查本机编码器：{exc}"}
    key = str(root.resolve()) + identity
    with _hq_lock:
        cached = _hq_cache.get(key)
        if cached and (cached[1]["available"] or time.monotonic() - cached[0] < 10):
            return cached[1]
        evidence: dict[str, Any] = {
            "available": False, "identity": identity, "reason": "",
            "backend": "prores_videotoolbox", "hardware_required": True, "hardware_verified": False,
            "profile": "HQ", "transport": "p210le", "tested_precision_bits": 10,
            "tested_dimensions": [64, 32], "tested_outputs": [], "raster_probe_on_submit": True,
        }
        from .encoding import available_encoders

        executable = tool_path("ffmpeg")
        if platform.system() != "Darwin" or not executable:
            evidence["reason"] = "ProRes 硬件编码需要 macOS 的 Apple VideoToolbox 与 FFmpeg。"
            return evidence
        directory = root / "capabilities" / ("prores-hq-" + identity[:16])
        logs = bytearray()
        try:
            # Inside the guard: a failing encoder query disables only the hardware
            # choice, never the whole delivery discovery.
            if "prores_videotoolbox" not in available_encoders():
                evidence["reason"] = "本机 FFmpeg 缺少 Apple VideoToolbox ProRes 编码器。"
                return evidence
            directory.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=directory) as temporary:
                width, height = 64, 32
                target = Path(temporary) / "precision.mov"
                values, payload = _hq_flat_frames(width, height)
                # Untagged input makes VideoToolbox silently convert matrix/range
                # (measured: chroma leaks into luma, super-white 1000 decodes as 943).
                # The input frames therefore carry the same tags as the output.
                tagged = ["-color_range", "tv", "-colorspace", "bt709",
                          "-color_primaries", "bt709", "-color_trc", "bt709"]
                args = [
                    executable, "-v", "warning", "-nostdin", "-y", "-f", "rawvideo",
                    "-pixel_format", "p210le", "-video_size", f"{width}x{height}",
                    "-framerate", "24", *tagged, "-i", "pipe:0", "-an",
                    "-c:v", "prores_videotoolbox", "-profile:v", "3",
                    # allow_sw=0 requires a hardware session; never a silent software encoder.
                    "-allow_sw", "0", "-pix_fmt", "p210le", *tagged, str(target),
                ]
                result = subprocess.run(args, input=payload, capture_output=True, timeout=30)
                logs.extend(result.stderr)
                result.check_returncode()
                decoded = subprocess.run([
                    executable, "-v", "error", "-xerror", "-nostdin", "-i", str(target),
                    "-an", "-pix_fmt", "yuv422p10le", "-f", "rawvideo", "pipe:1",
                ], capture_output=True, timeout=30)
                logs.extend(decoded.stderr)
                decoded.check_returncode()
                frames = np.frombuffer(decoded.stdout, "<u2").reshape(len(values), -1).astype(np.int32)
                luma, chroma = width * height, width * height // 2
                planes = (frames[:, :luma], frames[:, luma:luma + chroma], frames[:, luma + chroma:])
                expected = np.asarray(values, dtype=np.int32)
                # Every decoded sample, not a mean: each flat field must survive exactly.
                error = max(int(np.abs(plane - expected[:, index, None]).max())
                            for index, plane in enumerate(planes))
                evidence.update(max_code_error=error,
                                method="48-flat-frames-adjacent-10bit-Y-Cb-Cr-with-super-white")
                if error:
                    evidence["reason"] = "硬件 ProRes 未保留测试中的相邻 10-bit 码值。"
                else:
                    for output, peak in (("sRGB", 1.0), ("PQ", 1.0), ("HLG", 1.08)):
                        checked = _hq_production_probe(output, peak, Path(temporary))
                        evidence["tested_outputs"].append(checked)
                        if not checked["passed"]:
                            evidence["reason"] = f"{output} 硬件 ProRes 验证失败：{'; '.join(checked['issues'])}"
                            break
                    else:
                        evidence.update(available=True, hardware_verified=True)
        except (OSError, ValueError, ChromaError, subprocess.SubprocessError) as exc:
            # Includes machines without a ProRes engine: the hardware-only session fails.
            evidence["reason"] = "本机没有可用的 Apple ProRes 硬件编码引擎，或编码会话验证失败。"
            logs.extend(str(exc).encode())
        try:
            (directory / "probe.log").write_bytes(logs)
            (directory / "probe.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2))
        except OSError as exc:
            evidence.update(available=False, reason=f"无法保存 ProRes 硬件验证记录：{exc}")
        _hq_cache[key] = time.monotonic(), evidence
        return evidence


def prores_hq_raster_probe(preset: DeliveryPreset, settings: MotionRenderSettings) -> dict[str, Any]:
    """Submission check at the frozen raster and rational rate; engine limits vary by size."""
    try:
        return _hq_raster(prores_identity(), preset.model_dump_json(), settings.width,
                          settings.height, settings.fps.numerator, settings.fps.denominator)
    except (ChromaError, OSError, ValueError, subprocess.SubprocessError) as exc:
        # Engines reject some rasters when opening the session (measured: 16384x8640
        # fails while 8192x4320 passes). Keep the native log as detail, not as the reason.
        return {"available": False,
                "reason": f"本机 ProRes 硬件引擎未接受 {settings.width}×{settings.height} @ "
                          f"{settings.fps.numerator}/{settings.fps.denominator}；可改用软件编码。",
                "native_log": str(exc)[-2000:]}


# Exceptions leave the LRU unchanged; only verified successful rasters are reused.
@lru_cache(maxsize=64)
def _hq_raster(identity: str, preset_json: str, width: int, height: int,
               numerator: int, denominator: int) -> dict[str, Any]:
    from .encoding import check_probe, encode

    preset = DeliveryPreset.model_validate_json(preset_json)
    settings = MotionRenderSettings(width=width, height=height, frames=2,
                                    fps=MotionRate(numerator=numerator, denominator=denominator))
    # Legal 10-bit luma ramp with neutral chroma, MSB-aligned in P210 words.
    luma = np.tile(np.linspace(64, 940, width).astype("<u2") << 6, height)
    chroma = np.full(width * height, 512 << 6, "<u2")  # Interleaved Cb/Cr at half width.
    frame = VideoFrame(luma.tobytes() + chroma.tobytes(), "p210le")
    with tempfile.TemporaryDirectory(prefix="chromascript-prores-hq-raster-") as temporary:
        path = Path(temporary) / "raster.mov"
        info = encode(preset, settings, path, [frame, frame], lambda _: None, video_input="p210le")
        checked = check_probe(info, preset, settings)
    if not checked["passed"]:
        raise ChromaError("video_hardware", "; ".join(checked["issues"]))
    # Verified properties only, never timings or file hashes.
    return {"available": True, "identity": identity, "width": width, "height": height,
            "fps": f"{numerator}/{denominator}", "profile": checked["video"].get("profile"),
            "pix_fmt": checked["video"].get("pix_fmt"), "color": info.get("container_color")}
