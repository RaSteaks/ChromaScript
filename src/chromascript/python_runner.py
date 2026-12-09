"""Standalone -I child. Only the numerical runtime and frozen source enter this process."""

import builtins
import importlib
import json
import sys
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any

import numpy as np


def offline(event: str, args: tuple[object, ...]) -> None:
    # Catch ordinary network and external-program use, including calls made by
    # libraries. CPython audit hooks do not isolate hostile native code.
    if (
        event.startswith(("socket.", "subprocess.", "os.exec", "os.spawn", "os.posix_spawn"))
        or event == "os.system"
    ):
        raise PermissionError("Python 动画仅支持离线计算，不能连接网络或启动外部程序。")


def main() -> None:
    # The dependency allowlist applies to authored modules only. NumPy and Pillow
    # still import their own standard-library and native runtime dependencies.
    root = Path.cwd()
    modules = list(root.rglob("*.py"))
    files = {str(path) for path in modules}
    allowed = {
        "numpy",
        "PIL",
        *(path.relative_to(root).parts[0].removesuffix(".py") for path in modules),
    }
    original_import = builtins.__import__

    def scene_import(
        name: str, globals: Any = None, locals: Any = None, fromlist: Any = (), level: int = 0
    ) -> Any:
        if (
            not level
            and sys._getframe(1).f_code.co_filename in files
            and name.split(".")[0] not in allowed
        ):
            raise ImportError("Python 动画只支持导入 numpy、PIL 或修订中的模块。")
        return original_import(name, globals, locals, fromlist, level)

    builtins.__import__ = scene_import
    # -I ignores PYTHONPATH, user site and automatic CWD insertion.

    sys.addaudithook(offline)
    sys.path.insert(0, str(root))
    with redirect_stdout(sys.stderr):
        render = importlib.import_module("Animation").render
    for line in sys.stdin:
        frame, numerator, denominator, width, height = json.loads(line)
        with redirect_stdout(sys.stderr):
            pixels = render(frame * denominator / numerator, frame, width, height)
        if not isinstance(pixels, np.ndarray) or pixels.dtype != np.float32:
            raise ValueError("render 必须返回 numpy.ndarray，dtype 必须为 float32。")
        if pixels.shape not in ((height, width, 3), (height, width, 4)):
            raise ValueError(
                f"render 形状必须为 ({height}, {width}, 3 或 4)，实际为 {pixels.shape}。"
            )
        if not np.isfinite(pixels).all():
            raise ValueError("render 含 NaN 或无穷大。")
        rgba = np.ones((height, width, 4), dtype="<f4")
        rgba[::-1, :, : pixels.shape[-1]] = pixels
        alpha = rgba[..., 3:4]
        if np.any((alpha < 0) | (alpha > 1)):
            raise ValueError("render Alpha 必须在 0..1 之间。")
        # Match the shared bottom-up, associated RGBA32F transport before filtering.
        rgba[..., :3] *= alpha
        rgba.tofile("frame.f32")
        print(frame, flush=True)


if __name__ == "__main__":
    main()
