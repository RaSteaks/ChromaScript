from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def isolated_desktop(tmp_path, monkeypatch):
    # Even a CLI invocation without flags must never discover the developer's
    # desktop config/workspace.
    monkeypatch.setenv("CHROMASCRIPT_CONFIG", str(tmp_path / "desktop" / "config.json"))
    monkeypatch.setenv("CHROMASCRIPT_WORKSPACE", str(tmp_path / "cli-workspace"))


@pytest.fixture
def sdr_driver(tmp_path, monkeypatch):
    def install(driver: Path) -> None:
        # Spawning (including multiprocessing) sees the same revision files and
        # dependencies. Substitute only the browser capture driver for this test.
        source = Path(__file__).resolve().parents[1] / "frontend"
        runtime = tmp_path / "motion-runtime"
        scripts = runtime / "motion"
        scripts.mkdir(parents=True)
        for name in ("node_modules", "package.json", "package-lock.json"):
            (runtime / name).symlink_to(source / name)
        for entry in (source / "motion").iterdir():
            (scripts / entry.name).symlink_to(driver if entry.name == "sdr-runtime.mjs" else entry)
        monkeypatch.setenv("CHROMASCRIPT_MOTION_RUNTIME", str(runtime))
        monkeypatch.setenv("CHROMASCRIPT_CHROME", "/usr/bin/false")

    return install
