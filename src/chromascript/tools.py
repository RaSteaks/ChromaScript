"""Locate offline tools for both the relocatable macOS app and a source checkout."""

import os
import shutil
import sys
from pathlib import Path
from typing import Literal, TypedDict

from .errors import ChromaError

_BUNDLED = {
    "ffmpeg": "ffmpeg/bin/ffmpeg",
    "ffprobe": "ffmpeg/bin/ffprobe",
    "node": "node/bin/node",
    "chrome": "chrome/chrome-headless-shell",
    "fluidsynth": "fluidsynth/bin/fluidsynth",
    "motion_runtime": "motion",
    "web_root": "web",
}
_SOURCE_DIRS = {"motion_runtime": "frontend", "web_root": "frontend/dist"}


class ToolLocation(TypedDict):
    path: str | None
    source: Literal["env", "bundled", "path", "missing"]


def source_checkout() -> Path | None:
    # Anchor to the installed module, never the caller's current project.
    root = Path(__file__).resolve().parents[2]
    return root if (root / "pyproject.toml").is_file() else None


def _resources() -> Path | None:
    value = os.environ.get("CHROMASCRIPT_RESOURCES")
    if value is not None:
        if value and (root := Path(os.path.expanduser(value))).is_dir():
            return root.resolve()
        raise ChromaError("tool_override_invalid", "CHROMASCRIPT_RESOURCES needs a runtime directory", path=value)
    prefix = Path(sys.prefix).resolve()
    for directory in (prefix, *prefix.parents):
        if (directory.name, directory.parent.name, directory.parent.parent.name) == ("python", "runtime", "Resources"):
            return directory.parent
    return None


def _usable(name: str, path: Path, *, checkout: bool = False) -> bool:
    if name == "web_root":
        return (path / "index.html").is_file()
    if name == "motion_runtime":
        # Source checkouts can still report missing npm dependencies before install.
        scripts = ("package.json", "motion/runtime.mjs", "motion/sdr-runtime.mjs")
        return all((path / file).is_file() for file in scripts) and (checkout or (path / "node_modules").is_dir())
    return path.is_file() and os.access(path, os.X_OK)


def _locate(name: str) -> ToolLocation:
    relative = _BUNDLED[name]
    variable = f"CHROMASCRIPT_{name.upper()}"
    value = os.environ.get(variable)
    if value is not None:
        if value and _usable(name, path := Path(os.path.expanduser(value))):
            return {"path": str(path.resolve()), "source": "env"}
        # Falling back would render or verify with a different binary than requested.
        raise ChromaError("tool_override_invalid", f"Invalid {variable} override", path=value)
    root = _resources()
    if root is not None and _usable(name, path := root / relative):
        return {"path": str(path.resolve()), "source": "bundled"}

    if name in _SOURCE_DIRS:
        checkout = source_checkout()
        if checkout is not None and _usable(name, path := checkout / _SOURCE_DIRS[name], checkout=True):
            return {"path": str(path.resolve()), "source": "path"}
    else:
        candidates = (name,) if name != "chrome" else (
            "chrome-headless-shell", "chromium", "google-chrome", "chrome",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        )
        for candidate in candidates:
            if executable := shutil.which(candidate):
                return {"path": str(Path(executable).resolve()), "source": "path"}
    return {"path": None, "source": "missing"}


def tool_path(name: str) -> str | None:
    return _locate(name)["path"]


def require_tool(name: str, code: str | None = None, message: str | None = None) -> str:
    path = tool_path(name)
    if path is None:
        raise ChromaError(code or f"{name}_unavailable", message or f"Local {name} is required")
    return path


def motion_runtime_root() -> Path:
    return Path(require_tool("motion_runtime", "motion_unavailable", "找不到本地动画运行时。"))


def motion_command(root: Path, script: str | Path, mode: str) -> list[str]:
    return [require_tool("node"), str(root / "motion" / script), mode]


def web_root() -> Path | None:
    directory = tool_path("web_root")
    return Path(directory) if directory is not None else None


def tool_report() -> dict[str, ToolLocation]:
    return {name: _locate(name) for name in _BUNDLED}
