import asyncio
import json
import os
import socket
import sqlite3
from contextlib import closing
from pathlib import Path

import httpx
import pytest
from mcp import Client
from typer.testing import CliRunner

from chromascript import cli, config, mcp_server, runtime
from chromascript.errors import ChromaError
from chromascript.project_storage import inspect_workspace


def write_config(workspace, port=8877, **extra):
    path = Path(os.environ["CHROMASCRIPT_CONFIG"])
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps({"version": 1, "workspace": str(workspace), "port": port, **extra}))
    return path


@pytest.mark.parametrize("name", ["server.json", "state.sqlite3", "daemon.log", "dispatcher.lock"])
def test_workspace_collision_is_rejected_before_any_write(tmp_path, name):
    from chromascript.api import create_app

    file = tmp_path / name
    if name == "state.sqlite3":
        with closing(sqlite3.connect(file)) as db:
            db.execute("CREATE TABLE notes (value TEXT)")
    else:
        file.write_text('{"owner":"another application"}')
    before = file.read_bytes()
    checked = CliRunner().invoke(cli.app, ["--workspace", str(tmp_path), "inspect-workspace"])
    assert checked.exit_code == 1 and name in checked.output
    with pytest.raises(ChromaError) as error:
        create_app(tmp_path)
    assert error.value.code == "workspace_conflict"
    assert list(tmp_path.iterdir()) == [file] and file.read_bytes() == before


def test_workspace_picker_recognizes_legacy_and_portable_workspaces_without_initializing(tmp_path):
    from chromascript.project_storage import migrate
    from chromascript.service import Service

    root = tmp_path / "ordinary"
    root.mkdir()
    notes = root / "notes.txt"
    notes.write_text("keep this")
    assert inspect_workspace(root) == "new"
    assert list(root.iterdir()) == [notes]
    service = Service(root)
    assert inspect_workspace(root) == "existing"
    service.create_project("saved project")
    migrate(service.store)
    assert inspect_workspace(root) == "existing"
    restored = tmp_path / "portable"
    restored.mkdir()
    (root / "项目").rename(restored / "项目")
    assert inspect_workspace(restored) == "existing"
    assert not (restored / "state.sqlite3").exists() and notes.read_text() == "keep this"


@pytest.mark.parametrize("health", ["foreign_workspace", "different_pid", "missing_pid", "invalid_response"])
def test_stale_listener_never_receives_operation(tmp_path, monkeypatch, health):
    record = {"workspace": str(tmp_path), "url": "http://127.0.0.1:8877", "token": "fixture", "pid": 111, "desktop_protocol": 1}
    (tmp_path / "server.json").write_text(json.dumps(record))
    health_reply = {
        "foreign_workspace": {"workspace": str(tmp_path / "other"), "pid": 111},
        "different_pid": {"workspace": str(tmp_path), "pid": 222},
        "missing_pid": {"workspace": str(tmp_path)},
        "invalid_response": [],
    }[health]
    def health_get(url, *, timeout, trust_env):
        assert url == record["url"] + "/health" and not trust_env
        return httpx.Response(200, json=health_reply)

    monkeypatch.setattr(runtime.httpx, "get", health_get)
    monkeypatch.setattr(runtime.httpx, "post", lambda *a, **k: pytest.fail("unverified POST"))
    with pytest.raises(ChromaError, match="does not match"):
        runtime.call(tmp_path, "create_project", {"name": "private"}, autostart=False)


@pytest.mark.parametrize("url", ["https://127.0.0.1:8877", "http://example.invalid:8877", "http://127.0.0.1:8877/path"])
def test_discovery_rejects_non_daemon_origins_before_health(tmp_path, monkeypatch, url):
    (tmp_path / "server.json").write_text(json.dumps({"workspace": str(tmp_path), "url": url, "token": "fixture", "pid": 111}))
    monkeypatch.setattr(runtime.httpx, "get", lambda *a, **k: pytest.fail("unverified origin"))
    with pytest.raises(ChromaError):
        runtime.call(tmp_path, "list_jobs", {}, autostart=False)


def test_pre_desktop_health_preserves_workspace_discovery(tmp_path, monkeypatch):
    record = {"workspace": str(tmp_path), "url": "http://127.0.0.1:8877", "token": "old", "pid": 111}
    (tmp_path / "server.json").write_text(json.dumps(record))
    monkeypatch.setattr(runtime.httpx, "get", lambda *a, **kw: httpx.Response(
        200, json={"workspace": str(tmp_path), "version": "0.1.0"},
    ))
    assert runtime.live_endpoint(tmp_path) == record


def test_cli_switches_to_verified_service_before_first_post(tmp_path, monkeypatch):
    stale = {"workspace": str(tmp_path), "url": "http://127.0.0.1:8877", "token": "previous", "pid": 111}
    fresh = {**stale, "url": "http://127.0.0.1:8878", "token": "current", "pid": 222}
    record = tmp_path / "server.json"
    record.write_text(json.dumps(stale))
    sent = []

    def health(url, **kwargs):
        if url == stale["url"] + "/health":
            return httpx.Response(200, json={"workspace": str(tmp_path / "other"), "pid": 333})
        return httpx.Response(200, json={"workspace": str(tmp_path), "pid": 222})

    def rediscover(root):
        record.write_text(json.dumps(fresh))
        return runtime.live_endpoint(root)

    def post(url, **kwargs):
        sent.append((url, kwargs["headers"]["Authorization"]))
        return httpx.Response(200, json={"items": []})

    monkeypatch.setattr(runtime.httpx, "get", health)
    monkeypatch.setattr(runtime.httpx, "post", post)
    monkeypatch.setattr(runtime, "ensure_daemon", rediscover)
    runtime.call(tmp_path, "list_jobs", {})
    assert sent == [(fresh["url"] + "/api/operations/list_jobs", "Bearer current")]


@pytest.mark.integration
def test_occupied_port_leaves_existing_discovery_record_intact(tmp_path):
    from chromascript.store import Store

    Store(tmp_path)
    record = tmp_path / "server.json"
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        before = json.dumps({"url": f"http://127.0.0.1:{port}", "workspace": str(tmp_path), "pid": 111, "token": "keep"})
        record.write_text(before)
        reply = CliRunner().invoke(cli.app, ["--workspace", str(tmp_path), "serve", "--port", str(port)])
    assert reply.exit_code == 1
    assert record.read_text() == before


def test_cli_workspace_precedence(tmp_path, monkeypatch):
    configured = tmp_path / "existing workspace"
    configured.mkdir()
    original = write_config(configured, future_setting={"keep": 4})
    contents = original.read_bytes()
    env = tmp_path / "environment"
    argument = tmp_path / "argument"
    checkout = tmp_path / "checkout"
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setenv("CHROMASCRIPT_WORKSPACE", str(env))
    monkeypatch.setattr(config, "source_checkout", lambda: checkout)
    monkeypatch.setattr(cli, "call", lambda workspace, name, args: {"workspace": str(workspace)})

    def workspace(*args):
        result = CliRunner().invoke(cli.app, [*args, "call", "list_jobs"])
        assert result.exit_code == 0, result.output
        return Path(json.loads(result.output)["workspace"])

    assert workspace("--workspace", str(argument)) == argument
    assert workspace() == env
    monkeypatch.delenv("CHROMASCRIPT_WORKSPACE")
    assert workspace() == configured
    assert original.read_bytes() == contents
    original.unlink()
    assert workspace() == checkout / "workspace"
    monkeypatch.setattr(config, "source_checkout", lambda: None)
    assert workspace() == tmp_path / "home/Library/Application Support/ChromaScript/workspace"
    assert not (tmp_path / "home").exists() and not checkout.exists()


@pytest.mark.parametrize("invalid", [
    b"{", b"[]", b'{"version":2,"workspace":"/a","port":8765}',
    b'{"version":true,"workspace":"/a","port":8765}', b'{"version":1,"workspace":"relative"}',
    b'{"version":1,"workspace":"/a","port":1023}', b'{"version":1,"workspace":"/a","port":65536}',
    b'{"version":1,"workspace":"/a","port":"8765"}',
])
def test_corrupt_config_warns_once_and_is_read_only(tmp_path, monkeypatch, capsys, invalid):
    path = write_config(tmp_path)
    path.write_bytes(invalid)
    monkeypatch.delenv("CHROMASCRIPT_WORKSPACE")
    monkeypatch.setattr(config, "source_checkout", lambda: tmp_path)
    assert config.resolve_workspace(None) == tmp_path / "workspace"
    lines = capsys.readouterr().err.splitlines()
    assert len(lines) == 1 and str(path) in lines[0]
    assert path.read_bytes() == invalid and list(path.parent.iterdir()) == [path]


def test_default_config_location_and_missing_file(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("CHROMASCRIPT_CONFIG")
    assert config.read_config() is None and capsys.readouterr().err == ""
    path = tmp_path / "Library/Application Support/ChromaScript/config.json"
    path.parent.mkdir(parents=True)
    for port in (1024, 65535, None):
        path.write_text(json.dumps({"version": 1, "workspace": str(tmp_path), "port": port}))
        assert config.read_config().port == port


@pytest.mark.parametrize(("matches", "configured", "expected"), [
    (True, 8877, 8877), (True, None, 8765), (False, 8877, 8765),
])
def test_daemon_spawns_securely_on_workspace_port(tmp_path, monkeypatch, matches, configured, expected):
    root = tmp_path / "data"
    root.mkdir()
    alias = tmp_path / "link"
    alias.symlink_to(root)
    write_config(alias if matches else tmp_path / "other", configured)
    commands = []
    def discovered(directory):
        if commands:
            return {"workspace": str(directory)}
        raise ChromaError("daemon_offline", "not started")

    monkeypatch.setattr(runtime, "live_endpoint", discovered)
    monkeypatch.setattr(runtime.subprocess, "Popen", lambda args, **kwargs: commands.append(args))
    assert runtime.ensure_daemon(alias)["workspace"] == str(root)
    assert commands[0][-5:] == ["--workspace", str(root), "serve", "--port", str(expected)]
    assert "--dev-browser-access" not in commands[0]


def test_call_reconnects_once_using_new_discovery_record(tmp_path, monkeypatch):
    old = {"url": "http://127.0.0.1:8877", "workspace": str(tmp_path), "token": "old", "pid": 1200}
    (tmp_path / "server.json").write_text(json.dumps(old))
    restarted = {**old, "url": "http://127.0.0.1:8878", "token": "new"}
    calls = []
    starts = []

    def restart(root):
        starts.append(root)
        return restarted

    monkeypatch.setattr(runtime.httpx, "get", lambda *a, **kw: httpx.Response(200, json=old))

    def post(url, *, headers, json, timeout, trust_env):
        assert not trust_env
        calls.append((url, headers["Authorization"]))
        if len(calls) == 1:
            raise httpx.ConnectError("offline")
        return httpx.Response(200, json={"items": []})

    monkeypatch.setattr(runtime, "ensure_daemon", restart)
    monkeypatch.setattr(runtime.httpx, "post", post)
    assert runtime.call(tmp_path, "chromascript.list_jobs", {}) == {"items": []}
    assert starts == [tmp_path]
    assert calls == [(server["url"] + "/api/operations/list_jobs", "Bearer " + server["token"])
                     for server in (old, restarted)]
    def offline(*args, **kwargs):
        raise httpx.ConnectError("offline")

    monkeypatch.setattr(runtime.httpx, "post", offline)
    with pytest.raises(httpx.ConnectError):
        runtime.call(tmp_path, "list_jobs", {})
    with pytest.raises(httpx.ConnectError):
        runtime.call(tmp_path, "list_jobs", {}, autostart=False)
    assert starts == [tmp_path, tmp_path]


@pytest.mark.parametrize("failure", [httpx.ReadTimeout, httpx.WriteError, httpx.ConnectTimeout, httpx.ReadError, None])
def test_call_does_not_replay_uncertain_requests(tmp_path, monkeypatch, failure):
    info = {"url": "http://127.0.0.1:8877", "workspace": str(tmp_path), "token": "local", "pid": 1200}
    (tmp_path / "server.json").write_text(json.dumps(info))
    monkeypatch.setattr(runtime, "ensure_daemon", lambda _: pytest.fail("unexpected daemon restart"))
    monkeypatch.setattr(runtime.httpx, "get", lambda *a, **kw: httpx.Response(200, json=info))
    requests = []

    def post(url, **kwargs):
        requests.append(url)
        if failure:
            raise failure("request outcome unknown")
        return httpx.Response(409, json={"error": {"code": "revision_conflict"}})

    monkeypatch.setattr(runtime.httpx, "post", post)
    with pytest.raises(failure or ChromaError):
        runtime.call(tmp_path, "list_jobs", {})
    assert len(requests) == 1


def test_stdio_session_recovers_after_desktop_server_exit(tmp_path, monkeypatch):
    record = tmp_path / "server.json"
    old = {"workspace": str(tmp_path), "url": "http://127.0.0.1:8877", "token": "before", "pid": 1200}
    new = {**old, "url": "http://127.0.0.1:8878", "token": "after", "pid": 1300}
    record.write_text(json.dumps(old))
    sent = []
    restarts = []

    def service(request):
        if request.url.path == "/health":
            assert "authorization" not in request.headers
            return httpx.Response(200, json=old if request.url.port == 8877 else new)
        sent.append((request.url.port, request.headers["Authorization"]))
        if len(sent) == 2:
            raise httpx.ConnectError("desktop service has exited", request=request)
        if len(sent) == 4:
            raise httpx.ReadTimeout("unknown outcome", request=request)
        return httpx.Response(200, json={"items": [], "total": 0})

    def restart(root):
        restarts.append(root)
        record.write_text(json.dumps(new))
        return new

    transport = httpx.MockTransport(service)
    client_type = httpx.AsyncClient
    monkeypatch.setattr(mcp_server.httpx, "AsyncClient", lambda **kw: client_type(transport=transport, **kw))
    monkeypatch.setattr(mcp_server, "ensure_daemon", restart)

    async def check():
        async with Client(mcp_server.create_mcp(tmp_path, autostart=True)) as client:
            for _ in range(2):
                reply = await client.call_tool("chromascript.list_jobs", {"request": {}})
                assert not reply.is_error and reply.structured_content["total"] == 0
            assert (await client.call_tool("chromascript.list_jobs", {"request": {}})).is_error

    asyncio.run(check())
    assert restarts == [tmp_path]
    assert sent == [(8877, "Bearer before")] * 2 + [(8878, "Bearer after")] * 2
