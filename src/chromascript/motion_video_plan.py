"""Freeze processing, encoder and rate control once at submission, never mid-video."""

from __future__ import annotations

import math
from fractions import Fraction
from pathlib import Path
from typing import Any, Literal

from .encoding import available_encoders
from .errors import ChromaError
from .models import DeliveryPreset, Model, MotionRenderSettings
from .motion import MotionEngine, MotionOutput, motion_video_preset
from .prores import hq_hardware_preset, prores_hq_capability, prores_hq_raster_probe
from .video_hardware import hardware_probe
from .video_transport import VideoPixelFormat


class VideoExecution(Model):
    processing: Literal["reference", "gpu"]
    pixel_format: VideoPixelFormat | None = None
    preset: DeliveryPreset
    speed: Literal["slow", "medium", "fast"] = "slow"
    hardware: bool = False
    capability: dict[str, Any] | None = None
    fallback_reason: str | None = None


def video_bitrate(settings: MotionRenderSettings, quality: str) -> int:
    # A content-dependent target, not a file-size cap. Default quality retains
    # the existing nominal 0.2 bit/pixel/frame planning rate and 8 Mb/s floor.
    density = {"quality": Fraction(1, 5), "balanced": Fraction(7, 50), "speed": Fraction(1, 10)}[quality]
    rate = Fraction(settings.fps.numerator, settings.fps.denominator)
    return max(8000, math.ceil(settings.width * settings.height * rate * density / 1000))


def resolve_video_execution(engine: MotionEngine | Literal["sequence-v1"], output: MotionOutput,
                            settings: MotionRenderSettings,
                            root: Path | None = None) -> VideoExecution | None:
    if output.video == "none":
        return None
    preset = motion_video_preset(output.video)
    gpu = engine == "three-float-v1" and output.master_bit_depth is None and output.video_processing == "auto"
    pixel_format: VideoPixelFormat | None = None
    if gpu:
        pixel_format = ("p416le" if output.video == "prores-4444-acescct" else
                        "p210le" if output.video.startswith("prores-hq-") else
                        "nv12" if output.video == "srgb" else "p010le")
    plan = VideoExecution(processing="gpu" if gpu else "reference", pixel_format=pixel_format, preset=preset)
    if output.video.startswith("prores-hq-"):
        # ProRes 422 HQ is an explicit choice: auto/software keep prores_ks (the
        # historical behaviour), hardware requires the device's Apple ProRes engine.
        # There is no automatic fallback in either direction.
        if output.video_encoder != "hardware":
            return plan
        if root is None:
            raise ChromaError("video_hardware", "硬件 ProRes 检测需要工作区能力记录目录。")
        hardware = hq_hardware_preset(preset)
        device = prores_hq_capability(root)
        if not device["available"]:
            raise ChromaError("video_hardware", device["reason"] or "本机 ProRes 硬件引擎未通过验证。")
        # Device evidence comes from a small raster; the engine may still reject the
        # frozen size/rate, so verify that exact combination before queueing.
        raster = prores_hq_raster_probe(hardware, settings)
        if not raster["available"]:
            raise ChromaError("video_hardware", raster["reason"])
        plan.preset = hardware
        plan.hardware = True
        plan.capability = {"device": device, "raster": raster}
        return plan
    if preset.codec not in {"libx264", "libx265"}:
        if output.video_encoder == "hardware":
            raise ChromaError("motion_output", "此格式使用专用编码路径，请选择自动编码。")
        return plan
    speeds: dict[str, Literal["slow", "medium", "fast"]] = {"quality": "slow", "balanced": "medium", "speed": "fast"}
    plan.speed = speeds[output.video_quality]
    plan.preset = preset.model_copy(update={"crf": {"quality": 18, "balanced": 20, "speed": 23}[output.video_quality]})
    if output.video_encoder == "software":
        return plan
    codec = "h264_videotoolbox" if preset.codec == "libx264" else "hevc_videotoolbox"
    hardware = preset.model_copy(update={"codec": codec, "crf": None,
                                         "bitrate_kbps": video_bitrate(settings, output.video_quality)})
    evidence: dict[str, Any] = (hardware_probe(hardware, settings, plan.speed) if codec in available_encoders() else
                {"available": False, "reason": f"本机 FFmpeg 缺少 {codec}。"})
    if evidence["available"]:
        plan.preset = hardware
        plan.hardware = True
        plan.capability = evidence
    elif output.video_encoder == "hardware":
        raise ChromaError("video_hardware", evidence["reason"])
    else:
        plan.fallback_reason = evidence["reason"]
    return plan
