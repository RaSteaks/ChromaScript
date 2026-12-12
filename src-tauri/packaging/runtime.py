"""Assemble and verify the relocatable macOS arm64 runtime. Invoked by build-runtime.sh."""

import fcntl
import hashlib
import json
import os
import platform
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
BUILD = ROOT / "build"
CACHE = BUILD / "cache"
FRONTEND = ROOT / "frontend"
COMPONENTS = json.loads((HERE / "components.json").read_text())
WHEELS = json.loads((HERE / "python-wheels.json").read_text())


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def digest(path, algorithm="sha256"):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, algorithm).hexdigest()


def download(spec):
    path = CACHE / spec["filename"]
    if not path.is_file() or digest(path) != spec["sha256"]:
        with tempfile.NamedTemporaryFile(dir=CACHE, delete=False) as tmp:
            part = Path(tmp.name)
        try:
            run(
                "curl",
                "--fail",
                "--location",
                "--silent",
                "--show-error",
                "--retry",
                "3",
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "-o",
                part,
                spec["url"],
            )
            if digest(part) != spec["sha256"]:
                raise ValueError(f"SHA-256 mismatch: {spec['filename']}")
            part.replace(path)
        finally:
            part.unlink(missing_ok=True)
    return path


def motion(runtime, temp):
    lock = json.loads((FRONTEND / "package-lock.json").read_text())
    package = json.loads((FRONTEND / "package.json").read_text())
    stage = temp / "npm"
    stage.mkdir()
    # WebView libraries already live in the built web assets. Let npm's own resolver
    # prune their subtrees from the frontend lock offline, keeping shared dependencies.
    # source-modules.mjs needs TypeScript while parsing user animations in production.
    roots = (
        "@react-three/fiber",
        "@remotion/bundler",
        "@remotion/player",
        "@remotion/renderer",
        "@remotion/three",
        "esbuild",
        "react",
        "react-dom",
        "remotion",
        "three",
        "typescript",
    )
    for meta in (package, lock["packages"][""]):
        deps = {**meta.pop("devDependencies", {}), **meta["dependencies"]}
        meta["dependencies"] = {name: deps[name] for name in roots}
    (stage / "package.json").write_text(json.dumps(package))
    (stage / "package-lock.json").write_text(json.dumps(lock))
    env = dict(os.environ, PATH=f"{runtime / 'node/bin'}:{os.environ['PATH']}")
    run(
        "npm",
        "install",
        "--package-lock-only",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--cache",
        CACHE / "npm",
        cwd=stage,
        env=env,
    )
    lock = json.loads((stage / "package-lock.json").read_text())
    candidates = [
        meta
        for name, meta in lock["packages"].items()
        if name
        and not meta.get("dev")
        and "darwin" in meta.get("os", ["darwin"])
        and "arm64" in meta.get("cpu", ["arm64"])
    ]
    pinned = json.loads((HERE / "npm-sha256.json").read_text())

    def fetch(meta):
        url = meta["resolved"]
        sha = pinned[url]
        path = download({"filename": sha + ".tgz", "url": url, "sha256": sha})
        # npm ci also verifies the independent integrity pin from the frontend lock.
        meta["resolved"] = "file:" + os.path.relpath(path, stage)
        return {"url": url, "sha256": sha, "integrity": meta["integrity"]}

    with ThreadPoolExecutor(max_workers=8) as pool:
        packages = list(pool.map(fetch, candidates))
    (stage / "package-lock.json").write_text(json.dumps(lock))
    run(
        "npm",
        "ci",
        "--omit=dev",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--cache",
        CACHE / "npm",
        cwd=stage,
        env=env,
    )
    dest = runtime / "motion"
    dest.mkdir()
    (stage / "node_modules").rename(dest / "node_modules")
    shutil.copytree(FRONTEND / "motion", dest / "motion", ignore=shutil.ignore_patterns(".DS_Store"))
    for name in ("package.json", "package-lock.json"):
        shutil.copyfile(FRONTEND / name, dest / name)
    run(
        runtime / "node/bin/node",
        "--input-type=module",
        "-e",
        "for (const p of ['typescript','three','esbuild','@remotion/bundler','@remotion/renderer']) await import(p);",
        cwd=dest,
    )
    renderer = dest / "node_modules/@remotion/renderer"
    chrome_version = subprocess.check_output(
        [
            runtime / "node/bin/node",
            "-p",
            "require('./dist/browser/get-chrome-download-url.js').TESTED_VERSION",
        ],
        cwd=renderer,
        text=True,
    ).strip()
    if chrome_version != COMPONENTS["chrome"]["version"]:
        raise ValueError(
            f"Remotion expects Chrome {chrome_version}; update the pinned arm64 archive"
        )
    return {
        "versions": {name: lock["packages"][f"node_modules/{name}"]["version"] for name in roots},
        "packages": packages,
    }


def python(runtime, temp):
    locked = [
        line.strip()
        for line in (ROOT / "requirements.lock").read_text().splitlines()
        if line.strip() and not line.startswith("#")
    ]
    if [wheel["requirement"] for wheel in WHEELS[:-2]] != locked:
        raise ValueError("requirements.lock changed: refresh the arm64 wheel hashes")
    with ThreadPoolExecutor(max_workers=8) as pool:
        wheels = list(pool.map(download, WHEELS))
    exe = runtime / "python/bin/python3"
    pip = (exe, "-I", "-m", "pip", "--disable-pip-version-check", "--isolated")
    run(*pip, "install", "--no-index", "--no-deps", "--no-compile", *wheels, cwd=temp)
    # Build a wheel from a local copy. setuptools must not write egg-info to the shared checkout.
    project = temp / "project"
    project.mkdir()
    shutil.copyfile(ROOT / "pyproject.toml", project / "pyproject.toml")
    shutil.copyfile(ROOT / "LICENSE", project / "LICENSE")
    shutil.copytree(
        ROOT / "src/chromascript",
        project / "src/chromascript",
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
    )
    run(
        *pip,
        "wheel",
        "--no-deps",
        "--no-index",
        "--no-build-isolation",
        "-w",
        temp,
        project,
        cwd=temp,
    )
    (wheel,) = temp.glob("chromascript-*.whl")
    run(*pip, "install", "--no-index", "--no-deps", "--no-compile", wheel, cwd=temp)
    run(*pip, "check", cwd=temp)
    run(
        exe,
        "-I",
        "-m",
        "compileall",
        "-q",
        "-f",
        "--invalidation-mode",
        "checked-hash",
        "-s",
        runtime,
        "-p",
        "runtime",
        runtime / "python/lib/python3.12",
        cwd=temp,
    )
    # The console entry point generated by pip contains an absolute build-time shebang.
    alias = runtime / "python/bin/chromascript"
    alias.unlink()
    alias.symlink_to("../../bin/chromascript")
    return {"wheel": wheel.name, "sha256": digest(wheel)}


def encoders(runtime, temp):
    ffmpeg, probe = (runtime / "ffmpeg/bin" / name for name in ("ffmpeg", "ffprobe"))
    results = []
    cases = [
        ("libx264", "h264", "yuv420p", "mp4", []),
        ("libx265", "hevc", "yuv420p", "mp4", []),
        ("libx265", "hevc", "yuv420p10le", "mp4", []),
        ("prores_ks", "prores", "yuv422p10le", "mov", ["-profile:v", "3"]),
        ("h264_videotoolbox", "h264", "yuv420p", "mp4", ["-allow_sw", "0"]),
        ("hevc_videotoolbox", "hevc", "yuv420p", "mp4", ["-allow_sw", "0"]),
        (
            "hevc_videotoolbox",
            "hevc",
            "yuv420p10le",
            "mp4",
            ["-allow_sw", "0", "-profile:v", "main10"],
        ),
    ]
    for encoder, codec, pix_fmt, container, extra in cases:
        path = temp / f"{encoder}-{pix_fmt}.{container}"
        # The CPU delivery path supplies RGB to zscale. A codec-only test on YUV
        # would pass on builds that cannot encode the application's own frames.
        conversion = (
            "format=gbrp16le,zscale=matrixin=gbr:matrix=709:"
            f"rangein=full:range=limited:dither=error_diffusion,format={pix_fmt}"
        )
        input_format = pix_fmt
        if encoder == "hevc_videotoolbox" and pix_fmt == "yuv420p10le":
            input_format = "p010le"
            conversion += ",format=p010le"
        run(
            ffmpeg,
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=128x96:rate=24",
            "-vf",
            conversion,
            "-frames:v",
            "4",
            "-c:v",
            encoder,
            "-pix_fmt",
            input_format,
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-color_range",
            "tv",
            *extra,
            path,
        )
        data = json.loads(
            subprocess.check_output(
                [
                    probe,
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_streams",
                    "-show_frames",
                    "-show_entries",
                    "stream=codec_name,profile,pix_fmt,width,height,avg_frame_rate,bits_per_raw_sample,color_range,color_space,color_primaries,color_transfer:frame=width,height,pix_fmt",
                    "-of",
                    "json",
                    path,
                ]
            )
        )
        (stream,) = data["streams"]
        frames = data["frames"]
        if (
            len(frames) != 4
            or stream["codec_name"] != codec
            or stream["pix_fmt"] != pix_fmt
            or any((f["width"], f["height"], f["pix_fmt"]) != (128, 96, pix_fmt) for f in frames)
        ):
            raise ValueError(f"{encoder}: unexpected decoded stream or frames: {data}")
        results.append(
            {
                "encoder": encoder,
                "container": container,
                "decoded_frames": len(frames),
                "encoder_options": extra,
                "filter": conversion,
                "encoder_input": input_format,
                "stream": stream,
            }
        )
    return results


def smoke(runtime, temp):
    work = temp / "workspace"
    work.mkdir()
    config = temp / "config.json"
    config.write_text(json.dumps({"version": 1, "workspace": str(work), "port": 8878}))
    # A clean PATH exercises the tools available to a Finder-launched App on a fresh Mac.
    env = {k: v for k, v in os.environ.items() if not k.startswith("CHROMASCRIPT_")}
    env.update(
        CHROMASCRIPT_CONFIG=str(config),
        CHROMASCRIPT_LOG_DIR=str(temp / "logs"),
        CHROMASCRIPT_WORKSPACE=str(work),
        PATH="/usr/bin:/bin:/usr/sbin:/sbin",
    )
    launcher = runtime / "bin/chromascript"
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 8878))
    # Start this daemon explicitly: an older CLI may otherwise probe its default port.
    with (
        (temp / "server.log").open("w") as log,
        subprocess.Popen(
            [launcher, "--workspace", work, "serve", "--port", "8878"],
            cwd=temp,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,
        ) as proc,
    ):
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            for _ in range(150):
                if proc.poll() is not None:
                    raise RuntimeError((temp / "server.log").read_text()[-2400:])
                try:
                    with opener.open("http://127.0.0.1:8878/health", timeout=0.8) as response:
                        health = json.load(response)
                    server = json.loads((work / "server.json").read_text())
                    if health["workspace"] == str(work) and server["pid"] == proc.pid:
                        break
                except (OSError, ValueError):
                    pass
                time.sleep(0.2)
            else:
                raise TimeoutError("isolated packaged daemon did not start")

            def call(name):
                return json.loads(
                    subprocess.check_output(
                        [launcher, "--workspace", work, "call", name], cwd=temp, env=env, timeout=75
                    )
                )

            environment, jobs = call("check_environment"), call("list_jobs")
            if environment["workspace"] != str(work) or jobs["total"] != 0:
                raise RuntimeError("unexpected workspace or jobs in runtime smoke")
            sources = {k: v["source"] for k, v in environment.get("tools", {}).items()}
            if sources and any(
                sources.get(k) != "bundled"
                for k in ("ffmpeg", "ffprobe", "node", "chrome", "web_root", "motion_runtime")
            ):
                raise RuntimeError(f"portable tool discovery failed: {sources}")
            (BUILD / "runtime-smoke-jobs.json").write_text(json.dumps(jobs, indent=2) + "\n")
            return {
                "operation": "check_environment",
                "python": environment["python"],
                "tools": sources,
                "jobs": 0,
            }
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def main():
    if (platform.system(), platform.machine()) != ("Darwin", "arm64"):
        raise SystemExit("build-runtime requires an Apple Silicon Mac")
    CACHE.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="runtime-", dir=BUILD) as scratch:
        temp = Path(scratch)
        runtime = temp / "runtime"
        runtime.mkdir()
        with ThreadPoolExecutor(max_workers=5) as pool:
            assets = dict(zip(COMPONENTS, pool.map(download, COMPONENTS.values()), strict=True))
        run("tar", "-xzf", assets["python"], "-C", runtime)
        run("tar", "-xzf", assets["node"], "-C", temp)
        node = temp / f"node-v{COMPONENTS['node']['version']}-darwin-arm64"
        (runtime / "node/bin").mkdir(parents=True)
        shutil.copy2(node / "bin/node", runtime / "node/bin/node")
        run("unzip", "-q", assets["chrome"], "-d", temp)
        (temp / "chrome-headless-shell-mac-arm64").rename(runtime / "chrome")
        (runtime / "ffmpeg/bin").mkdir(parents=True)
        for key in ("ffmpeg", "ffprobe"):
            binary = runtime / "ffmpeg/bin" / key
            with (
                zipfile.ZipFile(assets[key]) as archive,
                archive.open(key) as source,
                binary.open("wb") as out,
            ):
                shutil.copyfileobj(source, out)
            binary.chmod(0o755)
            libs = subprocess.check_output(["otool", "-L", binary], text=True).splitlines()[1:]
            if any(not line.strip().startswith(("/System/Library/", "/usr/lib/")) for line in libs):
                raise ValueError(f"{key} has non-system dynamic library dependencies")
        for path in (
            "python/bin/python3",
            "node/bin/node",
            "chrome/chrome-headless-shell",
            "ffmpeg/bin/ffmpeg",
            "ffmpeg/bin/ffprobe",
        ):
            run("lipo", runtime / path, "-verify_arch", "arm64")
        (runtime / "bin").mkdir()
        shutil.copy2(HERE / "chromascript", runtime / "bin/chromascript")
        licenses = runtime / "licenses"
        licenses.mkdir()
        shutil.copyfile(HERE / "ffmpeg-source.txt", licenses / "FFmpeg-SOURCE.txt")
        for name in ("FFmpeg-COPYING.GPLv2", "FFmpeg-COPYING.GPLv3"):
            shutil.copyfile(HERE / name, licenses / name)
        shutil.copyfile(ROOT / "LICENSE", licenses / "ChromaScript-AGPL-3.0.txt")
        shutil.copyfile(node / "LICENSE", licenses / "Node-LICENSE")
        shutil.copyfile(runtime / "chrome/LICENSE.headless_shell", licenses / "Chromium-LICENSE")
        shutil.copyfile(runtime / "python/lib/python3.12/LICENSE.txt", licenses / "Python-LICENSE")
        manifest = {
            "target": "aarch64-apple-darwin",
            "components": COMPONENTS,
            "wheels": WHEELS,
            "verification_host": {
                "macos": platform.mac_ver()[0],
                "model": subprocess.check_output(
                    ["/usr/sbin/sysctl", "-n", "hw.model"], text=True
                ).strip(),
            },
        }
        manifest["ffmpeg_binaries"] = {
            key: digest(runtime / "ffmpeg/bin" / key) for key in ("ffmpeg", "ffprobe")
        }
        manifest["chromascript"] = python(runtime, temp)
        manifest["npm"] = motion(runtime, temp)
        shutil.copytree(FRONTEND / "dist", runtime / "web", ignore=shutil.ignore_patterns(".DS_Store"))
        manifest["encoders"] = encoders(runtime, temp)
        manifest["smoke"] = smoke(runtime, temp)
        # Report unpacked component sizes without following the Python/npm
        # symlinks or conflating their targets with the compressed disk image.
        manifest["component_bytes"] = {
            part.name: sum(
                file.stat().st_size for file in part.rglob("*")
                if not file.is_symlink() and file.is_file()
            )
            for part in runtime.iterdir() if part.is_dir() and not part.is_symlink()
        }
        (runtime / "MANIFEST.json").write_text(
            json.dumps(manifest, indent=2, ensure_ascii=False) + "\n"
        )
        # Publish only a verified tree. An unsuccessful build leaves the previous runtime usable.
        target = BUILD / "runtime"
        if target.exists():
            target.rename(temp / "previous")
        try:
            runtime.rename(target)
        except OSError:
            if (temp / "previous").exists() and not target.exists():
                (temp / "previous").rename(target)
            raise
        print(target)


if __name__ == "__main__":
    CACHE.mkdir(parents=True, exist_ok=True)
    # Concurrent builds share a download cache, one smoke port, and one published directory.
    with (CACHE / "build-runtime.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        main()
