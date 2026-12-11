import json
import shutil
import subprocess
import wave
from pathlib import Path

import pytest
from PIL import Image

from chromascript import motion_sdr_preview, tools
from chromascript.encoding import available_encoders, probe
from chromascript.errors import ChromaError
from chromascript.motion import MotionSpec

BINARIES = {
    "ffmpeg": "ffmpeg/bin/ffmpeg", "ffprobe": "ffmpeg/bin/ffprobe", "node": "node/bin/node",
    "chrome": "chrome/chrome-headless-shell", "fluidsynth": "fluidsynth/bin/fluidsynth",
}


def executable(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\nexit 1\n")
    path.chmod(0o700)
    return path


def motion_tree(path):
    (path / "motion").mkdir(parents=True)
    (path / "node_modules").mkdir()
    for name in ("package.json", "motion/runtime.mjs", "motion/sdr-runtime.mjs"):
        (path / name).touch()
    return path


def web_tree(path):
    path.mkdir(parents=True)
    (path / "index.html").write_text("<html></html>")
    return path


def test_tool_precedence_and_absolute_paths(tmp_path, monkeypatch):
    resource = tmp_path / "Resources/runtime"
    path_bin = tmp_path / "path"
    override = tmp_path / "overrides"
    monkeypatch.setenv("CHROMASCRIPT_RESOURCES", str(resource))
    monkeypatch.setenv("PATH", str(path_bin))
    for name, relative in BINARIES.items():
        variable = f"CHROMASCRIPT_{name.upper()}"
        monkeypatch.delenv(variable, raising=False)
        system = executable(path_bin / ("chromium" if name == "chrome" else name))
        bundled = executable(resource / relative)
        configured = executable(override / name)
        monkeypatch.setenv(variable, str(configured))
        assert tools.tool_report()[name] == {"path": str(configured), "source": "env"}
        monkeypatch.delenv(variable)
        assert tools.tool_report()[name] == {"path": str(bundled), "source": "bundled"}
        bundled.unlink()
        assert tools.tool_report()[name] == {"path": str(system), "source": "path"}
    (path_bin / "fluidsynth").unlink()
    assert tools.tool_report()["fluidsynth"] == {"path": None, "source": "missing"}
    with pytest.raises(ChromaError) as error:
        tools.require_tool("fluidsynth", "music_missing", "Offline music needs a local synthesizer")
    assert error.value.code == "music_missing"


def test_directory_resolution_and_embedded_python_prefix(tmp_path, monkeypatch):
    checkout = tmp_path / "source"
    bundled = tmp_path / "ChromaScript.app/Contents/Resources/runtime"
    prefix = bundled / "python/venvs/runtime"
    monkeypatch.delenv("CHROMASCRIPT_RESOURCES", raising=False)
    monkeypatch.setattr(tools.sys, "prefix", str(prefix))
    monkeypatch.setattr(tools, "source_checkout", lambda: checkout)
    for key, name, source, create, resolver in [
        ("motion_runtime", "motion", "frontend", motion_tree, tools.motion_runtime_root),
        ("web_root", "web", "frontend/dist", web_tree, tools.web_root),
    ]:
        monkeypatch.delenv("CHROMASCRIPT_" + key.upper(), raising=False)
        source_path = create(checkout / source)
        assert resolver() == source_path and tools.tool_report()[key]["source"] == "path"
        bundled_path = create(bundled / name)
        assert resolver() == bundled_path and tools.tool_report()[key]["source"] == "bundled"
        configured = create(tmp_path / name)
        monkeypatch.setenv("CHROMASCRIPT_" + key.upper(), str(configured))
        assert resolver() == configured and tools.tool_report()[key]["source"] == "env"
    monkeypatch.setattr(tools.sys, "prefix", str(tmp_path / "python"))
    monkeypatch.delenv("CHROMASCRIPT_WEB_ROOT")
    monkeypatch.setattr(tools, "source_checkout", lambda: None)
    assert tools.web_root() is None and tools.tool_report()["web_root"]["source"] == "missing"


def test_bundle_media_tools_work_without_a_path(tmp_path, monkeypatch):
    bundle = tmp_path / "runtime"
    directory = bundle / "ffmpeg/bin"
    directory.mkdir(parents=True)
    for name in ("ffmpeg", "ffprobe"):
        monkeypatch.delenv("CHROMASCRIPT_" + name.upper(), raising=False)
        (directory / name).symlink_to(shutil.which(name))
    monkeypatch.setenv("CHROMASCRIPT_RESOURCES", str(bundle))
    monkeypatch.setenv("PATH", "")
    audio = tmp_path / "sample.wav"
    with wave.open(str(audio), "wb") as stream:
        stream.setparams((1, 2, 48000, 0, "NONE", ""))
        stream.writeframes(bytes(128))
    assert available_encoders()
    measured = probe(audio)["streams"][0]
    assert (measured["codec_name"], measured["channels"], measured["sample_rate"]) == ("pcm_s16le", 1, "48000")


def test_source_checkout_is_bound_to_the_module(tmp_path, monkeypatch):
    checkout = tmp_path / "checkout"
    monkeypatch.setattr(tools, "__file__", str(checkout / "src/chromascript/tools.py"))
    monkeypatch.chdir(tmp_path)
    (tmp_path / "pyproject.toml").touch()
    assert tools.source_checkout() is None
    checkout.mkdir()
    (checkout / "pyproject.toml").touch()
    assert tools.source_checkout() == checkout


@pytest.mark.parametrize("key", [*BINARIES, "motion_runtime", "web_root", "resources"])
def test_invalid_overrides_are_never_replaced(tmp_path, monkeypatch, key):
    path_bin = tmp_path / "bin"
    for name in BINARIES:
        executable(path_bin / name)
    monkeypatch.setenv("PATH", str(path_bin))
    variable = "CHROMASCRIPT_" + key.upper()
    bad = tmp_path / "not-executable"
    bad.touch()
    for value in (str(bad), str(tmp_path / "absent"), ""):
        monkeypatch.setenv(variable, value)
        with pytest.raises(ChromaError, match=variable) as error:
            tools.tool_path("ffmpeg" if key == "resources" else key)
        assert error.value.code == "tool_override_invalid"


def test_sdr_preview_uses_resolved_node_cwd_and_browser(tmp_path, monkeypatch):
    runtime = motion_tree(tmp_path / "motion runtime")
    node = executable(tmp_path / "custom node")
    browser = executable(tmp_path / "headless shell")
    monkeypatch.setenv("CHROMASCRIPT_MOTION_RUNTIME", str(runtime))
    monkeypatch.setenv("CHROMASCRIPT_NODE", str(node))
    monkeypatch.setenv("CHROMASCRIPT_CHROME", str(browser))
    calls = []

    def screenshots(args, *, input, cwd, **kwargs):
        request = json.loads(input)
        calls.append((args, cwd, request["browser"]))
        frames = Path(request["frames"])
        frames.mkdir()
        Image.new("RGB", (2, 1), (12, 34, 56)).save(frames / "000.png")
        return subprocess.CompletedProcess(args, 0, "", "")

    monkeypatch.setattr(motion_sdr_preview.subprocess, "run", screenshots)
    spec = MotionSpec(engine="remotion-sdr-v1", code="export default () => null")
    image = motion_sdr_preview.render_sdr_frame(spec, 0)["images"][0]
    assert image["width"] == 2 and image["height"] == 1
    assert calls == [([str(node), str(runtime / "motion/sdr-runtime.mjs"), "frames"], runtime, str(browser))]
    browser.unlink()
    with pytest.raises(ChromaError, match="CHROMASCRIPT_CHROME"):
        motion_sdr_preview.render_sdr_frame(spec, 0)
    assert len(calls) == 1


def test_webkit_capture_driver_needs_no_chrome_for_admission_or_capture(tmp_path, monkeypatch):
    from chromascript import motion, motion_render

    runtime = motion_tree(tmp_path / "runtime")
    node = executable(tmp_path / "node")
    driver = Path(__file__).resolve().parents[1] / "frontend/tests/float-export-runner.mjs"
    monkeypatch.setattr(motion_render, "RUNTIME", driver)
    monkeypatch.setenv("CHROMASCRIPT_NODE", str(node))
    monkeypatch.setenv("CHROMASCRIPT_MOTION_RUNTIME", str(runtime))
    def capabilities(*, inspect_chrome=True):
        return {"render_available": False, "preview_available": not inspect_chrome}

    monkeypatch.setattr(motion, "motion_environment", capabilities)
    monkeypatch.setattr(motion_render, "browser_executable", lambda: pytest.fail("Chrome discovery for WebKit"))
    motion.require_motion_renderer({"three-float-v1", "wgsl"})
    for mode in ("frames", "video"):
        command, cwd, browser = motion_render.float_capture_command(mode)
        assert (command, cwd, browser) == ([str(node), str(driver), mode], runtime, None)
    with pytest.raises(ChromaError, match="渲染浏览器"):
        motion.require_motion_renderer({"three-float-v1", "remotion-sdr-v1"})
