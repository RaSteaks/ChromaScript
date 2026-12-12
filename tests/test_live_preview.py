"""720p proxies stay bounded, revision-free and faithful to color/alpha/frame semantics."""

import base64
import subprocess
from io import BytesIO

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from pydantic import ValidationError

from chromascript.api import create_app
from chromascript.color import transform
from chromascript.errors import ChromaError
from chromascript.gpu import Renderer
from chromascript.models import ColorPipeline, Parameter, Rational, RenderSettings, SceneSpec
from chromascript.operations import REGISTRY, execute
from chromascript.preview import LivePreviewRequest, preview_image
from chromascript.service import Service
from chromascript.templates import TEMPLATES
from chromascript.worker import run


@pytest.fixture(scope="module")
def renderer():
    return Renderer()


@pytest.mark.parametrize(
    "size, expected",
    [
        ((7680, 4320), (1280, 720)),
        ((4320, 7680), (720, 1280)),
        ((8192, 8192), (720, 720)),
        ((32, 16), (32, 16)),
        ((8192, 16), (1280, 16)),
    ],
)
def test_preview_budget_and_rational_time(size, expected):
    request = LivePreviewRequest(
        spec=TEMPLATES["gradient"],
        width=size[0],
        height=size[1],
        fps=Rational(numerator=24000, denominator=1001),
        frame=120,
    )
    settings = request.settings()
    assert (settings.width, settings.height) == expected
    assert settings.samples == 1 and settings.frames == 1
    assert settings.fps.ffmpeg == "24000/1001"


@pytest.mark.parametrize(
    "extra",
    [
        {"width": 8193},
        {"height": 0},
        {"frame": -1},
        {"frame": 1.5},
        {"frame": 10_000_001},
        {"samples": 16},
        {"unexpected": True},
    ],
)
def test_preview_rejects_invalid_inputs(extra):
    with pytest.raises(ValidationError):
        LivePreviewRequest(spec=TEMPLATES["gradient"], **extra)
    assert "render_live_preview" in REGISTRY


def test_preview_encodes_display_copy_and_straight_alpha():
    source = np.array([[[-0.25, 8.0, 0.18, 0.375]]], dtype=np.float32)
    original = source.copy()
    result = preview_image(source)
    np.testing.assert_array_equal(source, original)
    with Image.open(BytesIO(base64.b64decode(result["data"]))) as png:
        assert png.info["srgb"] == 0
        assert png.mode == "RGBA"
        expected = np.rint(np.clip(transform(original, "sRGB"), 0, 1) * 255).astype(np.uint8)
        np.testing.assert_array_equal(np.asarray(png), expected)
        assert np.asarray(png)[0, 0, 3] == round(0.375 * 255)


@pytest.mark.gpu
def test_sequence_proxy_retains_large_logical_canvas_and_source_inpoint(tmp_path, renderer):
    service = Service(tmp_path)
    service._renderer = renderer
    # The shader encodes success in alpha, independent of the preview's RGB view.
    scene = SceneSpec(
        name="canvas",
        code="""fn shade(ctx: SceneContext) -> vec4<f32> {
        let matches = ctx.resolution.x == 16384.0 && ctx.resolution.y == 8.0 && ctx.frame == 16777217u;
        return vec4<f32>(0.5, 0.5, 0.5, select(0.0, 1.0, matches));
    }""",
    )
    result = execute(
        service,
        "render_live_preview",
        {
            "request": {
                "sequence_canvas": True,
                "spec": scene.model_dump(),
                "width": 16384,
                "height": 8,
                "fps": {"numerator": 30000, "denominator": 1001},
                "frame": 16777217,
            }
        },
    )
    with Image.open(BytesIO(base64.b64decode(result["images"][0]["data"]))) as png:
        assert png.size == (1280, 1)
        assert png.getchannel("A").getextrema() == (255, 255)


@pytest.mark.gpu
def test_preview_draft_never_writes_revisions_jobs_or_artifacts(tmp_path, renderer, request):
    service = Service(tmp_path)
    service._renderer = renderer
    project = service.create_project("live draft")["project"]
    saved = service.create_scene(project["id"], template_id="gradient")
    draft = SceneSpec(
        name="unsaved draft",
        code="""fn shade(ctx: SceneContext) -> vec4<f32> {
            return vec4<f32>(ctx.params.exposure, ctx.time, 8.0, 0.375);
        }""",
        parameters=[Parameter(name="exposure", default=-0.25)],
    )
    tables = ["project", "scene", "revision", "job", "artifact"]
    # Keep WAL sidecars alive across both complete file snapshots. Otherwise GC
    # can close the last SQLite connection between reads and change only their
    # existence, despite preview writing no state. Do not exclude files from comparison.
    connection = service.store.connect()
    request.addfinalizer(connection.close)
    connection.execute("SELECT count(*) FROM records").fetchone()
    before = {table: service.store.list(table) for table in tables}
    files = set(tmp_path.rglob("*"))
    args = {
        "request": {
            "spec": draft.model_dump(),
            "width": 7680,
            "height": 4320,
            "fps": {"numerator": 24000, "denominator": 1001},
            "frame": 12,
        }
    }
    result = execute(service, "render_live_preview", args)
    assert result["transient"] and result["samples"] == 1 and result["frame"] == 12
    with Image.open(BytesIO(base64.b64decode(result["images"][0]["data"]))) as png:
        assert png.size == (1280, 720)
        expected = transform(
            np.array([[[-0.25, 12 * 1001 / 24000, 8.0, 0.375]]], np.float32), "sRGB"
        )
        np.testing.assert_array_equal(
            np.asarray(png)[135, 240], np.rint(np.clip(expected[0, 0], 0, 1) * 255).astype(np.uint8)
        )
    # Parameter/time edits reuse the compiled program without touching durable state.
    cached = list(renderer.cache.values())[-1]
    args["request"]["spec"]["values"] = {"exposure": 0.5}
    args["request"]["frame"] = 24
    changed = execute(service, "render_live_preview", args)
    assert changed["images"][0]["data"] != result["images"][0]["data"]
    assert list(renderer.cache.values())[-1] is cached
    assert {table: service.store.list(table) for table in tables} == before
    assert set(tmp_path.rglob("*")) == files
    assert service.get_scene(saved["record"]["id"])["revision_id"] == saved["revision_id"]


@pytest.mark.gpu
@pytest.mark.integration
@pytest.mark.parametrize("project_output", ["Rec.709", "PQ", "ACEScct"])
def test_motion_preview_encodes_srgb_independently_of_project_output(tmp_path, project_output):
    service = Service(tmp_path)
    project = service.create_project("fixed motion display")["project"]
    service.set_color_pipeline(project["id"], ColorPipeline(output=project_output))
    scene = service.create_scene(
        project["id"],
        spec=SceneSpec(
            name="neutral reference",
            code="fn shade(ctx: SceneContext) -> vec4<f32> { return vec4<f32>(0.18, 0.18, 0.18, 1.0); }",
        ),
    )
    job = execute(
        service,
        "render_preview",
        {
            "scene_id": scene["record"]["id"],
            "settings": {"width": 32, "height": 32, "frames": 2, "samples": 1},
        },
    )["job"]
    assert job["outputs"][0]["color"]["output"] == "sRGB"
    assert service.preset("h264-review").color.output == "Rec.709"
    run(tmp_path, job["id"])
    completed = service.get_job(job["id"])
    assert completed["job"]["status"] == "completed", completed["job"]["error"]
    video = next(a for a in completed["artifacts"] if a["kind"] == "video")
    verified = video["metadata"]["verification"]
    assert verified["passed"], verified["issues"]
    assert verified["color_encoding"]["gamma"] == "srgb"
    assert verified["video"]["color_transfer"] == "iec61966-2-1"
    assert verified["probe"]["container_color"][0]["transfer"] == 13
    # Decode encoded RGB without another transfer conversion. Neutral opaque pixels
    # isolate the sRGB curve from chroma subsampling and alpha-compositing differences.
    decoded = subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-i",
            str(service.store.file(video["relative_path"])),
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:1",
        ],
        capture_output=True,
        check=True,
    )
    pixels = np.frombuffer(decoded.stdout, np.uint8).reshape(32, 32, 3)
    live = preview_image(np.array([[[0.18, 0.18, 0.18, 1.0]]], np.float32))
    with Image.open(BytesIO(base64.b64decode(live["data"]))) as png:
        expected = np.broadcast_to(np.asarray(png)[0, 0, :3], pixels.shape)
        np.testing.assert_allclose(pixels, expected, rtol=0, atol=2)


@pytest.mark.gpu
def test_reduced_raster_preserves_logical_pixel_coordinates(renderer):
    scene = SceneSpec(
        name="coordinates",
        code="""
        fn shade(ctx: SceneContext) -> vec4<f32> {
            return vec4<f32>(ctx.pixel.x / 1920.0, ctx.pixel.y / 1080.0,
                             ctx.resolution.x / 4000.0, ctx.uv.y);
        }""",
    )
    image = renderer.render(
        scene, RenderSettings(width=32, height=16, samples=1), 0, resolution=(1920, 1080)
    )
    for x, y in [(0, 0), (16, 8), (31, 15)]:
        np.testing.assert_allclose(
            image[y, x],
            [(x + 0.5) / 32, (y + 0.5) / 16, 1920 / 4000, 1 - (y + 0.5) / 16],
            rtol=0,
            atol=1e-6,
        )


@pytest.mark.gpu
def test_interactive_code_pipeline_cache_is_bounded(renderer):
    for index in range(18):
        renderer.validate(
            TEMPLATES["gradient"].model_copy(
                update={"code": TEMPLATES["gradient"].code + f"\n// edit {index}"}
            )
        )
    assert len(renderer.cache) == 16


@pytest.mark.gpu
def test_http_live_preview_uses_shared_strict_contract(tmp_path, renderer):
    app = create_app(tmp_path, browser_access=True)
    app.state.service._renderer = renderer
    with TestClient(app, base_url="http://127.0.0.1:8765") as client:
        token = client.get("/api/session").json()["token"]
        headers = {"Authorization": "Bearer " + token}
        body = {"request": {"spec": TEMPLATES["gradient"].model_dump(), "width": 32, "height": 16}}
        assert client.post("/api/operations/render_live_preview", json=body).status_code == 401
        response = client.post("/api/operations/render_live_preview", json=body, headers=headers)
        assert response.status_code == 200
        assert response.json()["images"][0]["mime_type"] == "image/png"
        binary_headers = {**headers, "Accept": "image/png"}
        png = client.post("/api/operations/render_live_preview", json=body, headers=binary_headers)
        assert png.headers["content-type"] == "image/png"
        assert png.content == base64.b64decode(response.json()["images"][0]["data"])
        draft = client.post(
            "/api/operations/render_live_preview",
            json={"request": {**body["request"], "width": 64, "height": 32, "quality": "draft", "frame": 41}},
            headers=binary_headers,
        )
        assert draft.headers["x-frame"] == "41"
        assert Image.open(BytesIO(draft.content)).size == (32, 16)
        assert app.state.service.list_jobs()["total"] == 0
        body["request"]["samples"] = 16
        assert (
            client.post(
                "/api/operations/render_live_preview", json=body, headers=headers
            ).status_code
            == 422
        )
        with pytest.raises(ChromaError, match="extra"):
            execute(app.state.service, "render_live_preview", body)
