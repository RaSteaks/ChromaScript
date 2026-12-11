import json
import os
from http.cookies import SimpleCookie

import pytest
from fastapi.testclient import TestClient

from chromascript import desktop_session
from chromascript.api import create_app
from chromascript.desktop_session import DesktopSessions

PORT = 8877
ORIGIN = f"http://127.0.0.1:{PORT}"
COOKIE = f"chromascript_session_{PORT}"
REQUIRED = {"error": {"code": "desktop_session_required", "message": "请从 ChromaScript App 打开"}}


@pytest.fixture
def server(tmp_path, monkeypatch):
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<html>Desktop UI</html>")
    (web / "asset.js").write_text("/* local asset */")
    monkeypatch.setenv("CHROMASCRIPT_WEB_ROOT", str(web))
    root = tmp_path / "service"
    app = create_app(root, PORT)
    store = app.state.service.store
    store.file("sample.txt").write_text("media")
    store.put("artifact", "sample", {"relative_path": "sample.txt", "name": "sample.txt", "mime_type": "text/plain"})

    # TestClient buffers until disconnect. Bound the event producer while keeping
    # the real SSE response, its media cookie and all middleware in the request.
    async def one_event():
        yield "event: ready\ndata: {}\n\n"

    monkeypatch.setattr(app.state.job_events, "stream", one_event)
    with TestClient(app, base_url=ORIGIN, follow_redirects=False) as client:
        info = json.loads((root / "server.json").read_text())
        assert (root / "server.json").stat().st_mode & 0o777 == 0o600
        yield client, {"Authorization": "Bearer " + info["token"]}, info
        assert store.list("job") == []


def test_launch_code_single_use_expiry_and_session_cookie(server, monkeypatch):
    client, bearer, info = server
    now = 100.0
    monkeypatch.setattr(desktop_session, "monotonic", lambda: now)
    assert client.get("/health").json() == {
        "pid": os.getpid(), "version": "0.1.0", "workspace": info["workspace"],
        "desktop_protocol": 1, "browser_access": False, "desktop_ui": True,
    }
    assert info["desktop_protocol"] == 1 and info["pid"] == os.getpid() and info["job_events"]
    issued = client.post("/api/launch-codes", headers=bearer)
    assert issued.status_code == 201 and issued.json()["expires_in"] == 60
    code = issued.json()["code"]
    expired = client.post("/api/launch-codes", headers=bearer).json()["code"]
    now += 59.99
    launched = client.get("/launch", params={"code": code})
    assert launched.status_code == 303 and launched.headers["location"] == "/"
    assert launched.headers["cache-control"] == "no-store" and launched.headers["referrer-policy"] == "no-referrer"
    cookie = SimpleCookie(launched.headers["set-cookie"])[COOKIE]
    assert len(code) == len(cookie.value) == 43 and cookie.value != code
    assert cookie["httponly"] and cookie["samesite"].lower() == "strict" and cookie["path"] == "/"
    assert not any(cookie[key] for key in ("max-age", "expires", "secure", "domain"))
    now = 160
    for value in (code, expired, "invalid", ""):
        response = client.get("/launch", params={"code": value})
        assert response.status_code == 403 and "启动链接已失效，请回到 App 重新打开窗口" in response.text
        assert "set-cookie" not in response.headers
    assert client.get("/").text == "<html>Desktop UI</html>"


@pytest.mark.parametrize("origin", [ORIGIN, "https://example.invalid", "null", ""])
def test_native_launch_code_requires_originless_bearer(server, origin):
    client, bearer, info = server
    assert client.post("/api/launch-codes", headers={**bearer, "Origin": origin}).status_code == 403
    for authorization in ("", info["token"], "Bearer invalid"):
        assert client.post("/api/launch-codes", headers={"Authorization": authorization}).status_code == 401
    code = client.post("/api/launch-codes", headers=bearer).json()["code"]
    client.get("/launch", params={"code": code})
    client.get("/api/session")
    assert client.post("/api/launch-codes").status_code == 401


def test_headless_service_reports_missing_editor_before_admission(tmp_path, monkeypatch):
    monkeypatch.setattr("chromascript.api.web_root", lambda: None)
    with TestClient(create_app(tmp_path, PORT, browser_access=True), base_url=ORIGIN) as client:
        assert client.get("/health").json()["desktop_ui"] is False
        assert client.get("/").json()["message"] == "Build frontend or use MCP/CLI"


def test_refusal_page_and_catalogue_admission(server):
    client, bearer, info = server
    client.cookies.set(f"chromascript_{PORT}", info["token"])
    client.cookies.set(f"chromascript_session_{PORT + 1}", "foreign-session")
    for headers in ({}, bearer):
        for url in ("/", "/asset.js", "/docs"):
            response = client.get(url, headers=headers)
            assert response.status_code == 403
            assert response.headers["content-type"] == "text/html; charset=utf-8"
            for part in ('lang="zh-CN"', 'name="color-scheme" content="dark"', "#1C1C1C",
                         "#F3F3F2", "#C8C8C8", "PingFang SC", "请从 ChromaScript App 打开",
                         "这个本地服务只接受 ChromaScript 桌面 App 的窗口。命令行和 MCP 不受影响。"):
                assert part in response.text
            assert "已失效" not in response.text
        for url in ("/api/session", "/api/operations"):
            response = client.get(url, headers=headers)
            assert response.status_code == 401 and response.json() == REQUIRED
    code = client.post("/api/launch-codes", headers=bearer).json()["code"]
    assert client.get("/launch", params={"code": code}).status_code == 303
    assert client.get("/api/session").json()["token"] == info["token"]
    assert client.get("/api/operations").json()["operations"] and client.get("/asset.js").status_code == 200


def test_native_transports_and_media_keep_their_credentials(server):
    client, bearer, info = server
    urls = ("/api/artifacts/sample", "/api/job-events")
    rpc = {"jsonrpc": "2.0", "method": "ping", "id": 1}
    accept = {"Accept": "application/json, text/event-stream"}
    op = "/api/operations/list_jobs"
    # The media credential alone must not re-admit a web window after a restart.
    client.cookies.set(f"chromascript_{PORT}", info["token"])
    for response in [*(client.get(url) for url in urls), client.post(op, json={}),
                     client.post("/mcp/", headers=accept, json=rpc)]:
        assert response.status_code == 401 and response.json() == REQUIRED
    assert client.post(op, headers={"Authorization": info["token"]}, json={}).json() == REQUIRED
    assert client.post(op, headers=bearer, json={}).json()["items"] == []
    assert client.get(urls[0], headers=bearer).text == "media"
    assert "event: ready" in client.get(urls[1], headers=bearer).text
    assert client.post("/mcp/", headers={**accept, **bearer}, json=rpc).status_code == 200
    assert client.post(urls[1], headers=bearer, json={"job_id": "absent"}).status_code == 400

    client.cookies.clear()
    code = client.post("/api/launch-codes", headers=bearer).json()["code"]
    client.get("/launch", params={"code": code})
    for response in [*(client.get(url) for url in urls), client.post(op, json={}),
                     client.post("/mcp/", headers=accept, json=rpc)]:
        assert response.status_code == 401 and response.json()["error"]["code"] == "authentication"
    client.get("/api/session")
    assert client.get(urls[0]).text == "media" and "event: ready" in client.get(urls[1]).text
    assert client.post(op, json={}).status_code == 401
    assert client.post(urls[1], json={}).status_code == 401
    assert client.post(op, headers=bearer, json={}).status_code == 200
    assert client.get(urls[0], headers={"Origin": "https://example.invalid"}).status_code == 403


def test_launch_code_limit_and_active_window_lru():
    sessions = DesktopSessions()
    codes = [sessions.issue() for _ in range(17)]
    assert sessions.redeem(codes[0]) is None
    active = [sessions.redeem(code) for code in codes[1:]]
    active.extend(sessions.redeem(sessions.issue()) for _ in range(48))
    assert all(active) and sessions.accepts(active[0])
    newest = sessions.redeem(sessions.issue())
    assert sessions.accepts(newest) and sessions.accepts(active[0])
    assert not sessions.accepts(active[1])


def test_dev_browser_access_preserves_browser_bootstrap(tmp_path):
    with TestClient(create_app(tmp_path, PORT, browser_access=True), base_url=ORIGIN) as client:
        assert client.get("/health").json()["browser_access"] is True
        assert client.get("/").status_code == 200 and client.get("/api/operations").status_code == 200
        token = client.get("/api/session").json()["token"]
        assert COOKIE not in client.cookies and client.cookies[f"chromascript_{PORT}"] == token
        assert client.post("/api/operations/list_jobs", json={}).status_code == 401
        assert client.post("/api/launch-codes", headers={"Authorization": "Bearer " + token, "Origin": ORIGIN}).status_code == 403
