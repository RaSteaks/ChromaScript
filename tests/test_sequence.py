"""Video edits, portable storage and work-scoped feedback through the shared registry."""

import asyncio
import json
import struct
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest
from mcp import Client
from mcp.client.extension import ClientExtension, NotificationBinding
from pydantic import BaseModel

from chromascript.api import create_app
from chromascript.audio import RATE, pcm_writer
from chromascript.errors import ChromaError
from chromascript.mcp_server import create_mcp
from chromascript.motion import MotionSource, MotionSpec
from chromascript.motion_assets import import_gltf
from chromascript.operations import execute
from chromascript.project_storage import migrate
from chromascript.service import Service


def clip(work, *, cid="shot", start=10, source=30, duration=5, kind="scene"):
    return {
        "id": cid,
        "start_frame": start,
        "duration_frames": duration,
        "source_start_frame": source,
        "work": {"kind": kind, "id": work},
    }


def save(service, pid, tracks, revision="0"):
    return execute(
        service,
        "set_project_sequence",
        {
            "project_id": pid,
            "expected_revision_id": revision,
            "sequence": {"tracks": tracks, "fps": {"numerator": 30000, "denominator": 1001}},
        },
    )


def project_sequence(service):
    pid = service.create_project("Cuts")["project"]["id"]
    scene = service.create_scene(pid)
    saved = save(service, pid, [{"clips": [clip(scene["record"]["id"])]}])
    return pid, scene, saved["revision_id"]


def test_sequence_reads_and_revision_conflicts(tmp_path):
    service = Service(tmp_path)
    pid = service.create_project("Cut")["project"]["id"]
    empty = service.get_project_sequence(pid)
    assert empty == {
        "project_id": pid,
        "revision_id": "0",
        "works": {},
        "sequence": {
            "width": 1920,
            "height": 1080,
            "fps": {"numerator": 30, "denominator": 1},
            "tracks": [{"name": "V1", "enabled": True, "clips": []}],
        },
    }
    motion = service.create_motion_scene(pid)
    mid = motion["record"]["id"]
    scene = service.create_scene(pid)
    sid = scene["record"]["id"]
    tracks = [
        {"clips": [clip(sid, cid="right", start=15), clip(sid)]},
        {"name": "V2", "clips": [clip(mid, cid="overlay", kind="motion_scene")]},
    ]
    saved = save(service, pid, tracks)
    result = service.get_project_sequence(pid)
    assert result["sequence"] == saved["sequence"] and result["sequence"]["fps"] == {
        "numerator": 30000,
        "denominator": 1001,
    }
    assert result["works"][f"scene:{sid}"]["frames"] is None
    assert result["works"][f"motion_scene:{mid}"] == {
        "kind": "motion_scene",
        "id": mid,
        "name": motion["scene"]["name"],
        "engine": "three-float-v1",
        "revision_id": motion["revision_id"],
        "width": 1920,
        "height": 1080,
        "frames": 150,
        "fps": {"numerator": 30, "denominator": 1},
        "missing": False,
    }
    with pytest.raises(ChromaError) as stale:
        save(service, pid, [{"clips": []}])
    assert (
        stale.value.code == "revision_conflict"
        and stale.value.details["current_revision_id"] == saved["revision_id"]
    )
    foreign = service.create_project("Foreign")["project"]["id"]
    for op, args in [
        ("set_project_sequence", {"expected_revision_id": "0", "sequence": {"tracks": tracks}}),
        ("duplicate_work", {"kind": "scene", "work_id": sid}),
    ]:
        with pytest.raises(ChromaError, match="in this project"):
            execute(service, op, {"project_id": foreign, **args})
    assert service.get_project_sequence(foreign)["revision_id"] == "0"
    with service.store.connect(pid) as db:
        db.execute("DELETE FROM records WHERE kind='scene' AND id=?", (sid,))
    missing = service.get_project_sequence(pid)["works"][f"scene:{sid}"]
    assert missing["missing"] and missing["id"] == sid


def test_sequence_legacy_motion_keeps_sdr_engine_without_rewriting_revision(tmp_path):
    service = Service(tmp_path)
    pid = service.create_project("Legacy cut")["project"]["id"]
    motion = service.create_motion_scene(pid, engine="remotion-sdr-v1")
    mid, rid = motion["record"]["id"], motion["revision_id"]
    legacy = service.store.get("motion_revision", rid)
    del legacy["scene"]["engine"]
    service.store.put("motion_revision", rid, legacy)
    save(service, pid, [{"clips": [clip(mid, kind="motion_scene")]}])
    summary = service.get_project_sequence(pid)["works"][f"motion_scene:{mid}"]
    assert summary["engine"] == service.get_motion_scene(mid)["scene"]["engine"] == "remotion-sdr-v1"
    assert not summary["missing"]
    assert service.store.get("motion_revision", rid) == legacy


@pytest.mark.parametrize(
    "tracks",
    [
        [],
        [{}] * 9,
        [{"clips": [clip("a"), clip("a", cid="b", start=14)]}],
        [{"clips": [clip("a")]}, {"clips": [clip("b")]}],
        [{"clips": [clip("a", cid="bad id")]}],
        [{"clips": [clip("a", source=-1)]}],
        [{"clips": [clip("a", start=True)]}],
        [{"clips": [clip("a", duration=0)]}],
        [{"clips": [clip("a", start=i, duration=1, cid=str(i)) for i in range(257)]}],
        [{"clips": [{**clip("a"), "label": "x" * 121}]}],
        [{"extra": 42}],
    ],
)
def test_invalid_sequence_rejected_at_registry(tmp_path, tracks):
    service = Service(tmp_path)
    with pytest.raises(ChromaError) as error:
        save(service, "unused", tracks)
    assert error.value.code == "invalid_arguments"


def test_independent_work_copies_current_source_graph(tmp_path):
    service = Service(tmp_path)
    pid = service.create_project("Copy")["project"]["id"]
    assets = {
        "triangle": import_gltf(Path(__file__).parent / "fixtures/motion-assets/triangle.gltf")
    }
    layer = MotionSource(
        code="export default function(){}", files={"part.ts": "export {}"}, assets=assets
    )
    spec = MotionSpec(
        code="export default function(){}",
        assets=assets,
        preserved_layers=[layer],
        files=layer.files,
    )
    first = service.create_motion_scene(pid)
    latest = service.update_motion_scene(first["record"]["id"], spec, first["revision_id"])
    for kind, source in [("motion_scene", latest), ("scene", service.create_scene(pid))]:
        copy = execute(
            service,
            "duplicate_work",
            {
                "project_id": pid,
                "kind": kind,
                "work_id": source["record"]["id"],
                "name": "Second take",
            },
        )
        getter = service.get_scene if kind == "scene" else service.get_motion_scene
        assert copy["id"] != source["record"]["id"] and copy["revision_id"] != source["revision_id"]
        assert getter(copy["id"])["scene"] == {**source["scene"], "name": "Second take"}
        assert getter(source["record"]["id"])["scene"] == source["scene"]
        assert copy["kind"] == kind and copy["name"] == "Second take"


def test_project_clone_migration_and_feedback_ownership(tmp_path):
    service = Service(tmp_path)
    pid, scene, rev = project_sequence(service)
    sid = scene["record"]["id"]
    motion = service.create_motion_scene(pid)
    tracks = [
        {"clips": [clip(sid), clip(sid, start=18, cid="again")]},
        {"clips": [clip(motion["record"]["id"], cid="other", kind="motion_scene")]},
    ]
    saved = save(service, pid, tracks, rev)
    pending = service.send_clip_feedback(pid, saved["revision_id"], "shot", "Keep this pending")
    migrate(service.store)
    view = service.store.project_directory(pid) / "时间线/序列.json"
    assert json.loads(view.read_text()) == saved
    assert service.store.locate("clip_feedback", pending["id"]) == pid
    clone = service.clone_project(pid, "Copy")["project"]["id"]
    cloned = service.get_project_sequence(clone)
    assert cloned["revision_id"] != saved["revision_id"] and len(cloned["works"]) == 2
    assert set(cloned["works"]).isdisjoint(service.get_project_sequence(pid)["works"])
    clips = cloned["sequence"]["tracks"][0]["clips"]
    assert clips[0]["work"] == clips[1]["work"]
    assert [c["start_frame"] for c in clips] == [10, 18]
    assert service.list_clip_feedback(clone)["total"] == 0
    assert service.get_clip_feedback_channel_state()["items"] == [pending]
    second = service.send_clip_feedback(clone, cloned["revision_id"], "shot", "In copy")
    assert second["seq"] > pending["seq"]
    assert [f["id"] for f in service.wait_for_clip_feedback(after=pending["seq"])["items"]] == [
        second["id"]
    ]
    assert (
        json.loads((service.store.project_directory(clone) / "时间线/序列.json").read_text())[
            "revision_id"
        ]
        == cloned["revision_id"]
    )
    changed = save(service, pid, [{"clips": []}], saved["revision_id"])
    assert json.loads(view.read_text()) == changed


def test_concurrent_writers_and_portable_feedback_cursor(tmp_path):
    root = tmp_path / "workspace"
    service = Service(root)
    pid, _, rev = project_sequence(service)
    second_pid, _, second_rev = project_sequence(service)
    migrate(service.store)
    writers = [Service(root), Service(root)]
    barrier = threading.Barrier(2)

    def send(writer, project_id, revision):
        barrier.wait()
        return writer.send_clip_feedback(project_id, revision, "shot", "Concurrent")

    with ThreadPoolExecutor() as pool:
        first = pool.submit(send, writers[0], pid, rev)
        second = pool.submit(send, writers[1], second_pid, second_rev)
        sent = sorted(
            [first.result(timeout=5), second.result(timeout=5)], key=lambda item: item["seq"]
        )
    assert sent[0]["seq"] < sent[1]["seq"]
    assert service.wait_for_clip_feedback()["items"] == sent

    restored = Service(tmp_path / "restored")
    migrate(restored.store)
    portable = sent[-1]
    project_id = portable["project_id"]
    destination = restored.store.root / "项目" / "Portable"
    service.export_project_folder(project_id, str(destination))
    snapshot = restored.get_clip_feedback_channel_state()
    assert snapshot == {"items": [portable], "cursor": portable["seq"]}
    assert (
        restored.send_clip_feedback(
            project_id, portable["sequence_revision_id"], "shot", "Restored"
        )["seq"]
        > portable["seq"]
    )


def test_audio_peaks_pcm_polarity_cache_and_ownership(tmp_path):
    service = Service(tmp_path)
    pid = service.create_project("Wave")["project"]["id"]
    wav = tmp_path / "fixture.wav"
    with pcm_writer(wav) as writer:
        # Two stereo sample frames per bucket, with opposite-polarity peaks.
        for i in range(1, 17):
            writer.writeframes(struct.pack("<iiii", -i * 2**26, 0, 0, i * 2**25))
    asset = service.import_audio(pid, "Wave", source_path=str(wav))["asset"]
    args = {"project_id": pid, "asset_id": asset["id"], "buckets": 16}
    peaks = execute(service, "get_audio_peaks", args)
    assert peaks["peaks"] == [[-i / 32, i / 64] for i in range(1, 17)]
    assert peaks["asset_id"] == asset["id"] and peaks["sample_rate"] == RATE
    assert peaks["duration_seconds"] == 32 / RATE and peaks["buckets"] == 16
    assert (tmp_path / "cache/audio-peaks" / asset["sha256"] / "16.json").is_file()
    assert execute(service, "get_audio_peaks", args) == peaks
    for buckets in [15, 8193]:
        with pytest.raises(ChromaError) as error:
            execute(service, "get_audio_peaks", {**args, "buckets": buckets})
        assert error.value.code == "invalid_arguments"
    other = service.create_project("Other")["project"]["id"]
    with pytest.raises(ChromaError, match="different project"):
        execute(service, "get_audio_peaks", {**args, "project_id": other})


def test_feedback_lifecycle_and_list_filters(tmp_path):
    service = Service(tmp_path)
    pid, scene, rev = project_sequence(service)
    args = {
        "project_id": pid,
        "sequence_revision_id": rev,
        "clip_id": "shot",
        "message": "Softer light",
    }
    for override, code in [
        ({"sequence_revision_id": "0"}, "revision_conflict"),
        ({"frame": 15}, "feedback_frame"),
        ({"clip_id": "other"}, "clip_not_found"),
        ({"message": ""}, "invalid_arguments"),
    ]:
        with pytest.raises(ChromaError) as invalid:
            execute(service, "send_clip_feedback", {**args, **override})
        assert invalid.value.code == code
    item = execute(service, "send_clip_feedback", {**args, "frame": 14})
    assert (item["frame"], item["source_frame"]) == (14, 34)
    assert item["base_revision_id"] == scene["revision_id"] and item["status"] == "pending"
    assert item["delivered_at"] is None and item["result_revision_id"] is None
    feedback = item["id"]
    with pytest.raises(ChromaError, match="claimed"):
        service.update_clip_feedback(feedback, "resolved")
    service.update_clip_feedback(feedback, "claimed", note="working")
    with pytest.raises(ChromaError, match="new revision"):
        service.update_clip_feedback(feedback, "resolved")
    sid = scene["record"]["id"]
    updated = service.update_scene(
        sid, service.scene(sid)[1].model_copy(update={"name": "Softer light"}), scene["revision_id"]
    )
    with pytest.raises(ChromaError) as wrong:
        service.update_clip_feedback(feedback, "resolved", result_revision_id=scene["revision_id"])
    assert wrong.value.code == "revision_conflict"
    resolved = service.update_clip_feedback(feedback, "resolved")
    assert (
        resolved["result_revision_id"] == updated["revision_id"] and resolved["note"] == "working"
    )
    second = execute(service, "send_clip_feedback", args)
    assert second["frame"] is None and second["source_frame"] is None
    service.update_clip_feedback(second["id"], "claimed")
    service.update_clip_feedback(second["id"], "dismissed", note="withdrawn")
    with pytest.raises(ChromaError):
        service.update_clip_feedback(second["id"], "claimed")
    assert service.list_clip_feedback(pid, limit=1, offset=1)["items"] == [resolved]
    assert service.list_clip_feedback(pid, status="dismissed", clip_id="shot")["total"] == 1
    assert service.list_clip_feedback(pid, clip_id="other")["total"] == 0
    assert [v["status"] for v in service.wait_for_clip_feedback()["items"]] == [
        "resolved",
        "dismissed",
    ]


@pytest.mark.parametrize("separate_daemon", [False, True])
def test_wait_timeout_wakeup_and_cross_daemon(tmp_path, separate_daemon):
    service = Service(tmp_path)
    pid, _, rev = project_sequence(service)
    sender = Service(tmp_path) if separate_daemon else service
    started = threading.Event()

    def poll():
        started.set()
        return execute(service, "wait_for_clip_feedback", {"project_id": pid, "timeout_seconds": 5})

    with ThreadPoolExecutor() as pool:
        waiting = pool.submit(poll)
        assert started.wait(1)
        time.sleep(0.05)
        item = sender.send_clip_feedback(pid, rev, "shot", "Wake up")
        assert waiting.result(timeout=2) == {"items": [item], "cursor": item["seq"]}
    before = time.monotonic()
    assert service.wait_for_clip_feedback(pid, item["seq"], 1) == {
        "items": [],
        "cursor": item["seq"],
    }
    assert time.monotonic() - before >= 0.95


@pytest.mark.parametrize("seconds", [0, 51])
def test_long_poll_timeout_bounds(tmp_path, seconds):
    with pytest.raises(ChromaError) as exc:
        execute(Service(tmp_path), "wait_for_clip_feedback", {"timeout_seconds": seconds})
    assert exc.value.code == "invalid_arguments"


def test_claude_channel_push_with_in_memory_client(tmp_path, monkeypatch):
    service = Service(tmp_path)
    pid, scene, rev = project_sequence(service)
    first = service.send_clip_feedback(pid, rev, "shot", "Offline note", 10)
    old = service.send_clip_feedback(pid, rev, "shot", "Already notified")
    service.mark_clip_feedback_delivered(old["id"])
    motion = service.create_motion_scene(pid)
    track = {"clips": [clip(motion["record"]["id"], cid="animation", kind="motion_scene")]}
    current = save(service, pid, [track], rev)
    app = create_app(tmp_path)
    # ASGITransport runs the synchronous long poll in-process. Give the final
    # orphaned HTTP request a short daemon-side deadline when the memory client closes.
    real_wait = app.state.service.wait_for_clip_feedback
    monkeypatch.setattr(
        app.state.service,
        "wait_for_clip_feedback",
        lambda project_id, after, timeout_seconds: real_wait(project_id, after, 1),
    )

    class RestartingDaemon(httpx.ASGITransport):
        offline = True

        async def handle_async_request(self, request):
            if self.offline and request.url.path.endswith("/get_clip_feedback_channel_state"):
                self.offline = False
                raise httpx.ConnectError("daemon starting", request=request)
            return await super().handle_async_request(request)

    transport = RestartingDaemon(app=app)
    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        "chromascript.mcp_server.httpx.AsyncClient",
        lambda **kw: real_client(transport=transport, **kw),
    )

    class Params(BaseModel):
        content: str
        meta: dict[str, str]

    async def check():
        messages: asyncio.Queue[Params] = asyncio.Queue()

        class Channel(ClientExtension):
            identifier = "com.example/feedback"

            def notifications(self):
                return [
                    NotificationBinding(
                        method="notifications/claude/channel",
                        params_type=Params,
                        handler=messages.put,
                    )
                ]

        # Legacy mode drives the SDK's real initialize handshake and JSON-RPC memory streams,
        # the same session path used by Claude Code on stdio. HTTP calls hit the daemon ASGI app.
        async with app.router.lifespan_context(app):
            # A regular duplex MCP connection has no channel receiver. Its session
            # must leave offline feedback pending for the explicitly enabled adapter.
            async with Client(create_mcp(tmp_path), mode="legacy") as polling:
                assert "claude/channel" not in (polling.server_capabilities.experimental or {})
                await polling.list_tools()
                assert service.get_clip_feedback_channel_state()["items"] == [first]
            async with Client(
                create_mcp(tmp_path, claude_channel=True), mode="legacy", extensions=[Channel()]
            ) as client:
                assert client.server_capabilities.experimental == {"claude/channel": {}}
                received = await asyncio.wait_for(messages.get(), timeout=5)
                assert received.meta == {
                    "feedback_id": first["id"],
                    "project_id": pid,
                    "clip_id": "shot",
                    "work_kind": "scene",
                    "work_id": scene["record"]["id"],
                }
                for expected in [
                    "Offline note",
                    "chromascript.mark_clip_feedback_delivered",
                    "chromascript.get_scene",
                    "chromascript.update_scene",
                    "chromascript.update_clip_feedback",
                    scene["revision_id"],
                    "source_frame 30",
                ]:
                    assert expected in received.content
                assert service.store.get("clip_feedback", first["id"])["delivered_at"] is None
                await client.call_tool(
                    "chromascript.mark_clip_feedback_delivered",
                    {"request": {"feedback_id": first["id"]}},
                )
                live = service.send_clip_feedback(
                    pid, current["revision_id"], "animation", "Live note"
                )
                next_message = await asyncio.wait_for(messages.get(), timeout=5)
                assert (
                    next_message.meta["feedback_id"] == live["id"]
                    and "Live note" in next_message.content
                )
                assert next_message.meta["work_id"] == motion["record"]["id"]
                assert "chromascript.get_motion_scene" in next_message.content
                assert "chromascript.update_motion_scene" in next_message.content
                assert service.get_clip_feedback_channel_state()["items"] == [live]
                await client.call_tool("chromascript.mark_clip_feedback_delivered", {"request": {"feedback_id": live["id"]}})
                assert service.get_clip_feedback_channel_state() == {
                    "items": [],
                    "cursor": live["seq"],
                }

    asyncio.run(check())
