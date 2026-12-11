"""Display-only batch previews. All real renders in this suite use the Python engine."""

import base64
import json
from io import BytesIO

import pytest
from PIL import Image
from typer.testing import CliRunner

from chromascript.cli import app
from chromascript.errors import ChromaError
from chromascript.motion import MotionSpec
from chromascript.operations import REGISTRY, execute
from chromascript.service import Service

OP = "render_work_thumbnails"


def test_sparse_cache_revision_and_pixels(tmp_path, monkeypatch):
    from chromascript import thumbnails

    service = Service(tmp_path)
    project = service.create_project("缩略图")["project"]["id"]
    spec = MotionSpec(
        engine="python-float-v1",
        name="Frame",
        width=64,
        height=32,
        frames=4,
        source_color_space="ACEScg",
        code="""import numpy as np
def render(t, frame, width, height):
    return np.full((height, width, 4), [frame, 0.25, 0.125, 0.5], dtype=np.float32)
""",
    )
    work = service.create_motion_scene(project, spec=spec)
    args = {
        "kind": "motion_scene",
        "work_id": work["record"]["id"],
        "revision_id": work["revision_id"],
        "frames": [2, 0, 2],
        "height": 32,
    }
    batches = []
    render = thumbnails.render_float_frames

    def count(spec, directory, frames, *args, **kwargs):
        batches.append(frames)
        return render(spec, directory, frames, *args, **kwargs)

    monkeypatch.setattr(thumbnails, "render_float_frames", count)
    result = execute(service, OP, args)
    assert result["work"] == {"kind": "motion_scene", "id": args["work_id"]}
    assert [f["frame"] for f in result["frames"]] == [2, 0, 2]
    tile, black, repeat = result["frames"]
    assert tile == repeat and tile["data"] != black["data"]
    assert (tile["width"], tile["height"], tile["mime_type"]) == (64, 32, "image/png")
    image = Image.open(BytesIO(base64.b64decode(tile["data"])))
    assert image.mode == "RGBA" and image.size == (64, 32)
    assert image.getpixel((0, 0))[3] == 128 and image.info["srgb"] == 0
    assert execute(Service(tmp_path), OP, args) == result
    execute(service, OP, {**args, "frames": [1, 2]})
    changed = service.update_motion_scene(
        args["work_id"], spec.model_copy(update={"name": "修订"}), work["revision_id"]
    )
    execute(service, OP, {**args, "revision_id": changed["revision_id"]})
    assert batches == [[2, 0], [1], [2, 0]]
    with pytest.raises(ChromaError, match="超出"):
        execute(service, OP, {**args, "frames": [0, 4]})
    with pytest.raises(ChromaError, match="画幅"):
        execute(service, OP, {**args, "canvas": {}})
    assert service.store.list("job") == [] and service.store.list("artifact") == []
    assert len(service.store.list("motion_revision")) == 2


@pytest.mark.parametrize(
    "changes",
    [
        {"height": 31},
        {"height": 181},
        {"height": "32"},
        {"frames": [False]},
        {"frames": []},
        {"frames": [0] * 33},
        {"frames": [-1]},
        {"revision_id": ""},
    ],
)
def test_registry_rejects_invalid_tiles(tmp_path, changes):
    with pytest.raises(ChromaError) as error:
        execute(
            Service(tmp_path),
            OP,
            {
                "kind": "scene",
                "work_id": "w",
                "revision_id": "r",
                "height": 32,
                "frames": [0],
                **changes,
            },
        )
    assert error.value.code == "invalid_arguments"


def test_cli_thumbnail_schema_matches_registry():
    response = CliRunner().invoke(app, ["operations"])
    assert response.exit_code == 0
    schema = next(op for op in json.loads(response.output) if op["name"] == "chromascript." + OP)
    assert schema["inputSchema"] == REGISTRY[OP].input_model.model_json_schema()
    assert not REGISTRY[OP].serialized


def test_sparse_sdr_uses_one_screenshot_batch(tmp_path, monkeypatch):
    """Inspect the browser-bound request and capture mapping without launching a browser."""
    import subprocess
    from pathlib import Path

    from chromascript import thumbnails

    spec = MotionSpec(
        engine="remotion-sdr-v1",
        name="持帧",
        width=160,
        height=90,
        frames=40,
        code="export default function Animation() { return null; }",
    )
    requests = []

    def screenshots(command, *, input, **kwargs):
        request = json.loads(input)
        requests.append(request)
        folder = Path(request["frames"])
        folder.mkdir()
        for frame in request["frame_indices"]:
            Image.new("RGBA", (64, 36), (frame, 50, 70, 85)).save(folder / f"frame-{frame:04}.png")
        return subprocess.CompletedProcess(command, 0, "", "")

    monkeypatch.setenv("CHROMASCRIPT_CHROME", "/usr/bin/false")
    monkeypatch.setattr(thumbnails.subprocess, "run", screenshots)
    tiles = thumbnails._motion_tiles(spec, tmp_path, [30, 0, 12], 36)
    assert len(requests) == 1 and requests[0]["frame_indices"] == [30, 0, 12]
    assert requests[0]["scale"] == 0.4
    for frame, data in tiles.items():
        with Image.open(BytesIO(data)) as image:
            assert image.getpixel((0, 0)) == (frame, 50, 70, 85)


def test_concurrent_browser_cache_misses_share_the_workspace_slot(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    from chromascript import thumbnails

    service = Service(tmp_path)
    pid = service.create_project("Sparse")["project"]["id"]
    work = service.create_motion_scene(pid, engine="three-float-v1")
    args = {
        "kind": "motion_scene",
        "work_id": work["record"]["id"],
        "revision_id": work["revision_id"],
        "height": 32,
        "frames": [2, 4],
    }
    stream = BytesIO()
    Image.new("RGB", (48, 32)).save(stream, format="PNG")
    batches = []
    capturing = Event()
    waiting = Event()

    # Both readers started with cold tiles. The waiter must recheck them after
    # the first producer publishes, rendering only its additional source frame.
    def mock_browser(spec, directory, frames, height):
        batches.append(frames)
        if len(batches) == 1:
            capturing.set()
            assert waiting.wait(5)
        return dict.fromkeys(frames, stream.getvalue())

    import fcntl

    flock = fcntl.flock

    def observe_lock(*params):
        try:
            return flock(*params)
        except BlockingIOError:
            waiting.set()
            raise

    monkeypatch.setattr(fcntl, "flock", observe_lock)
    monkeypatch.setenv("CHROMASCRIPT_CHROME", "/usr/bin/false")
    monkeypatch.setattr(thumbnails, "_motion_tiles", mock_browser)
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(execute, service, OP, args)
        assert capturing.wait(5)
        second = pool.submit(execute, service, OP, {**args, "frames": [4, 8]})
        assert first.result()["frames"][1] == second.result()["frames"][0]
    assert batches == [[2, 4], [8]]
