"""Process-local admission for desktop windows on a shared loopback origin."""

import hashlib
import secrets
from collections import OrderedDict
from time import monotonic

from fastapi.responses import HTMLResponse

TITLE = "请从 ChromaScript App 打开"
LAUNCH_HEADERS = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
CODE_LIFETIME = 60


class DesktopSessions:
    """Only async handlers on the app's event loop touch these bounded tables."""

    def __init__(self) -> None:
        self._codes: OrderedDict[bytes, float] = OrderedDict()
        self._sessions: OrderedDict[str, None] = OrderedDict()

    def issue(self) -> str:
        code = secrets.token_urlsafe(32)
        # Insertion order is also expiry order: expired codes are always evicted first.
        self._codes[hashlib.sha256(code.encode()).digest()] = monotonic() + CODE_LIFETIME
        if len(self._codes) > 16:
            self._codes.popitem(last=False)
        return code

    def redeem(self, code: str) -> str | None:
        # Consume the hash before returning. No await separates lookup and removal.
        expiry = self._codes.pop(hashlib.sha256(code.encode()).digest(), None)
        if expiry is None or expiry <= monotonic():
            return None
        session = secrets.token_urlsafe(32)
        self._sessions[session] = None
        if len(self._sessions) > 64:
            self._sessions.popitem(last=False)
        return session

    def accepts(self, session: str) -> bool:
        if session not in self._sessions:
            return False
        self._sessions.move_to_end(session)
        return True


def refused_page(*, expired: bool = False) -> HTMLResponse:
    subtitle = "<p>启动链接已失效，请回到 App 重新打开窗口</p>" if expired else ""
    return HTMLResponse(
        f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="color-scheme" content="dark"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{TITLE}</title><style>
body {{ margin:0; min-height:100vh; display:grid; place-items:center; background:#1C1C1C;
color:#F3F3F2; font:12px/1.6 "PingFang SC",system-ui,sans-serif }}
main {{ padding:24px }} h1 {{ font-size:18px }} p {{ color:#C8C8C8 }}
</style></head><body><main><h1>{TITLE}</h1>{subtitle}
<p>这个本地服务只接受 ChromaScript 桌面 App 的窗口。命令行和 MCP 不受影响。</p>
</main></body></html>""", status_code=403, headers=LAUNCH_HEADERS,
    )
