"""Local float producers, linear compositing and verified, resumable sequence delivery."""

import base64
import io
import json
import zipfile
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from chromascript.artifacts import archive_members, stream_zip
from chromascript.audio import AudioClip, AudioTimeline
from chromascript.color import transform
from chromascript.errors import ChromaError
from chromascript.exports import motion_bundle
from chromascript.frame_manifest import FrameManifest
from chromascript.images import read_image
from chromascript.models import SceneSpec
from chromascript.motion import MotionOutput, MotionSpec
from chromascript.operations import execute
from chromascript.project_storage import migrate
from chromascript.sequence import SequenceTimeline
from chromascript.sequence_color import graphics_white, screenshot_to_aces, sdr_mapping
from chromascript.sequence_render import _composite_over
from chromascript.service import Service
from chromascript.subtitles import ProjectSubtitles
from chromascript.worker import run

ENTRY = "import numpy as np\n\ndef render(t, frame, width, height):\n"
RATE = {"numerator": 30000, "denominator": 1001}


def python_spec(body, **kwargs):
    return MotionSpec(
        engine="python-float-v1",
        source_color_space="ACEScg",
        width=32,
        height=16,
        frames=3,
        code=ENTRY + body,
        **kwargs,
    )


def test_python_template_preview_and_export(tmp_path):
    service = Service(tmp_path)
    pid = service.create_project("Python")["project"]["id"]
    saved = service.create_motion_scene(pid, template_id="python", engine="python-float-v1")
    scene = MotionSpec.model_validate({**saved["scene"], "width": 32, "height": 16, "frames": 2})
    preview = service.render_motion_frame(scene, 1)
    assert preview["minimum"][-1] == 1 and preview["maximum"][0] > 1
    with Image.open(io.BytesIO(base64.b64decode(preview["images"][0]["data"]))) as image:
        assert image.format == "PNG" and image.size == (32, 16)
    assert not service.store.list("job")
    scene = python_spec(
        "    from chapter import color\n    return np.full((height,width,4), color, np.float32)",
        files={"chapter.py": "color = (3, -0.5, 0, 0.5)"},
    )
    saved = service.update_motion_scene(saved["record"]["id"], scene, saved["revision_id"])
    job = service.submit_motion_render(
        saved["record"]["id"], saved["revision_id"], "python", output=MotionOutput(render_scale=2)
    )["job"]
    run(tmp_path, job["id"])
    result = service.get_job(job["id"])["job"]
    assert result["status"] == "completed", result["error"]
    path = Path(result["export_path"])
    assert (path / "sources" / "chapter.py").is_file()
    np.testing.assert_array_equal(
        read_image(path / "masters/00000000.exr")[0][0, 0], [3, -0.5, 0, 0.5]
    )
    assert json.loads((path / "verification.json").read_text())["engine"] == "python-float-v1"


@pytest.mark.parametrize("partitioned", [False, True])
def test_sequence_delivers_frozen_subtitles_to_folder_and_zip(tmp_path, partitioned):
    service = Service(tmp_path)
    if partitioned:
        migrate(service.store)
    pid = service.create_project("Subtitled cut")["project"]["id"]
    work = service.create_motion_scene(pid, template_id="python")
    timeline = SequenceTimeline.model_validate(
        {
            "width": 32,
            "height": 16,
            "fps": RATE,
            "tracks": [{"clips": [clip(work, "motion_scene", 0, 3, 30)]}],
        }
    )
    rid = service.set_project_sequence(pid, "0", timeline)["revision_id"]
    selected = ProjectSubtitles.model_validate(
        {
            "tracks": [
                {
                    "language": "en",
                    "fps": RATE,
                    "frames": 60,
                    "cues": [{"start_frame": 0, "end_frame": 60, "en": "Original"}],
                }
            ]
        }
    )
    saved = service.set_project_subtitles(pid, "0", selected)
    job = service.submit_sequence_render(pid, rid)["job"]
    service.set_project_subtitles(pid, saved["revision_id"], ProjectSubtitles())
    run(service.store.root, job["id"])
    result = service.get_job(job["id"])
    assert result["job"]["status"] == "completed", result["job"]["error"]
    # Clip to the 3-frame NTSC sequence at time zero, independent of clip in-point.
    expected = b"1\n00:00:00,000 --> 00:00:00,100\nOriginal\n\n"
    assert (Path(job["export_path"]) / "subtitles.en.srt").read_bytes() == expected
    artifact = next(a for a in result["artifacts"] if a["kind"] == "delivery-archive")
    with zipfile.ZipFile(
        io.BytesIO(b"".join(stream_zip(archive_members(service.store, artifact))))
    ) as archive:
        assert archive.read("subtitles.en.srt") == expected


@pytest.mark.parametrize(
    ("body", "message"),
    [
        ("    return np.zeros((height,width,4))", "dtype"),
        ("    return __import__('datetime')", "只支持导入"),
        ("    return np.zeros((width,height,4), np.float32)", "形状"),
        ("    return np.full((height,width,3), np.nan, np.float32)", "NaN"),
        ("    return np.full((height,width,4), 2, np.float32)", "Alpha"),
    ],
)
def test_python_frame_contract(tmp_path, body, message):
    with pytest.raises(ChromaError, match=message):
        Service(tmp_path).render_motion_frame(python_spec(body))


@pytest.mark.parametrize(
    "code", ["def render(:", "def render(x): return x", "import requests\n" + ENTRY + "    pass"]
)
def test_python_save_checks_contract_without_execution(tmp_path, code):
    service = Service(tmp_path)
    pid = service.create_project("Python")["project"]["id"]
    with pytest.raises(ChromaError) as error:
        execute(
            service,
            "create_motion_scene",
            {"project_id": pid, "spec": {"engine": "python-float-v1", "code": code}},
        )
    assert error.value.code == "invalid_arguments"
    assert not service.store.list("motion_revision")


def test_python_frame_timeout(tmp_path, monkeypatch):
    monkeypatch.setattr("chromascript.python_motion.FRAME_TIMEOUT", 0.5)
    with pytest.raises(ChromaError, match="超过"):
        Service(tmp_path).render_motion_frame(python_spec("    while True: pass"))


@pytest.mark.parametrize("output", ["PQ", "HLG"])
def test_measured_graphics_white_and_alpha(output):
    rgba = np.array([[[1, 1, 1, 0.5], [0.04045, 0.5, 0.75, 0.25]]], dtype=np.float32)
    mapping = graphics_white(output)
    aces = screenshot_to_aces(rgba, mapping)
    assert mapping["measured_nits"] == pytest.approx(203, abs=0.02)
    assert mapping["scene_linear_scale"] == pytest.approx(1.96917, abs=0.0001)
    np.testing.assert_allclose(
        transform(aces, output)[0, 0, :3], mapping["encoded_white_rgb"], atol=2e-6
    )
    rec709 = transform(aces, "Linear Rec.709 (sRGB)")[0, 1, :3] / mapping["scene_linear_scale"]
    np.testing.assert_allclose(rec709, [0.0031308, 0.21404114, 0.52252155], atol=5e-6)
    np.testing.assert_array_equal(aces[..., 3], rgba[..., 3])
    sdr = transform(screenshot_to_aces(rgba, sdr_mapping("srgb")), "sRGB")
    np.testing.assert_allclose(sdr, rgba, atol=1 / 255)


def test_composite_keeps_bottom_up_rows_and_associated_coverage_across_strips():
    # Destination RGB is already associated. Source row zero maps to the last
    # destination row, and hidden RGB in the opposite row must not contribute.
    background = [0.125, -0.25, 1, 0.5]
    composite = np.full((513, 513, 4), background, dtype=np.float32)
    source = np.full_like(composite, [2, 1, -0.5, 0.25])
    source[0] = [0.5, -1, 2, 1]
    source[-1] = [16, 16, 16, 0]
    source.setflags(write=False)
    _composite_over(composite, source)
    np.testing.assert_array_equal(composite[0], np.broadcast_to(background, composite[0].shape))
    np.testing.assert_array_equal(composite[-1], source[0])
    mixed = [0.59375, 0.0625, 0.625, 0.625]
    np.testing.assert_array_equal(composite[1:-1], np.broadcast_to(mixed, composite[1:-1].shape))


def clip(saved, kind, start, duration, source):
    return {
        "id": saved["record"]["id"],
        "work": {"kind": kind, "id": saved["record"]["id"]},
        "start_frame": start,
        "source_start_frame": source,
        "duration_frames": duration,
    }


@pytest.mark.gpu
def test_sequence_frozen_audio_video_and_resume(tmp_path, monkeypatch):
    service = Service(tmp_path / "workspace")
    pid = service.create_project("Sequence")["project"]["id"]
    motion = python_spec("    return np.full((height,width,4), (frame, t, 0, .5), np.float32)")
    base = service.create_motion_scene(pid, spec=motion)
    overlay = service.create_scene(
        pid,
        spec=SceneSpec(
            name="overlay",
            code="""
fn shade(ctx: SceneContext) -> vec4<f32> {
    return vec4<f32>(0.0, 0.0, f32(ctx.frame - 16777213u), 0.5);
}
""",
        ),
    )
    tracks = [
        {"clips": [clip(base, "motion_scene", 1, 2, 12)]},
        {"clips": [clip(overlay, "scene", 2, 1, 16777217)]},
    ]
    timeline = SequenceTimeline.model_validate(
        {"width": 32, "height": 16, "fps": RATE, "tracks": tracks}
    )
    rid = service.set_project_sequence(pid, "0", timeline)["revision_id"]
    asset = execute(
        service,
        "create_audio",
        {
            "project_id": pid,
            "name": "tone",
            "spec": {
                "duration_seconds": 1,
                "events": [{"waveform": "sine", "frequency_hz": 220, "duration_seconds": 1}],
            },
        },
    )["asset"]
    audio = service.set_project_audio(
        pid, "0", AudioTimeline(clips=[AudioClip(asset_id=asset["id"])])
    )
    args = {
        "project_id": pid,
        "expected_revision_id": rid,
        "export_directory": str(tmp_path / "export"),
        "output": {"video": "srgb", "video_encoder": "software"},
    }
    with pytest.raises(ChromaError) as conflict:
        execute(service, "submit_sequence_render", {**args, "expected_revision_id": "0"})
    assert conflict.value.code == "revision_conflict"
    assert (
        execute(service, "estimate_sequence_render", args)["master_uncompressed_bytes"]
        == 32 * 16 * 16 * 3
    )
    assert service.get_sequence_time_plan(pid, rid)["plan"]["frames"] == 3
    job = execute(service, "submit_sequence_render", {**args, "idempotency_key": "sequence"})["job"]
    assert (
        execute(service, "submit_sequence_render", {**args, "idempotency_key": "sequence"})["job"][
            "id"
        ]
        == job["id"]
    )
    snapshot = service.store.get("snapshot", job["id"])
    service.update_motion_scene(
        base["record"]["id"],
        python_spec("    raise RuntimeError('new revision')"),
        base["revision_id"],
    )
    service.set_project_audio(pid, audio["revision_id"], AudioTimeline())
    service.set_project_sequence(pid, rid, SequenceTimeline())
    original = FrameManifest.record
    with monkeypatch.context() as patch:

        def interrupt(self, frame, entry):
            if frame == 2:
                raise RuntimeError("interrupted")
            original(self, frame, entry)

        patch.setattr(FrameManifest, "record", interrupt)
        run(service.store.root, job["id"])
    failed = service.get_job(job["id"])["job"]
    assert failed["error"]["message"] == "interrupted", failed["error"]
    bundle = motion_bundle(job, snapshot)
    cached = bundle.output / "masters/00000001.exr"
    stamp = cached.stat().st_mtime_ns
    service.resume_job(job["id"])
    run(service.store.root, job["id"])
    result = service.get_job(job["id"])["job"]
    assert result["status"] == "completed", result["error"]
    path = Path(result["export_path"])
    assert (path / "masters/00000001.exr").stat().st_mtime_ns == stamp
    for i, reference in enumerate(
        ([0, 0, 0, 0], [12, 12 * 1001 / 30000, 0, 0.5], [13 / 3, 13 * 1001 / 90000, 8 / 3, 0.75])
    ):
        pixels, meta = read_image(path / f"masters/{i:08d}.exr")
        assert meta["storage"] == "float"
        np.testing.assert_allclose(pixels[0, 0], reference, rtol=1e-6)
    report = json.loads((path / "verification.json").read_text())
    assert report["engine"] == "sequence-v1" and report["audio"]["samples"] == 4805
    assert report["verification"]["video"]["verified_frame_rate"] == "30000/1001"
    assert {
        s["codec_name"]
        for s in report["probe"]["streams"]
        if s.get("codec_type") in {"video", "audio"}
    } == {"h264", "aac"}
    assert (
        json.loads((path / "masters/sequence.json").read_text())["snapshot_sha256"]
        == job["snapshot_hash"]
    )


def test_sequence_sdr_png_to_hdr_video(tmp_path, sdr_driver):
    """Exercise the production PNG/OCIO/compositor/encoder boundary without starting Chrome."""
    import subprocess

    for name, rgb in (("white", (255, 255, 255)), ("gray", (128, 128, 128))):
        Image.new("RGB", (64, 32), rgb).save(tmp_path / f"{name}.png")
    # Only substitute the renderer executable's output. A full sequence request
    # still crosses stdin, receives real PNGs and validates the emitted video.
    fixture = tmp_path / "fixture.mjs"
    fixture.write_text("""
import fs from "node:fs";
const request = JSON.parse(fs.readFileSync(0, "utf8"));
if (request.spec.width !== 64 || request.spec.height !== 32 ||
    request.spec.fps.denominator !== 1001 || !request.sequence_identity)
  throw new Error("wrong sampling request");
fs.mkdirSync(request.frames);
fs.writeFileSync(request.directory + "/renderer.json", JSON.stringify({product:"test/png"}));
for (const frame of request.frame_indices)
  fs.copyFileSync(new URL(frame === 7 ? "white.png" : "gray.png", import.meta.url),
                  request.frames + "/frame-" + frame + ".png");
""")
    sdr_driver(fixture)
    service = Service(tmp_path / "workspace")
    pid = service.create_project("PQ sequence")["project"]["id"]
    saved = service.create_motion_scene(pid, engine="remotion-sdr-v1")
    sequence = SequenceTimeline.model_validate(
        {
            "width": 64,
            "height": 32,
            "fps": RATE,
            "tracks": [{"clips": [clip(saved, "motion_scene", 0, 2, 7)]}],
        }
    )
    rid = service.set_project_sequence(pid, "0", sequence)["revision_id"]
    job = service.submit_sequence_render(
        pid,
        rid,
        MotionOutput(video="pq", master_bit_depth=None, video_encoder="software", render_scale=1),
    )["job"]
    run(service.store.root, job["id"])
    result = service.get_job(job["id"])["job"]
    assert result["status"] == "completed", result["error"]
    path = Path(result["export_path"])
    report = json.loads((path / "verification.json").read_text())
    assert report["verification"]["sdr_mapping"]["measured_nits"] == pytest.approx(203, abs=0.02)
    assert report["gpu"]["remotion-sdr-v1"] == {
        "product": "test/png",
        "format": "PNG",
        "bit_depth": 8,
    }
    video = report["probe"]["streams"][0]
    assert (video["codec_name"], video["color_transfer"], video["pix_fmt"]) == (
        "hevc",
        "smpte2084",
        "yuv420p10le",
    )
    data = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path / "animation-pq.mp4"),
            "-frames:v",
            "1",
            "-vf",
            "zscale=matrixin=2020_ncl:matrix=gbr:rangein=limited:range=full,format=gbrpf32le",
            "-f",
            "rawvideo",
            "pipe:1",
        ],
        check=True,
        capture_output=True,
    ).stdout
    value = float(np.frombuffer(data, dtype="<f4").mean()) ** (32 / 2523)
    nits = 10000 * ((value - 3424 / 4096) / (2413 / 128 - 2392 / 128 * value)) ** (16384 / 2610)
    assert nits == pytest.approx(203, abs=2)  # Limited-range 10-bit quantization.


def test_sequence_rejects_wrong_rate_and_sample_counts(tmp_path):
    service = Service(tmp_path)
    pid = service.create_project("Invalid output")["project"]["id"]
    with pytest.raises(ChromaError, match="添加片段"):
        service.get_sequence_time_plan(pid, "0")
    saved = service.create_motion_scene(pid, engine="python-float-v1")
    timeline = SequenceTimeline.model_validate(
        {"tracks": [{"clips": [clip(saved, "motion_scene", 0, 1, 0)]}]}
    )
    rid = service.set_project_sequence(pid, "0", timeline)["revision_id"]
    for output in (
        {"fps": RATE},
        {"temporal_samples": 4},
        {"render_scale": 2},
        {"render_workers": 2},
        {"video": "rec709"},
        {"video": "prores-4444-acescct"},
    ):
        with pytest.raises(ChromaError) as error:
            execute(
                service,
                "estimate_sequence_render",
                {"project_id": pid, "expected_revision_id": rid, "output": output},
            )
        assert error.value.code == "sequence_output"


def test_three_sequence_uses_source_inpoint_and_checks_renderer_on_resume(tmp_path, monkeypatch):
    from contextlib import closing

    from chromascript import motion_render, sequence_render
    from chromascript.motion_color import decode_float_frame

    # Use the real subprocess/ACK protocol, substituting only WebGL readback.
    fixture = tmp_path / "fixture.mjs"
    fixture.write_text("""
import fs from "node:fs";
import {createInterface} from "node:readline";
const input = createInterface({input: process.stdin});
const lines = input[Symbol.asyncIterator]();
const req = JSON.parse((await lines.next()).value);
if (req.spec.width !== 2 || req.spec.height !== 1 || req.spec.fps.denominator !== 1001)
  throw new Error("sequence raster/timebase missing");
fs.writeFileSync(req.frames + "/gpu.json", JSON.stringify({renderer:"fixture", vendor:"local",
  source_space:req.spec.source_color_space}));
for (const i of req.frame_indices) {
  const floats = new Float32Array([i, 0, 0, 1, i, 0, 0, 1]);
  fs.writeFileSync(req.frames + "/frame-" + i + ".f32", Buffer.from(floats.buffer));
  console.log(JSON.stringify({frame:i}));
  if (JSON.parse((await lines.next()).value).accepted !== i) throw new Error("missing ACK");
}
input.close();
process.stdin.destroy();
""")
    monkeypatch.setattr(motion_render, "RUNTIME", fixture)
    work = {
        "id": "a",
        "work": {"kind": "motion_scene", "id": "m"},
        "start_frame": 1,
        "source_start_frame": 8,
        "duration_frames": 3,
    }
    spec = MotionSpec(code="export default function createScene() {}", source_color_space="ACEScg")
    snapshot = {
        "sequence": {"width": 2, "height": 1, "fps": RATE, "tracks": [{"clips": [work]}]},
        "works": {"motion_scene:m": {"spec": spec.model_dump()}},
    }
    with closing(
        sequence_render.iter_sequence_frames(snapshot, tmp_path, [0, 1, 3], None)
    ) as frames:
        for (index, raw), red in zip(frames, [0, 8, 10], strict=True):
            pixel = decode_float_frame(raw, 2, 1, source="ACEScg")[0, 0]
            assert pixel[0] == red and pixel[3] == (index != 0)
    prior = json.loads((tmp_path / "gpu-verified.json").read_text())
    prior["motion_scene:m"]["renderer"] = "different device"
    with pytest.raises(ChromaError) as error:
        list(sequence_render.iter_sequence_frames(snapshot, tmp_path, [3], prior))
    assert error.value.code == "gpu_changed"


def test_python_rational_hold_and_pillow_import(tmp_path):
    from contextlib import closing

    from chromascript.motion_color import decode_float_frame
    from chromascript.motion_render import iter_float_frames
    from chromascript.motion_timing import motion_time_plan

    spec = python_spec(
        "    from PIL import Image\n"
        "    row = np.asarray(Image.new('RGB', (width, height), (0, 0, 0)), dtype=np.float32)\n"
        "    row[..., 0] = frame\n    row[..., 1] = t\n    return row",
        fps=RATE,
    )
    output = MotionOutput.model_validate({"fps": {"numerator": 60, "denominator": 1}})
    plan = motion_time_plan(spec.settings(), output)
    with closing(iter_float_frames(spec, tmp_path, [2, 3, 4, 5], time_plan=plan)) as frames:
        for (_, raw), source in zip(frames, [0, 1, 1, 2], strict=True):
            pixel = decode_float_frame(raw.read_bytes(), 32, 16, source="ACEScg")[0, 0]
            np.testing.assert_allclose(pixel, [source, source * 1001 / 30000, 0, 1])
