"""ProRes 422 HQ software/hardware choice: detected before submit, frozen, never a fallback."""

import json
import math
import platform
import subprocess
from fractions import Fraction
from pathlib import Path

import pytest
from typer.testing import CliRunner

from chromascript import motion, motion_render, motion_sdr_worker, motion_video_plan, motion_worker
from chromascript.cli import app
from chromascript.encoding import available_encoders, command
from chromascript.errors import ChromaError
from chromascript.exports import motion_bundle
from chromascript.models import MotionRate, MotionRenderSettings
from chromascript.motion import MotionOutput, MotionSpec, blank_motion, motion_video_preset
from chromascript.operations import execute
from chromascript.prores import hq_hardware_preset, intermediate_preset, prores_hq_capability
from chromascript.service import Service

RUNNERS = Path(__file__).resolve().parents[1] / "frontend/tests"
SETTINGS = MotionRenderSettings(width=64, height=32, frames=2, fps=MotionRate(numerator=30000, denominator=1001))
ENGINE_OK = {"available": True, "reason": "", "hardware_verified": True, "max_code_error": 0}


def test_hardware_command_requires_engine_and_packs_p210():
    software = command(motion_video_preset("prores-hq-hlg"), SETTINGS, Path("ks.mov"))
    hardware = command(hq_hardware_preset(motion_video_preset("prores-hq-hlg")), SETTINGS, Path("vt.mov"))
    # Identical conversion and colour tags; only the encoder and its packed input differ.
    assert hardware[hardware.index("-vf") + 1] == software[software.index("-vf") + 1] + ",format=p210le"
    assert hardware[hardware.index("-c:v") + 1] == "prores_videotoolbox"
    assert hardware[hardware.index("-allow_sw") + 1] == "0"
    assert hardware[hardware.index("-pix_fmt") + 1] == "p210le"
    assert hardware[hardware.index("-profile:v") + 1] == "3"
    assert "-allow_sw" not in software and software[software.index("-pix_fmt") + 1] == "yuv422p10le"
    # GPU P210 goes straight to the engine, without a planar round trip.
    gpu = command(hq_hardware_preset(motion_video_preset("prores-hq-srgb")), SETTINGS, Path("g.mov"),
                  video_input="p210le")
    assert gpu[gpu.index("-vf") + 1].startswith("format=p210le,setparams=")
    # The 4444 intermediate keeps its existing Apple encoder policy.
    intermediate = command(intermediate_preset(), SETTINGS, Path("i.mov"), video_input="p416le")
    assert intermediate[intermediate.index("-allow_sw") + 1] == "1"


def test_hardware_preset_is_only_for_hq():
    for preset in (intermediate_preset(), motion_video_preset("srgb")):
        with pytest.raises(ChromaError):
            hq_hardware_preset(preset)


def test_hq_plan_is_explicit_and_never_falls_back(tmp_path, monkeypatch):
    probes = []
    monkeypatch.setattr(motion_video_plan, "prores_hq_capability", lambda root: probes.append(root) or ENGINE_OK)
    monkeypatch.setattr(motion_video_plan, "prores_hq_raster_probe",
                        lambda preset, settings: {"available": True, "width": settings.width})
    for encoder in ("auto", "software"):
        output = MotionOutput(master_bit_depth=None, video="prores-hq-pq", video_encoder=encoder)
        plan = motion_video_plan.resolve_video_execution("three-float-v1", output, SETTINGS, tmp_path)
        assert plan.preset.codec == "prores_ks" and not plan.hardware and plan.fallback_reason is None
    assert not probes
    output = MotionOutput(master_bit_depth=None, video="prores-hq-pq", video_encoder="hardware")
    plan = motion_video_plan.resolve_video_execution("three-float-v1", output, SETTINGS, tmp_path)
    assert (plan.preset.codec, plan.preset.profile, plan.preset.pixel_format) == ("prores_videotoolbox", "3", "yuv422p10le")
    assert plan.hardware and plan.pixel_format == "p210le"
    assert plan.capability == {"device": ENGINE_OK, "raster": {"available": True, "width": 64}}
    sdr = MotionOutput(master_bit_depth=None, video="prores-hq-srgb", video_encoder="hardware")
    assert motion_video_plan.resolve_video_execution("remotion-sdr-v1", sdr, SETTINGS, tmp_path).pixel_format is None
    with pytest.raises(ChromaError, match="能力记录"):
        motion_video_plan.resolve_video_execution("three-float-v1", output, SETTINGS)
    monkeypatch.setattr(motion_video_plan, "prores_hq_raster_probe",
                        lambda preset, settings: {"available": False, "reason": "raster rejected"})
    with pytest.raises(ChromaError, match="raster rejected"):
        motion_video_plan.resolve_video_execution("three-float-v1", output, SETTINGS, tmp_path)
    monkeypatch.setattr(motion_video_plan, "prores_hq_capability",
                        lambda root: {"available": False, "reason": "no ProRes engine"})
    with pytest.raises(ChromaError, match="no ProRes engine") as failure:
        motion_video_plan.resolve_video_execution("three-float-v1", output, SETTINGS, tmp_path)
    assert failure.value.code == "video_hardware"


@pytest.mark.parametrize("engine_check", [ENGINE_OK, {"available": False, "reason": "未检测到 ProRes 引擎"}])
def test_discovery_reports_engine_detection_on_every_interface(tmp_path, monkeypatch, engine_check):
    service = Service(tmp_path / "workspace")
    monkeypatch.setattr(motion, "available_encoders", lambda: {"libx264", "libx265", "prores_ks", "prores_videotoolbox"})
    monkeypatch.setattr(motion, "prores_hq_capability", lambda root: engine_check)
    monkeypatch.setattr(motion, "prores_capability", lambda root: {"available": False, "reason": "4444 n/a"})
    monkeypatch.setattr("chromascript.cli.call", lambda root, op, arguments: execute(service, op, arguments))
    for engine, transfers in (("three-float-v1", 3), ("remotion-sdr-v1", 1)):
        reply = CliRunner().invoke(app, ["call", "get_motion_delivery_options", "--arguments", json.dumps({"engine": engine})])
        assert reply.exit_code == 0
        hq = [v for v in json.loads(reply.stdout)["videos"] if v["value"].startswith("prores-hq-")]
        assert len(hq) == transfers
        for choice in hq:
            software, hardware = choice["encoders"]
            assert software == {"value": "software", "label": "软件编码 · prores_ks", "available": True, "reason": ""}
            assert hardware["value"] == "hardware" and hardware["available"] is engine_check["available"]
            assert hardware["reason"] == engine_check["reason"] and hardware["verification"] == engine_check
            assert choice["available"]


def test_hardware_storage_uses_apple_nominal_rate(tmp_path):
    service = Service(tmp_path / "workspace")
    settings = MotionRenderSettings(width=1920, height=1080, frames=300, fps=MotionRate(numerator=30000, denominator=1001))
    software = service.estimate_motion_render(settings, output=MotionOutput(master_bit_depth=None, video="prores-hq-srgb"))
    hardware = service.estimate_motion_render(settings, output=MotionOutput(
        master_bit_depth=None, video="prores-hq-srgb", video_encoder="hardware"))
    assert software["video_budget_bytes"] == math.ceil(motion.prores_hq_frame_bits(1920, 1080) * 300 / 8)
    # Apple ProRes 422 HQ nominal 220 Mb/s at 1080p29.97: a planning rate, no margin.
    assert hardware["video_planning_bps"] == 220_000_000
    assert hardware["video_budget_bytes"] == math.ceil(Fraction(220_000_000 * 1001, 30000) * 300 / 8)
    assert hardware["basis"] == software["basis"] == "nominal-no-margin-v2"


def test_unavailable_engine_rejects_submission_before_queueing(tmp_path, monkeypatch):
    monkeypatch.setattr(motion, "motion_environment", lambda: {"render_available": True})
    monkeypatch.setattr(motion, "motion_identity", lambda: {"test_runtime": 1})
    monkeypatch.setattr(motion, "available_encoders", lambda: {"prores_ks", "prores_videotoolbox"})
    monkeypatch.setattr(motion_video_plan, "prores_hq_capability",
                        lambda root: {"available": False, "reason": "本机没有 ProRes 引擎"})
    service = Service(tmp_path / "workspace")
    project = service.create_project("ProRes engine")["project"]["id"]
    saved = service.create_motion_scene(project, spec=blank_motion().model_copy(update={"width": 64, "height": 64, "frames": 3}))
    with pytest.raises(ChromaError, match="本机没有 ProRes 引擎"):
        execute(service, "submit_motion_render", {
            "scene_id": saved["record"]["id"], "expected_revision_id": saved["revision_id"],
            "idempotency_key": "hardware-prores", "export_directory": str(tmp_path / "delivery"),
            "output": {"master_bit_depth": None, "video": "prores-hq-srgb", "video_encoder": "hardware"},
        })
    assert not service.store.list("job")


@pytest.fixture
def engine(tmp_path):
    if platform.system() != "Darwin" or "prores_videotoolbox" not in available_encoders():
        pytest.skip("Apple VideoToolbox ProRes is unavailable on this machine")
    evidence = prores_hq_capability(tmp_path / "capabilities-root")
    if not evidence["available"]:
        pytest.skip(f"No verified ProRes engine: {evidence['reason']}")
    return evidence


@pytest.mark.integration
def test_device_detection_records_decoded_evidence(tmp_path, engine):
    assert engine["max_code_error"] == 0 and engine["hardware_verified"] and engine["hardware_required"]
    assert [item["output"] for item in engine["tested_outputs"]] == ["sRGB", "PQ", "HLG"]
    assert all(item["passed"] and item["profile"] == "HQ" for item in engine["tested_outputs"])
    assert engine["tested_outputs"][2]["max_luma_code"] > 940
    record = json.loads(next((tmp_path / "capabilities-root/capabilities").glob("prores-hq-*/probe.json")).read_text())
    assert record["available"] and record["identity"] == engine["identity"]


FLOAT_SOURCE = '''import * as THREE from "three";
export default function createScene(){
 const scene=new THREE.Scene(),camera=new THREE.Camera();
 const material=new THREE.ShaderMaterial({depthTest:false,uniforms:{frame:{value:0}},
 vertexShader:`varying vec2 p;void main(){p=uv;gl_Position=vec4(position.xy,0.,1.);}`,
 fragmentShader:`varying vec2 p;uniform float frame;void main(){gl_FragColor=vec4(p.x*1.5,p.y+frame*.1,.2,1.);}`});
 scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2,2),material));
 return {scene,camera,update({frame}){material.uniforms.frame.value=frame;}};
}'''
SDR_SOURCE = '''import {useCurrentFrame} from 'remotion';
export default function Scene(){const frame=useCurrentFrame();
return <div style={{width:'100%',height:'100%',background:`rgb(${40+frame*60},120,200)`}}/>;}'''


@pytest.mark.integration
@pytest.mark.parametrize("engine_name,video,depth,processing", [
    ("three-float-v1", "prores-hq-pq", None, "auto"),       # GPU P210 straight to the engine
    ("three-float-v1", "prores-hq-hlg", 16, "auto"),        # EXR master + CPU reference video
    ("remotion-sdr-v1", "prores-hq-srgb", None, "reference"),
])
def test_real_hardware_prores_delivery(tmp_path, monkeypatch, engine, engine_name, video, depth, processing):
    # WebKit test transports replace only the browser screenshot/readback drivers.
    monkeypatch.setattr(motion_render, "RUNTIME", RUNNERS / "float-export-runner.mjs")
    monkeypatch.setattr(motion_sdr_worker, "RUNTIME", RUNNERS / "sdr-export-runner.mjs")
    service = Service(tmp_path / "workspace")
    project = service.create_project("hardware ProRes")["project"]["id"]
    floating = engine_name == "three-float-v1"
    spec = MotionSpec(engine=engine_name, code=FLOAT_SOURCE if floating else SDR_SOURCE,
                      source_color_space="Linear Rec.709 (sRGB)", width=64, height=36, frames=3,
                      fps={"numerator": 30000, "denominator": 1001})
    saved = service.create_motion_scene(project, spec=spec)
    output = MotionOutput(master_bit_depth=depth, video=video, render_scale=1, video_processing=processing,
                          video_encoder="hardware")
    job = service.submit_motion_render(saved["record"]["id"], saved["revision_id"], f"hw-{video}",
                                       export_directory=str(tmp_path / "delivery"), output=output)["job"]
    snapshot = service.store.get("snapshot", job["id"])
    execution = snapshot["video_execution"]
    assert execution["hardware"] and execution["preset"]["codec"] == "prores_videotoolbox"
    assert execution["capability"]["device"]["available"] and execution["capability"]["raster"]["width"] == 64
    (motion_worker.run_motion if floating else motion_sdr_worker.run_sdr_motion)(service.store.root, job["id"])
    result = service.get_job(job["id"])["job"]
    assert result["status"] == "completed", result["error"]
    report = service.validate_delivery_output(job["id"])
    verification = report["verification"]["video"] if floating else report["verification"]
    assert verification["passed"] and verification["native_color_tags_verified"]
    assert verification["codec_input_precision"] == verification["decoded_storage_precision"] == "10-bit"
    stream = next(s for s in report["probe"]["streams"] if s["codec_type"] == "video")
    assert (stream["codec_name"], stream["profile"], stream["pix_fmt"], stream["codec_tag_string"]) == (
        "prores", "HQ", "yuv422p10le", "apch")
    assert stream["r_frame_rate"] == "30000/1001" and int(stream["nb_read_frames"]) == 3
    bundle = motion_bundle(job, snapshot)
    movie = next(bundle.target.glob("*.mov"))
    # The file itself must decode cleanly end to end, not only probe as ProRes.
    subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", str(movie), "-f", "null", "-"], check=True)
