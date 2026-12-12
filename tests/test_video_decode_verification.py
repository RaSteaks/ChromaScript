"""Delivery evidence must reject concealed decode errors, not only missing frames."""

import json
import subprocess
from pathlib import Path

import numpy as np
import pytest

from chromascript.encoding import encode, probe, strict_video_decode_evidence
from chromascript.errors import ChromaError
from chromascript.models import RenderSettings
from chromascript.presets import builtins
from chromascript.tools import require_tool


@pytest.fixture(scope="module")
def hevc_delivery(tmp_path_factory):
    root = tmp_path_factory.mktemp("strict-video-decode")
    path = root / "valid.mp4"
    settings = RenderSettings(width=320, height=180, frames=2)
    pixels = np.ones((180, 320, 4), np.float32)
    pixels[:, :160, :3] = 0
    info = encode(builtins()["hdr-pq"], settings, path, [pixels, pixels], lambda _: None)
    return path, info


@pytest.fixture(scope="module")
def concealed_hevc_error(hevc_delivery):
    path, _ = hevc_delivery
    ffprobe = require_tool("ffprobe")
    packets = json.loads(subprocess.run(
        [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_packets", "-of", "json", str(path)],
        capture_output=True, text=True, check=True,
    ).stdout)["packets"]
    packet = packets[1]
    start, size = int(packet["pos"]), int(packet["size"])
    corrupted = path.with_name("concealed-error.mp4")
    # The second MP4 sample contains one length-prefixed HEVC slice. Split off
    # its tail as a TRAIL_R NAL with just the two-byte header and no slice data.
    # This leaves packet sizes, offsets and timestamps intact and gives the
    # decoder a definite missing slice header instead of random entropy changes.
    data = bytearray(path.read_bytes())
    assert int.from_bytes(data[start:start + 4], "big") == size - 4
    incomplete_slice = bytes.fromhex("00000002 0201")
    split = start + size - len(incomplete_slice)
    assert split > start + 6
    data[start:start + 4] = (split - start - 4).to_bytes(4, "big")
    data[split:start + size] = incomplete_slice
    corrupted.write_bytes(data)

    # Prove error concealment independently of the production verifier.
    native = subprocess.run(
        [ffprobe, "-v", "error", "-select_streams", "v:0", "-count_frames",
         "-show_streams", "-of", "json", str(corrupted)],
        capture_output=True, text=True, check=True,
    )
    assert native.stderr
    assert json.loads(native.stdout)["streams"][0]["nb_read_frames"] == "2"
    return corrupted, native.stderr


@pytest.mark.integration
def test_complete_video_decode_is_recorded_separately_from_metadata(hevc_delivery):
    _, info = hevc_delivery
    evidence = info["video_decode_verification"]
    assert evidence["passed"] and evidence["complete"]
    assert evidence["method"] == "ffmpeg-strict-full-decode"
    assert info["streams"][0]["nb_read_frames"] == "2"


@pytest.mark.integration
def test_metadata_only_probe_does_not_claim_full_decode(hevc_delivery, monkeypatch):
    path, _ = hevc_delivery

    def unexpected_decode(_: Path):
        pytest.fail("Metadata-only inspection must not fully decode the video")

    monkeypatch.setattr("chromascript.encoding.strict_video_decode_evidence", unexpected_decode)
    info = probe(path, count_frames=False)
    assert "video_decode_verification" not in info
    assert "nb_read_frames" not in info["streams"][0]
    assert info["container_color"][0]["transfer"] == 16


@pytest.mark.integration
def test_probe_rejects_nonfatal_decoder_errors(concealed_hevc_error):
    path, diagnostic = concealed_hevc_error
    assert diagnostic
    with pytest.raises(ChromaError) as caught:
        probe(path)
    assert caught.value.code == "probe_failed"
    assert caught.value.details["return_code"] == 0


@pytest.mark.integration
def test_strict_decode_rejects_concealed_frames(concealed_hevc_error):
    path, _ = concealed_hevc_error
    with pytest.raises(ChromaError) as caught:
        strict_video_decode_evidence(path)
    assert caught.value.code == "video_decode_verification"
    assert caught.value.details["diagnostic"]
