"""Revision-owned Python modules and seekable local float rendering."""

from __future__ import annotations

import ast
import json
import os
import selectors
import subprocess
import sys
import tempfile
from collections.abc import Callable, Generator
from pathlib import Path
from time import monotonic
from typing import TYPE_CHECKING, Any

import numpy as np
import PIL

from .errors import ChromaError

if TYPE_CHECKING:
    from .motion import MotionSpec
    from .motion_timing import MotionTimePlan

FRAME_TIMEOUT = 30
TEMPLATE = """import numpy as np


def render(t: float, frame: int, width: int, height: int) -> np.ndarray:
    x = np.linspace(0, 1, width, dtype=np.float32)
    pixels = np.zeros((height, width, 3), dtype=np.float32)
    pixels[..., 0] = 3 * np.exp(-24 * (x - 0.5 - 0.2 * np.sin(t)) ** 2)
    pixels[..., 2] = x
    return pixels
"""


def validate_python(code: str, files: dict[str, str]) -> None:
    local = {path.split("/")[0].split(".")[0] for path in files}
    if {name.casefold() for name in local} & {
        "numpy",
        "pil",
        "animation",
        *sys.stdlib_module_names,
    }:
        raise ValueError("Python 分章不能遮蔽运行库或入口。")
    allowed = {"numpy", "PIL", *local}
    for name, source in {"Animation.py": code, **files}.items():
        try:
            tree = ast.parse(source, filename=name)
            compile(tree, name, "exec")
        except (SyntaxError, ValueError) as exc:
            raise ValueError(f"Python 源码语法错误：{exc}") from exc
        for node in ast.walk(tree):
            imports = []
            if isinstance(node, ast.Import):
                imports = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom) and not node.level and node.module:
                imports = [node.module]
            if any(path.split(".")[0] not in allowed for path in imports):
                raise ValueError(f"{name} 只支持导入 numpy、PIL 或修订中的 Python 模块。")
        if name == "Animation.py":
            entry = next(
                (
                    n
                    for n in reversed(tree.body)
                    if isinstance(n, ast.FunctionDef) and n.name == "render"
                ),
                None,
            )
            if (
                entry is None
                or [a.arg for a in entry.args.posonlyargs + entry.args.args]
                != ["t", "frame", "width", "height"]
                or entry.args.kwonlyargs
                or entry.args.kwarg
                or entry.args.vararg
            ):
                raise ValueError("Python 入口必须定义 render(t, frame, width, height)。")


def python_identity() -> dict[str, Any]:
    return {
        "engine": "python-float-v1",
        "python": sys.version,
        "numpy": np.__version__,
        "pillow": PIL.__version__,
    }


def iter_python_frames(
    spec: MotionSpec,
    directory: Path,
    indices: list[int],
    max_dimension: int | None,
    expected: dict[str, Any] | None,
    render_scale: int,
    cancelled: Callable[[], bool] | None,
    on_process: Callable[[subprocess.Popen[Any]], None] | None,
    time_plan: MotionTimePlan | None,
) -> Generator[tuple[int, Path], None, None]:
    identity = python_identity()
    if expected is not None and expected != identity:
        raise ChromaError("runtime_changed", "Python 运行环境已改变，请重新提交。")
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "gpu.json").write_text(json.dumps(identity))
    scale = min(1, max_dimension / max(spec.width, spec.height)) if max_dimension else 1
    width = max(1, int(spec.width * scale + 0.5)) * render_scale
    height = max(1, int(spec.height * scale + 0.5)) * render_scale
    with tempfile.TemporaryDirectory(dir=directory) as temporary:
        source = Path(temporary).resolve()
        for name, contents in {"Animation.py": spec.code, **spec.files}.items():
            path = source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(contents, encoding="utf-8")
        with (
            (source / "renderer.log").open("w+b") as log,
            subprocess.Popen(
                [
                    sys.executable,
                    "-I",
                    "-B",
                    str(Path(__file__).with_name("python_runner.py").resolve()),
                ],
                cwd=source,
                env={"LANG": "en_US.UTF-8", "PATH": os.defpath},
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=log,
                text=True,
            ) as child,
            selectors.DefaultSelector() as selector,
        ):
            try:
                if on_process:
                    on_process(child)
                assert child.stdout and child.stdin
                selector.register(child.stdout, selectors.EVENT_READ)
                for index in indices:
                    # Integer division holds the preceding source frame even at NTSC rates.
                    frame = (
                        index
                        if time_plan is None
                        else min(
                            spec.frames - 1,
                            (
                                index
                                * time_plan.fps.denominator
                                * spec.fps.numerator
                                // (time_plan.fps.numerator * spec.fps.denominator)
                            ),
                        )
                    )
                    child.stdin.write(
                        json.dumps([frame, spec.fps.numerator, spec.fps.denominator, width, height])
                        + "\n"
                    )
                    child.stdin.flush()
                    deadline = monotonic() + FRAME_TIMEOUT
                    while not selector.select(0.1):
                        if cancelled and cancelled():
                            raise ChromaError("cancelled", "Python 渲染已取消。")
                        if monotonic() >= deadline:
                            raise ChromaError(
                                "motion_timeout",
                                f"Python 第 {frame} 帧渲染超过 {FRAME_TIMEOUT} 秒。",
                            )
                    if child.stdout.readline().strip() != str(frame):
                        log.seek(max(0, log.seek(0, 2) - 3000))
                        raise ChromaError(
                            "motion_frame",
                            f"Python 第 {frame} 帧失败：{log.read().decode(errors='replace')}",
                        )
                    yield index, source / "frame.f32"
            finally:
                if child.poll() is None:
                    child.kill()
