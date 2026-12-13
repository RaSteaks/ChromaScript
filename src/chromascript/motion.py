"""Revision-safe Three.js float scenes with ACEScg masters and separate display views."""

from __future__ import annotations

import hashlib
import json
import platform
import subprocess
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import psutil
from pydantic import Field, StrictBool, StrictInt, ValidationError, field_validator, model_validator

from .audio import freeze_audio
from .color import color_info, output_metadata, video_tag_issue
from .encoding import available_encoders
from .errors import ChromaError
from .exports import DESTINATION_LAYOUT, bundle_name, volume_identity
from .exports import export_directory as resolve_export_directory
from .models import ColorPipeline, DeliveryPreset, Job, Model, MotionRate, MotionRenderSettings
from .motion_assets import MAX_ASSET_BYTES, describe_gltf, import_gltf, validate_assets
from .motion_color import (
    SOURCE_SPACE,
    SOURCE_SPACES,
    MotionSourceSpace,
    display_shader,
    working_space,
)
from .motion_hdr_preview import HDRPreviewChunk, encode_hdr_preview
from .motion_sources import source_hash, validate_sources
from .motion_timing import MotionTiming, motion_time_plan
from .operations import operation
from .presets import builtins
from .prores import intermediate_preset, prores_capability, prores_hq_capability
from .store import Store, canonical, identifier, now
from .subtitles import freeze_subtitles
from .tools import motion_command, motion_runtime_root, require_tool, tool_path

MotionEngine = Literal["three-float-v1", "remotion-sdr-v1", "python-float-v1"]
IMPORTS = ["three", "chromascript:assets"]


class MotionOutput(MotionTiming):
    # None opts into direct video encoding; historical EXR defaults stay unchanged.
    master_bit_depth: Literal[16, 32] | None = 32
    # Codec and transfer are explicit together; legacy values retain their meaning.
    video: Literal[
        "none", "pq", "hlg", "srgb", "rec709",
        "prores-hq-srgb", "prores-hq-pq", "prores-hq-hlg",
        "prores-4444-acescct",
    ] = "none"
    # Spatial supersampling is independent of preview resolution and source precision.
    render_scale: Literal[1, 2, 4] = 2
    # Independent frame producers; the final video keeps one ordered encoder.
    render_workers: Literal[1, 2, 4] = Field(default=1, description="Independent float frame producers; 1, 2 or 4. Frames retain absolute time and feed one ordered video encoder. Python and React SDR support 1 only.")
    video_processing: Literal["auto", "reference"] = Field(default="auto", description="Auto uses GPU video processing for float video-only output; reference preserves CPU processing. EXR masters remain unchanged.")
    video_encoder: Literal["auto", "software", "hardware"] = Field(default="auto", description="H.264/HEVC: auto uses measured VideoToolbox where available, software retains x264/x265, hardware requires a passing native probe. ProRes 422 HQ: auto/software use prores_ks; hardware requires the device's Apple ProRes engine (checked by get_motion_delivery_options, re-verified at the frozen raster on submit), never a fallback.")
    video_quality: Literal["quality", "balanced", "speed"] = "quality"

    @field_validator("render_scale", mode="before")
    @classmethod
    def integer_scale(cls, value: Any) -> Any:
        # Literal equality alone accepts True and 2.0; the public contract is integer-only.
        if type(value) is not int:
            raise ValueError("render_scale must be the integer 1, 2 or 4")
        return value

    @field_validator("render_workers", mode="before")
    @classmethod
    def integer_workers(cls, value: Any) -> Any:
        if type(value) is not int:
            raise ValueError("render_workers must be the integer 1, 2 or 4")
        return value


def motion_video_preset(video: str) -> DeliveryPreset:
    """One encoding contract for discovery, submission and both motion workers."""
    if video == "prores-4444-acescct":
        return intermediate_preset()
    presets = builtins()
    prores_spaces: dict[str, Literal["sRGB", "PQ", "HLG"]] = {
        "prores-hq-srgb": "sRGB", "prores-hq-pq": "PQ", "prores-hq-hlg": "HLG",
    }
    if video in prores_spaces:
        # Keep legacy ProRes presets intact. HQ is opaque 10-bit 4:2:2 in MOV;
        # its codec does not choose the display transform or imply source precision.
        return DeliveryPreset.model_validate({
            **presets["prores-3"].model_dump(),
            "id": f"motion-{video}",
            "name": f"Apple ProRes 422 HQ · {prores_spaces[video]}",
            "color": ColorPipeline(output=prores_spaces[video]).model_dump(),
        })
    ids = {"pq": "hdr-pq", "hlg": "hdr-hlg", "srgb": "h264-srgb-preview", "rec709": "h264-review"}
    if video not in ids:
        raise ChromaError("motion_output", "请选择有效的视频输出。")
    return presets[ids[video]]


def prores_hq_frame_bits(width: int, height: int) -> int:
    """Plan progressive, opaque prores_ks HQ from its compressed macroblock target."""
    # FFmpeg 7.1 proresenc_kostya.c: HQ br_tab and prores_mb_limits. Each
    # macroblock covers 16x16 pixels, including partial edge blocks. This is
    # a planning target, not a guaranteed size or a forced encoder bitrate.
    # https://ffmpeg.org/doxygen/7.1/proresenc__kostya_8c_source.html
    blocks = ((width + 15) // 16) * ((height + 15) // 16)
    bits_per_block = next(
        (bits for limit, bits in ((1620, 1566), (2700, 1216), (6075, 1070)) if blocks <= limit),
        950,
    )
    return blocks * bits_per_block


def resolve_motion_output(engine: MotionEngine | Literal["sequence-v1"], output: MotionOutput | None) -> MotionOutput:
    """Estimate and submission agree on engine-specific master defaults."""
    floating = engine != "remotion-sdr-v1"
    output = output or (
        MotionOutput() if floating else MotionOutput(master_bit_depth=None, video="srgb", video_processing="reference")
    )
    if not floating and (
        output.master_bit_depth is not None or output.video not in {"srgb", "rec709", "prores-hq-srgb"}
    ):
        raise ChromaError(
            "motion_output",
            "SDR 网页源码支持 sRGB/Rec.709 视频，不能生成原生 HDR 或 ACEScg 浮点母版。",
        )
    if floating and output.master_bit_depth is None and output.video == "none":
        raise ChromaError("motion_output", "仅视频模式需要选择视频格式；或选择 EXR 母版精度。")
    if engine == "python-float-v1" and (output.render_workers != 1 or output.temporal_samples != 1):
        raise ChromaError("motion_output", "Python 动画需要单路渲染、每帧一次时间采样。")
    if not floating and output.render_workers != 1:
        raise ChromaError("motion_output", "并行帧渲染目前支持 Three.js 浮点动画；React SDR 请使用单路。")
    return output


class MotionSource(Model):
    # Omitted fields retain historical linear Rec.709 semantics, never new defaults.
    source_color_space: MotionSourceSpace = Field(default=SOURCE_SPACE, description="Scene-linear RGB basis for numeric colors, shaders and rendering. No PQ/sRGB encoding here.")
    code: str = Field(
        min_length=1,
        max_length=200_000,
        description="Float: Three.js factory or trusted Python render(t, frame, width, height) returning float32 RGB(A) in source_color_space. SDR: default React TSX component, display-referred sRGB screenshot.",
    )
    # Extra modules belong to this revision; code remains the backward-compatible entry.
    files: dict[str, str] = Field(
        default_factory=dict,
        max_length=128,
        description="Revision-owned relative module paths mapped to source (.py for Python, TS/TSX/JS/JSX for browser engines).",
    )
    assets: dict[str, str] = Field(
        default_factory=dict, max_length=16,
        description="Named, self-contained glTF 2.0 JSON documents. Import local glTF/GLB with import_motion_gltf; load with loadGLTF from chromascript:assets. Frozen with the revision.",
    )
    @model_validator(mode="after")
    def valid_sources(self) -> MotionSource:
        validate_sources(self.code, self.files, self.engine if isinstance(self, MotionSpec) else "three-float-v1")
        validate_assets(self.assets)
        # glTF factors/vertex colors and color textures have a defined Rec.709 basis.
        # The current float texture contract cannot relabel those as AP1/BT.2020.
        if self.assets and self.source_color_space != SOURCE_SPACE:
            raise ValueError("glTF 资源支持 React SDR 或 Linear Rec.709 (sRGB) 浮点源码；不能直接重标记为宽色域。")
        return self


class MotionSpec(MotionSource):
    engine: MotionEngine = "three-float-v1"
    name: str = Field(default="未命名动画", min_length=1, max_length=120)
    # Preserved source graphs render as ordered background layers in their original
    # linear basis. New source renders natively on top; layers do not share depth.
    preserved_layers: list[MotionSource] = Field(default_factory=list, max_length=16)
    width: int = Field(default=1920, ge=1, le=2_147_483_647, strict=True)
    height: int = Field(default=1080, ge=1, le=2_147_483_647, strict=True)
    frames: int = Field(default=150, ge=1, le=2_147_483_647, strict=True)
    fps: MotionRate = Field(default_factory=MotionRate)

    @model_validator(mode="after")
    def valid_pipeline(self) -> MotionSpec:
        if self.engine == "remotion-sdr-v1" and (self.source_color_space != SOURCE_SPACE or self.preserved_layers):
            raise ValueError("SDR 网页源不支持场景线性颜色空间或浮点升级图层")
        if self.engine == "python-float-v1" and (self.assets or self.preserved_layers):
            raise ValueError("Python 动画只支持 Python 源码模块。")
        graphs = [self, *self.preserved_layers]
        if sum(len(s.code) + sum(map(len, s.files.values())) for s in graphs) > 2_000_000:
            raise ValueError("包含保留图层在内的全部源码最多 2000000 字符")
        if sum(len(asset.encode()) for graph in graphs for asset in graph.assets.values()) > MAX_ASSET_BYTES:
            raise ValueError("包含保留图层在内的 glTF 资源合计最多 64 MiB。")
        return self

    def source_digest(self) -> str:
        # Preserve historical attestations, while binding all new color semantics
        # and retained source graphs to the evidence exported with a revision.
        if self.source_color_space == SOURCE_SPACE and not self.preserved_layers:
            return source_hash(self.code, self.files, self.assets)
        return hashlib.sha256(canonical({
            "code": self.code, "files": self.files, "source_color_space": self.source_color_space,
            **({"assets": self.assets} if self.assets else {}),
            "preserved_layers": [layer.model_dump(exclude=set() if layer.assets else {"assets"}) for layer in self.preserved_layers],
        }).encode()).hexdigest()

    def display(self, hdr_preview: bool = False) -> dict[str, Any]:
        return {**display_shader(self.source_color_space),
                **({"hdr": display_shader(self.source_color_space, hdr=True)} if hdr_preview else {}),
                "layers": [
            working_space(layer.source_color_space) for layer in self.preserved_layers
        ]}

    def settings(self) -> MotionRenderSettings:
        return MotionRenderSettings(
            width=self.width, height=self.height, frames=self.frames, fps=self.fps, samples=1
        )


def blank_motion(
    engine: MotionEngine = "three-float-v1", source_color_space: MotionSourceSpace | None = None,
) -> MotionSpec:
    """An empty runnable contract, without example objects, text, lights or animation."""
    if engine == "python-float-v1":
        code = """import numpy as np

def render(t: float, frame: int, width: int, height: int) -> np.ndarray:
    return np.zeros((height, width, 4), dtype=np.float32)
"""
    elif engine == "remotion-sdr-v1":
        code = """// An empty SDR composition. Add React, SVG or ThreeCanvas content here.
export default function Animation() {
  return null;
}
"""
    else:
        code = """import * as THREE from "three";

export default function createScene({width, height}: {width: number; height: number}) {
  // Empty linear-light scene. The host owns ACEScg masters and display transforms.
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
  camera.position.z = 5;
  return {scene, camera, update() {
    // Set animation state from the supplied frame/time when adding content.
  }};
}
"""
    return MotionSpec(
        name="空白 SDR 动画" if engine == "remotion-sdr-v1" else "空白浮点动画",
        engine=engine,
        source_color_space=source_color_space or ("Linear Rec.2020" if engine == "three-float-v1" else SOURCE_SPACE),
        code=code,
    )


def templates() -> dict[str, MotionSpec]:
    from .motion_sdr_templates import sdr_templates
    from .python_motion import TEMPLATE

    return {
        **sdr_templates(),
        "python": MotionSpec(name="Python 光带", engine="python-float-v1", code=TEMPLATE, source_color_space="ACEScg"),
        "radiance": MotionSpec(
            name="HDR 光能渐变",
            code="""import * as THREE from "three";

export default function createScene() {
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);
  camera.position.z = 1;
  // Scene-linear radiance exceeds 1.0; display rendering belongs to the host.
  const material = new THREE.ShaderMaterial({
    uniforms: {time: {value: 0}},
    vertexShader: `varying vec2 p; void main(){p=uv;gl_Position=vec4(position,1.0);}`,
    fragmentShader: `uniform float time; varying vec2 p;
      void main(){float dx=p.x-0.5-0.2*sin(time);float glow=exp(-32.0*dx*dx);
      vec3 radiance=mix(vec3(0.01,0.025,0.06),vec3(12.0,3.0,0.4),glow);
      gl_FragColor=vec4(radiance*(0.2+0.8*p.y),1.0);}`,
    toneMapped: false
  });
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material));
  return {scene, camera, update({time}: {time:number}) {material.uniforms.time.value = time;}};
}
""",
        ),
        "three": MotionSpec(
            name="HDR 发光几何",
            code="""import * as THREE from "three";

export default function createScene({width, height}: {width:number; height:number}) {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 100);
  camera.position.z = 5;
  // Three.js computes in linear Rec.709; the host converts float pixels to AP1.
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0.08, 0.3, 0.5),
    emissive: new THREE.Color(0.1, 0.6, 1.5), emissiveIntensity: 4,
    metalness: 0.35, roughness: 0.3
  });
  const mesh = new THREE.Mesh(new THREE.TorusKnotGeometry(0.85,0.27,128,24), material);
  scene.add(mesh, new THREE.AmbientLight(0xffffff,0.7));
  const light = new THREE.DirectionalLight(0xffffff,3); light.position.set(3,4,5); scene.add(light);
  return {scene,camera,update({time}: {time:number}) {mesh.rotation.set(time*0.35,time*0.6,0.15);}};
}
""",
        ),
    }


def browser_executable() -> str:
    # Passing None lets Remotion fetch a browser. Every rendering mode requires
    # an executable here; preview compilation only needs Node and local packages.
    return require_tool("chrome", "motion_unavailable", "找不到本地动画渲染浏览器。")


def motion_environment(*, inspect_chrome: bool = True) -> dict[str, Any]:
    packages: dict[str, str | None] = {}
    runtime = tool_path("motion_runtime")
    node = tool_path("node")
    browser = tool_path("chrome") if inspect_chrome else None
    for name in [
        "remotion",
        "@remotion/renderer",
        "three",
        "esbuild",
        "typescript",
        "react",
        "react-dom",
        "@remotion/player",
        "@remotion/bundler",
        "@remotion/three",
        "@react-three/fiber",
    ]:
        path = Path(runtime) / "node_modules" / name / "package.json" if runtime else None
        packages[name] = json.loads(path.read_text())["version"] if path and path.is_file() else None
    return {
        "node": node,
        "browser": browser,
        "packages": packages,
        "preview_available": bool(node and all(packages.values())),
        "render_available": bool(node and all(packages.values()) and browser),
        "imports": IMPORTS,
        "source_modules": {
            "field": "files", "max_files": 128, "max_total_characters": 2_000_000,
            "extensions": [".ts", ".tsx", ".js", ".jsx", ".py"],
            "resolution": "relative virtual paths only; explicit extension or extensionless/index",
            "entry": {"three-float-v1": "Animation.ts", "remotion-sdr-v1": "Animation.tsx", "python-float-v1": "Animation.py"},
        },
        "local_gltf": {
            "operation": "chromascript.import_motion_gltf",
            "inspect_operation": "chromascript.get_motion_asset_info",
            "field": "assets", "formats": [".gltf", ".glb"],
            "max_assets": 16, "max_total_json_bytes": MAX_ASSET_BYTES,
            "loader": "import {loadGLTF} from 'chromascript:assets'",
            "instances": "createGLTFInstance(name): independent skeletons, morphs, materials and animation clips; shared read-only geometry/textures",
            "blender_export": "glTF 2.0 / GLB, +Y Up, skinning and shape keys enabled, uncompressed geometry; bake procedural materials/constraints before export",
            "source_color_space": SOURCE_SPACE,
            "dependencies": "embedded at import; relative paths within the model folder only",
            "unsupported": ["Draco", "Meshopt", "KTX2/Basis"],
        },
        "contract": "motion-dual-v1",
        # Discoverable workflow pointers are identical through the shared registry.
        "color_authoring": {
            "documentation_topic": "motion-color",
            "documentation_resource": "chromascript://docs/motion-color",
            "upgrade_operation": "chromascript.upgrade_motion_scene",
            "read_operation": "chromascript.get_motion_scene",
            "requires_expected_revision_id": True,
            "upgrade_preserves_colors": True,
            "preserved_layers_share_depth": False,
            "master_space": "ACEScg",
            "display_encoding_stage": "preview/video exits only",
        },
        "engines": {
            "python-float-v1": {
                "render_available": True, "preview_available": True,
                "imports": ["numpy", "PIL"], "entry": "Animation.py", "extensions": [".py"],
                "source_color_spaces": SOURCE_SPACES, "default_source_color_space": SOURCE_SPACE,
                "source_precision": "float32 ndarray", "scene_linear_master": True,
                "preview_operation": "render_motion_frame", "documentation_topic": "python",
            },
            "three-float-v1": {
                "imports": IMPORTS,
                "source_color_spaces": SOURCE_SPACES,
                "default_source_color_space": "Linear Rec.2020",
                "upgrade": "preserve source as a linear-composited background layer; new source uses target space",
                "source_precision": "RGBA32F",
                "scene_linear_master": True,
            },
            "remotion-sdr-v1": {
                "imports": [
                    "react",
                    "react/jsx-runtime",
                    "remotion",
                    "@remotion/three",
                    "@react-three/fiber",
                    "three",
                    "chromascript:assets",
                ],
                "source_precision": "8-bit sRGB screenshot",
                "scene_linear_master": False,
            },
        },
        "output": "HDR and SDR templates; engine-specific EXR, H.264, HEVC and ProRes 422 HQ MOV delivery",
        "preview": "Automatic low-resolution PQ/HEVC video for wide-gamut float scenes on HDR-capable browsers; OCIO sRGB fallback. Native sRGB for SDR scenes.",
        "hdr_preview": {
            "operation": "chromascript.encode_motion_hdr_preview",
            "max_dimensions": [1280, 720], "fps": "project rational rate; no sampling", "max_chunk_frames": 64,
            "binary_operation": "/api/operations/encode_motion_hdr_preview/binary",
            "input_formats": ["rgba32f-linear", "p010-pq"],
            "output": "PQ", "target_peak_nits": 1000, "transient": True,
            "input": "JSON Base64 or authenticated binary P010 PQ; legacy bottom-up premultiplied RGBA32F remains supported",
            "display_verified": False,
        },
        "source_precision": "engine-specific: RGBA32F float or 8-bit sRGB screenshot",
        "specification": {
            "integer_max": 2_147_483_647,
            "custom_dimensions": True,
            "custom_rational_fps": True,
            "limits": "Actual GPU, memory, storage and encoder capabilities; no silent resizing",
        },
        "color_configuration": color_info(),
    }


def require_motion_renderer(engines: set[str]) -> None:
    browser_engines = engines & {"three-float-v1", "remotion-sdr-v1"}
    if not browser_engines:
        return
    from . import motion_render

    # The alternate capture protocol covers float frames and GPU video packets.
    # SDR compositions still use their own Remotion renderer.
    if browser_engines == {"three-float-v1"} and motion_render.RUNTIME is not None:
        available = motion_environment(inspect_chrome=False)["preview_available"]
    else:
        available = motion_environment()["render_available"]
    if available:
        return
    raise ChromaError("motion_unavailable", "浏览器作品需要本地动画依赖和渲染浏览器。")


def _motion_renderer_sha256() -> str:
    # Keep the same byte order for preview invalidation and frozen deliveries.
    # A preview needs only this digest, not executable probes or codec discovery.
    digest = hashlib.sha256()
    runtime = motion_runtime_root()
    for path in [
        runtime / "motion" / "runtime.mjs",
        runtime / "motion" / "sdr-runtime.mjs",
        runtime / "motion" / "preview.tsx",
        runtime / "motion" / "time-sampling.mjs",
        runtime / "motion" / "sdr-sampling.mjs",
        Path(__file__).with_name("motion_timing.py"),
        Path(__file__).with_name("motion_sdr_sampling.py"),
        Path(__file__).with_name("motion_output_preview.py"),
        Path(__file__).with_name("motion_sdr_worker.py"),
        runtime / "motion" / "float-runtime.mjs",
        runtime / "motion" / "float-transport.mjs",
        runtime / "motion" / "video-capture.mjs",
        runtime / "motion" / "video-transport.mjs",
        runtime / "motion" / "video-protocol.mjs",
        runtime / "motion" / "hdr-preview.mjs",
        runtime / "motion" / "hdr-capture.mjs",
        runtime / "motion" / "source-color.mjs",
        runtime / "motion" / "source-modules.mjs",
        runtime / "motion" / "assets.mjs",
        Path(__file__).with_name("motion_sources.py"),
        Path(__file__).with_name("motion_assets.py"),
        Path(__file__).with_name("motion_color.py"),
        Path(__file__).with_name("models.py"),
        # Workers resolve video presets at execution time. A preset change must
        # reject queued/retried jobs rather than silently change frozen delivery.
        Path(__file__).with_name("presets.py"),
        Path(__file__).with_name("color.py"),
        runtime / "package-lock.json",
        Path(__file__),
        Path(__file__).with_name("motion_worker.py"),
        Path(__file__).with_name("motion_render.py"),
        *(Path(__file__).with_name(name) for name in (
            "python_motion.py", "python_runner.py", "sequence_render.py", "sequence_color.py", "appearance.py", "gpu.py",
        )),
        Path(__file__).with_name("motion_processing.py"),
        Path(__file__).with_name("motion_parallel.py"),
        Path(__file__).with_name("motion_video_render.py"),
        Path(__file__).with_name("motion_video_plan.py"),
        Path(__file__).with_name("video_transport.py"),
        Path(__file__).with_name("video_hardware.py"),
        Path(__file__).with_name("frame_manifest.py"),
        Path(__file__).with_name("artifacts.py"),
        Path(__file__).with_name("exports.py"),
        Path(__file__).with_name("encoding.py"),
        Path(__file__).with_name("images.py"),
        Path(__file__).with_name("prores.py"),
        Path(__file__).with_name("motion_storage.py"),
        Path(__file__).with_name("motion_sampling.py"),
    ]:
        digest.update(path.read_bytes())
    from . import motion_render

    if motion_render.RUNTIME is not None:
        digest.update(motion_render.RUNTIME.read_bytes())
    return digest.hexdigest()


def motion_identity() -> dict[str, Any]:
    from . import motion_render

    # The alternate capture driver also works on a host without Chrome.
    runtime = motion_runtime_root()
    renderer_sha256 = _motion_renderer_sha256()
    env = motion_environment(inspect_chrome=motion_render.RUNTIME is None)
    browser = env["browser"]
    # The lock file cannot freeze system executables. A retry must not publish
    # new pixels/bitstreams under an old Node/FFmpeg identity after an upgrade.
    executables: dict[str, str | None] = {}
    for name, flag in (("node", "--version"), ("ffmpeg", "-version")):
        executable = tool_path(name)
        if executable:
            try:
                build = subprocess.run(
                    [executable, flag], cwd=runtime if name == "node" else None,
                    capture_output=True, text=True, timeout=5
                )
                executables[name] = (build.stdout or build.stderr).splitlines()[0]
            except (OSError, subprocess.TimeoutExpired, IndexError):
                executables[name] = "unavailable"
        else:
            executables[name] = None
    from importlib.metadata import version

    return {
        "numeric_runtime": {name: version(name) for name in ("numpy", "pillow", "wgpu", "OpenImageIO", "opencolorio")},
        "python": platform.python_version(),
        "renderer_sha256": renderer_sha256,
        "color_configuration": color_info(),
        "packages": env["packages"],
        "browser": browser,
        "browser_mtime_ns": Path(browser).stat().st_mtime_ns if browser else None,
        "executables": executables,
        "platform": platform.platform(),
    }


@lru_cache(maxsize=4)
def compile_preview(
    payload: str, renderer_fingerprint: str = "", hdr_preview: bool = False,
) -> dict[str, Any]:
    # Compilation only handles source as data. User JavaScript executes in an
    # opaque-origin sandbox, never in Node or the authenticated editor document.
    env = motion_environment(inspect_chrome=False)
    if not env["preview_available"]:
        raise ChromaError("motion_unavailable", "动画依赖未安装，请运行 ./install.sh 后重试。")
    runtime = motion_runtime_root()
    spec = MotionSpec.model_validate_json(payload)
    script = "sdr-runtime.mjs" if spec.engine == "remotion-sdr-v1" else "runtime.mjs"
    try:
        result = subprocess.run(
            motion_command(runtime, script, "preview"),
            input=canonical({"spec": json.loads(payload), "display": spec.display(hdr_preview),
                             "hdr_preview": hdr_preview}),
            capture_output=True,
            text=True,
            cwd=runtime,
            timeout=45,
        )
    except subprocess.TimeoutExpired as exc:
        raise ChromaError("motion_timeout", "动画编译超时，草稿已保留，请简化代码后重试。") from exc
    if result.returncode:
        raise ChromaError("motion_compile", result.stderr[-6000:] or "动画编译未完成。")
    return json.loads(result.stdout)


class MotionOperations:
    """Shared operations inherited by Service and reflected into every transport."""

    store: Store
    export_roots: list[Path]

    def _motion_project(self, project_id: str, writable: bool = False) -> dict[str, Any]:
        project = self.store.get("project", project_id)
        if writable and project["archived"]:
            raise ChromaError("project_archived", "请先恢复项目再编辑动画。")
        return project

    def _motion_scene(
        self, scene_id: str, revision_id: str | None = None
    ) -> tuple[dict[str, Any], MotionSpec, str]:
        record, revision = self.store.work_revision("motion_scene", scene_id, revision_id)
        if revision["scene_id"] != scene_id:
            raise ChromaError("revision_mismatch", "修订版本属于另一个动画。")
        # Historical documents predate engine tags and are unambiguously SDR.
        # Normalize only the response; never rewrite their source or revision IDs.
        source = {**revision["scene"], "engine": revision["scene"].get("engine", "remotion-sdr-v1")}
        return record, MotionSpec.model_validate(source), revision["id"]

    @operation(
        "Discover source engines, native linear Rec.709/BT.2020/AP1/AP0 authoring spaces, color-preserving upgrade operation and agent guide, dependencies and preview/master spaces.",
        serialized=False,
    )
    def get_motion_capabilities(self) -> dict[str, Any]:
        return motion_environment()

    @operation(
        "Discover valid display outputs and float-only ACEScct ProRes 4444 with measured 12-bit capability evidence. Diagnostic failure disables only 4444; SDR screenshots retain their source precision.",
        # Each native probe owns a lock and a private scratch directory. Do
        # not hold up unrelated saves while waiting for a device response.
        serialized=False,
    )
    def get_motion_delivery_options(
        self, engine: MotionEngine = "three-float-v1"
    ) -> dict[str, Any]:
        encoders = available_encoders()
        floating = engine != "remotion-sdr-v1"
        choices = (
            [{"value": "none", "label": "仅 ACEScg EXR 母版", "available": True}]
            if floating
            else []
        )
        choices += [
            {"value": v, "label": label, "available": "libx264" in encoders and v != "rec709",
             "reason": video_tag_issue("Rec.709") if v == "rec709" else "" if "libx264" in encoders else "本机缺少编码器"}
            for v, label in [
                ("srgb", "SDR · sRGB · H.264"),
                ("rec709", "SDR · Rec.709 / Gamma 2.4 · H.264"),
            ]
        ]
        if floating:
            choices += [
                {
                    "value": v,
                    "label": f"HEVC Main10 · {v.upper()} · 1000 nits",
                    "available": "libx265" in encoders,
                    "reason": "" if "libx265" in encoders else "本机缺少编码器",
                    "color_encoding": output_metadata(v.upper()),
                }
                for v in ("pq", "hlg")
            ]
        # The menu comes from the same registry exposed to HTTP, CLI and MCP.
        # Encoder presence enables selection; only a decoded file verifies delivery.
        # The HQ hardware choice is detected here, before the user submits: a
        # hardware-only session plus decoded precision/tag/super-white checks.
        engine_check = (prores_hq_capability(self.store.root) if "prores_videotoolbox" in encoders else
                        {"available": False, "reason": "本机 FFmpeg 缺少 Apple VideoToolbox ProRes 编码器。"})
        for transfer in (["srgb", "pq", "hlg"] if floating else ["srgb"]):
            value = f"prores-hq-{transfer}"
            preset = motion_video_preset(value)
            encoding = output_metadata(preset.color.output)
            if not floating:
                # A wider codec stores the screenshot without an ACES display view.
                encoding = {**encoding, "output_transform": None, "source": "browser sRGB"}
            software = preset.codec in encoders
            choices.append({
                "value": value,
                "label": f"Apple ProRes 422 HQ · MOV · {'sRGB' if transfer == 'srgb' else transfer.upper() + ' · 1000 nits'}",
                "available": software or engine_check["available"],
                "reason": "" if software or engine_check["available"] else "本机缺少 prores_ks 编码器",
                "color_encoding": encoding,
                # Same HQ contract either way; video_encoder selects which encoder runs.
                "encoders": [
                    {"value": "software", "label": "软件编码 · prores_ks", "available": software,
                     "reason": "" if software else "本机缺少 prores_ks 编码器"},
                    {"value": "hardware", "label": "硬件编码 · Apple ProRes 引擎",
                     "available": engine_check["available"], "reason": engine_check["reason"],
                     "verification": engine_check},
                ],
            })
        if floating:
            capability = (prores_capability(self.store.root) if "prores_videotoolbox" in encoders else
                          {"available": False, "reason": "本机 FFmpeg 缺少 Apple VideoToolbox ProRes 编码器。"})
            choices.append({
                "value": "prores-4444-acescct",
                "label": "ProRes 4444 · ACEScct · 12-bit · MOV",
                "available": capability["available"], "reason": capability["reason"],
                "color_encoding": {**output_metadata("ACEScct"),
                    "requires_manual_video_interpretation": True},
                "precision_verification": capability,
            })
        return {
            "contract": "motion-dual-v1",
            "engine": engine,
            "master_bit_depths": [16, 32] if floating else [],
            "video_only": True,
            "master_color_space": "ACEScg" if floating else None,
            "alpha": "straight" if floating else "composited on black",
            "default": (
                MotionOutput() if floating else MotionOutput(master_bit_depth=None, video="srgb", video_processing="reference")
            ).model_dump(),
            "videos": choices,
            "scene_linear_master": floating,
            "master_archive": "zip-stream" if floating else None,
            "preview": "sRGB SDR; independent of delivery",
            "render_scales": [1, 2, 4],
            "temporal_samples": [1] if engine == "python-float-v1" else [1, 4, 8, 16],
            "output_frame_rate": "independent rational rate; source timebase preserved",
            "time_sampling_policy": "hold-centered-v1",
            "render_workers": [1, 2, 4] if engine == "three-float-v1" else [1],
            "video_processing": ["auto", "reference"] if floating else ["reference"],
            "video_encoders": ["auto", "software", "hardware"],
            "video_qualities": ["quality", "balanced", "speed"],
            "hardware_probe_on_submit": True,
            "direct_to_destination": True,
        }

    @operation(
        "Read all HDR float-factory and SDR React/ThreeCanvas templates, each with an explicit engine."
    )
    def list_motion_templates(self) -> dict[str, Any]:
        return {
            "items": [
                {"id": key, "name": spec.name, "spec": spec.model_dump()}
                for key, spec in templates().items()
            ]
        }

    @operation(
        "List saved animations. Set include_metadata=true for each current revision's engine and frame count.",
        serialized=False,
    )
    def list_motion_scenes(
        self, project_id: str, limit: int = 50, offset: int = 0, include_metadata: StrictBool = False
    ) -> dict[str, Any]:
        self._motion_project(project_id)
        return self.store.scene_page(
            "motion_scene", project_id, limit, offset, include_metadata=include_metadata
        )

    @operation(
        "Read a saved animation. For polling, supply if_revision_id and if_reviewed_at "
        "to receive unchanged=true while both the source and its attestation match.",
        serialized=False,
    )
    def get_motion_scene(
        self, scene_id: str, revision_id: str | None = None,
        if_revision_id: str | None = None, if_reviewed_at: str | None = None,
    ) -> dict[str, Any]:
        if (
            revision_id is None and if_revision_id is not None
            and self.store.motion_unchanged(scene_id, if_revision_id, if_reviewed_at)
        ):
            return {"unchanged": True, "revision_id": if_revision_id}
        record, spec, rid = self._motion_scene(scene_id, revision_id)
        return {
            "record": record, "scene": spec.model_dump(), "revision_id": rid,
            "color_review": self._motion_color_review(spec, rid, record["project_id"]),
        }

    def _motion_color_review(self, spec: MotionSpec, rid: str, project_id: str) -> dict[str, Any]:
        # Most revisions have no attestation. Absence in the revision's own
        # database is definitive and must not trigger a workspace-wide search.
        with self.store.connect(project_id, track_changes=False) as db:
            row = db.execute(
                "SELECT data FROM records WHERE kind='motion_color_review' AND id=?", (rid,),
            ).fetchone()
        review = json.loads(row[0]) if row else None
        digest = spec.source_digest()
        if review and review.get("source_sha256") == digest:
            return review
        return {
            "status": "unreviewed" if spec.engine != "remotion-sdr-v1" else "not_applicable",
            "source_sha256": digest,
        }

    @operation("Record an explicit reviewer attestation of the scene-linear source contract for one saved animation revision; this is not automatic shader certification.")
    def record_motion_color_review(
        self, scene_id: str, expected_revision_id: str, reviewer: str, notes: str
    ) -> dict[str, Any]:
        record, spec, rid = self._motion_scene(scene_id)
        self._motion_project(record["project_id"], True)
        if rid != expected_revision_id:
            raise ChromaError("revision_conflict", "动画修订已改变，请重新审核最新源码。")
        if spec.engine == "remotion-sdr-v1":
            raise ChromaError("motion_review", "SDR 网页源不适用场景线性源码审核。")
        if not 1 <= len(reviewer.strip()) <= 120 or not 1 <= len(notes.strip()) <= 4000:
            raise ChromaError("motion_review", "请填写审核人（1–120 字）和审核依据（1–4000 字）。")
        self.store.put("motion_color_review", rid, {
            "id": rid, "scene_id": scene_id, "status": "reviewed",
            "source_sha256": spec.source_digest(),
            "source_color_space": spec.source_color_space,
            "reviewer": reviewer.strip(), "notes": notes.strip(), "reviewed_at": now(),
            "basis": "explicit reviewer attestation; not automatic semantic verification",
        })
        return self.get_motion_scene(scene_id)

    @operation(
        "Create a blank float animation by default, or provide an explicit SDR engine, optional template_id or full spec. No template is required. Save Chinese, English or bilingual subtitles with set_project_subtitles for automatic sidecar delivery; never burn them into source. Read get_documentation(topic=subtitles)."
    )
    def create_motion_scene(
        self,
        project_id: str,
        template_id: str | None = None,
        spec: MotionSpec | None = None,
        engine: MotionEngine | None = None,
        source_color_space: MotionSourceSpace | None = None,
    ) -> dict[str, Any]:
        self._motion_project(project_id, True)
        if engine == "remotion-sdr-v1" and source_color_space not in {None, SOURCE_SPACE}:
            raise ChromaError("motion_color", "SDR 网页源不支持场景线性颜色空间。请选择浮点动画。")
        if spec is None:
            if template_id is None:
                spec = blank_motion(engine or "three-float-v1", source_color_space)
            else:
                if template_id not in templates():
                    raise ChromaError(
                        "motion_template", "请选择列出的示例模板，或省略 template_id 创建空白动画。"
                    )
                spec = templates()[template_id]
        if engine is not None and spec.engine != engine:
            raise ChromaError("motion_engine", "所选引擎与模板或源码的引擎不一致。")
        if source_color_space is not None and spec.source_color_space != source_color_space:
            raise ChromaError("motion_color", "源码颜色空间与模板或 spec 不一致；已有动画请使用升级操作以保持颜色。")
        sid, rid = identifier(), identifier()
        self.store.put(
            "motion_revision",
            rid,
            {
                "id": rid,
                "scene_id": sid,
                "project_id": project_id,
                "parent_revision_id": None,
                "scene": spec.model_dump(),
                "created_at": now(),
            },
        )
        self.store.put(
            "motion_scene",
            sid,
            {
                "id": sid,
                "project_id": project_id,
                "name": spec.name,
                "revision_id": rid,
                "updated_at": now(),
            },
        )
        return self.get_motion_scene(sid)

    @operation(
        "Save HDR/SDR animation source with revision-conflict detection; preserves every previous revision. Do not add subtitle overlays; use set_project_subtitles for managed SRTs automatically included in delivery folders and ZIPs. Read get_documentation(topic=subtitles)."
    )
    def update_motion_scene(
        self, scene_id: str, spec: MotionSpec, expected_revision_id: str
    ) -> dict[str, Any]:
        record, _, _ = self._motion_scene(scene_id)
        self._motion_project(record["project_id"], True)
        rid = identifier()
        self.store.revise_scene(
            scene_id,
            expected_revision_id,
            {
                "id": rid,
                "scene_id": scene_id,
                "project_id": record["project_id"],
                "parent_revision_id": expected_revision_id,
                "scene": spec.model_dump(),
                "created_at": now(),
            },
            motion=True,
        )
        return self.get_motion_scene(scene_id)

    @operation("Import a local glTF 2.0/GLB model into a named revision-owned asset, embedding its local buffers/textures. Replaces that asset only; preserves code/timing and all previous revisions. Requires expected_revision_id. Supports React SDR and Linear Rec.709 float sources. No network or decoder downloads.")
    def import_motion_gltf(
        self, scene_id: str, expected_revision_id: str, name: str, path: str,
    ) -> dict[str, Any]:
        record, spec, revision = self._motion_scene(scene_id)
        self._motion_project(record["project_id"], True)
        if revision != expected_revision_id:
            raise ChromaError("revision_conflict", "动画修订已改变，请保留草稿并重新读取。", current_revision_id=revision)
        try:
            source = import_gltf(Path(path))
            updated = MotionSpec.model_validate({
                **spec.model_dump(), "assets": {**spec.assets, name: source},
            })
        except ValidationError as exc:
            # A large embedded model is not a useful diagnostic payload.
            raise ChromaError("motion_asset", "资源名称、大小或颜色空间不符合要求。",
                              fields=exc.errors(include_input=False, include_url=False, include_context=False)) from exc
        except (OSError, ValueError) as exc:
            raise ChromaError("motion_asset", str(exc)) from exc
        return self.update_motion_scene(scene_id, updated, expected_revision_id)

    @operation("Inspect a frozen glTF asset's exporter, nodes, transforms, materials, skins, morph target names, animation names/channels and decoded keyframe ranges without returning embedded buffers or textures. Use this before selecting Blender clips or bones. Read-only; supports historical revisions. Metadata does not certify rendered appearance.")
    def get_motion_asset_info(
        self, scene_id: str, name: str, revision_id: str | None = None,
    ) -> dict[str, Any]:
        _, spec, revision = self._motion_scene(scene_id, revision_id)
        if name not in spec.assets:
            raise ChromaError("motion_asset", f"该修订中不存在 glTF 资源：{name}")
        source = spec.assets[name]
        try:
            metadata = describe_gltf(source)
        except ValueError as exc:
            raise ChromaError("motion_asset", str(exc)) from exc
        return {"scene_id": scene_id, "revision_id": revision, "name": name,
                "sha256": hashlib.sha256(source.encode()).hexdigest(),
                "size_bytes": len(source.encode()), "metadata": metadata}

    @operation("Upgrade a saved float animation to another linear source space without reinterpreting old RGB. Preserve original source graphs as background layers; create an empty native foreground for continued authoring. Revision checked; old revisions remain unchanged.")
    def upgrade_motion_scene(
        self, scene_id: str, expected_revision_id: str, source_color_space: MotionSourceSpace,
    ) -> dict[str, Any]:
        record, spec, rid = self._motion_scene(scene_id)
        self._motion_project(record["project_id"], True)
        if rid != expected_revision_id:
            raise ChromaError("revision_conflict", "动画修订已改变，请保留草稿并重新读取。", current_revision_id=rid)
        if spec.engine != "three-float-v1":
            raise ChromaError("motion_color", "保留图层升级仅支持 Three.js 浮点动画。")
        if source_color_space == spec.source_color_space:
            return self.get_motion_scene(scene_id)
        previous = MotionSource(code=spec.code, files=spec.files, assets=spec.assets, source_color_space=spec.source_color_space)
        native = blank_motion(source_color_space=source_color_space)
        layers = list(spec.preserved_layers)
        if spec.code != native.code or spec.files or spec.assets:
            if len(layers) >= 16:
                raise ChromaError("motion_color", "已达 16 个保留图层；请整理源码后再升级。")
            layers.append(previous)
        # Keep arbitrary shader algorithms intact. Source literals cannot safely be
        # rewritten as colors, so conversion happens once at a linear image boundary.
        upgraded = MotionSpec.model_validate({
            **spec.model_dump(), "source_color_space": source_color_space,
            "code": native.code, "files": {}, "assets": {},
            "preserved_layers": [layer.model_dump() for layer in layers],
        })
        return self.update_motion_scene(scene_id, upgraded, expected_revision_id)

    @operation(
        "Compile an unsaved HDR/SDR scene into a network-disabled sandbox preview, without saving or submitting a job.",
        serialized=False,
    )
    def compile_motion_preview(self, spec: MotionSpec, hdr_preview: StrictBool = False) -> dict[str, Any]:
        # Changing the compiler/bridge cannot resurrect cached HTML from an older runtime.
        if spec.engine == "python-float-v1":
            raise ChromaError("motion_preview", "Python 动画请调用 render_motion_frame 获取后端 PNG 预览。")
        source = canonical(spec.model_dump())
        result = compile_preview(source, _motion_renderer_sha256(), hdr_preview)
        # Cached compilation gets a fresh bridge identity on every mount, so retry
        # cannot collide with the still-mounted previous successful picture.
        channel = identifier()
        return {
            **result,
            "html": result["html"].replace(result["channel"], channel),
            "channel": channel,
            "source_sha256": hashlib.sha256(source.encode()).hexdigest(),
            "transient": True,
        }

    @operation(
        "Encode a bounded 720p chunk at the exact project rational frame rate as verified PQ/HEVC fMP4. Accept GPU-rendered P010 PQ or legacy scene-linear RGBA32F; use binary HTTP to avoid Base64 overhead. No jobs or files are retained; equivalent on HTTP, MCP and CLI.",
        serialized=False,
    )
    def encode_motion_hdr_preview(self, chunk: HDRPreviewChunk) -> dict[str, Any]:
        return encode_hdr_preview(chunk)

    @operation("Resolve output frame rate, duration and sampling without changing source, saving a revision or creating a job.")
    def get_motion_time_plan(self, settings: MotionRenderSettings, output: MotionTiming | None = None) -> dict[str, Any]:
        plan = motion_time_plan(settings, output or MotionTiming())
        return {"plan": plan.model_dump(), "settings": plan.settings(settings).model_dump(),
                "source_duration": settings.duration,
                "output_duration": plan.settings(settings).duration}

    @operation(
        "Render one unsaved HDR/SDR frame to a transient sRGB PNG for model inspection. Authoring previews include original ACEScg statistics for HDR sources; optional output selects a delivery frame with final temporal/spatial sampling before codec compression. SDR sources retain screenshot precision.",
        serialized=False,
    )
    def render_motion_frame(self, spec: MotionSpec, frame: int = 0, output: MotionOutput | None = None) -> dict[str, Any]:
        if output is not None:
            from .motion_output_preview import render_output_preview

            return {**render_output_preview(spec, resolve_motion_output(spec.engine, output), frame, 1), "frame": frame}
        import base64
        import tempfile

        from .motion_color import decode_float_frame
        from .motion_render import render_float_frames
        from .preview import preview_png

        if not 0 <= frame < spec.frames:
            raise ChromaError("frame_bounds", "帧索引超出动画范围。")
        if spec.engine == "remotion-sdr-v1":
            from .motion_sdr_preview import render_sdr_frame

            return render_sdr_frame(spec, frame)
        scale = min(1.0, 480 / max(spec.width, spec.height))
        width, height = (
            max(1, int(spec.width * scale + 0.5)),
            max(1, int(spec.height * scale + 0.5)),
        )
        with tempfile.TemporaryDirectory(prefix="chromascript-hdr-preview-") as temporary:
            root = Path(temporary)
            result: dict[str, Any] = {}

            def accept(index: int, path: Path) -> None:
                pixels = decode_float_frame(path.read_bytes(), width, height, source=spec.source_color_space)
                # Encode the display copy in memory. Scene statistics below
                # continue to describe the unmodified, extended ACEScg values.
                png = preview_png(pixels)
                result.update(
                    frame=index,
                    source_color_space=spec.source_color_space,
                    transient=True,
                    color_space="ACEScg",
                    minimum=pixels.min(axis=(0, 1)).tolist(),
                    maximum=pixels.max(axis=(0, 1)).tolist(),
                    high_rgb_values=int((pixels[..., :3] > 1).sum()),
                    images=[
                        {
                            "data": base64.b64encode(png).decode("ascii"),
                            "mime_type": "image/png",
                            "width": width,
                            "height": height,
                            "bit_depth": 8,
                            "color_space": "sRGB",
                        }
                    ],
                )

            result["gpu"] = render_float_frames(spec, root, [frame], accept, max_dimension=480)
            result["color_configuration"] = color_info()
            return result

    @operation("Render 1–60 output frames with the frozen output time/sampling recipe, then resize sRGB review copies. No jobs/revisions; before codec compression.", serialized=False)
    def render_motion_output_preview(self, spec: MotionSpec, output: MotionOutput,
                                     start_frame: StrictInt = 0, frame_count: StrictInt = 30) -> dict[str, Any]:
        from .motion_output_preview import render_output_preview

        return render_output_preview(spec, resolve_motion_output(spec.engine, output), start_frame, frame_count)

    @operation("Estimate animation master/intermediate/video/audio disk budgets and current destination/workspace free space without rendering or creating files. ZIP size is content-dependent. Pass project_id to include its current soundtrack.")
    def estimate_motion_render(
        self,
        settings: MotionRenderSettings,
        engine: MotionEngine = "three-float-v1",
        output: MotionOutput | None = None,
        export_directory: str | None = None,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        output = resolve_motion_output(engine, output)
        destination = resolve_export_directory(
            export_directory if export_directory is not None else str(self.store.project_directory(project_id) / "交付") if project_id and self.store.partitioned else str(self.store.root / "exports")
        )
        from .motion_storage import estimate_storage

        if project_id is not None:
            self._motion_project(project_id)
        return estimate_storage(self.store, settings, engine, output, destination, project_id)

    @operation(
        "Queue engine-specific animation rendering: float EXR with optional HDR/SDR video, direct float video (master_bit_depth=null), or SDR screenshot video. Freeze source, rational rate, runtime, color, output settings and selected project subtitles. Copy SRT sidecars into the output folder and delivery ZIP without burning into frames."
    )
    def submit_motion_render(
        self,
        scene_id: str,
        expected_revision_id: str,
        idempotency_key: str,
        export_directory: str | None = None,
        output: MotionOutput | None = None,
        storage_estimate_id: str | None = None,
    ) -> dict[str, Any]:
        record, spec, rid = self._motion_scene(scene_id)
        self._motion_project(record["project_id"], True)
        if rid != expected_revision_id:
            raise ChromaError(
                "revision_conflict",
                "动画已被其他客户端修改；请保留草稿并重新读取。",
                current_revision_id=rid,
            )
        if not 1 <= len(idempotency_key) <= 200:
            raise ChromaError("idempotency_key", "Supply a key of 1..200 characters")
        require_motion_renderer({spec.engine})
        output = resolve_motion_output(spec.engine, output)
        time_plan = motion_time_plan(spec.settings(), output)
        settings = time_plan.settings(spec.settings())
        precision = None
        if output.video == "prores-4444-acescct":
            precision = prores_capability(self.store.root)
            if not precision["available"]:
                raise ChromaError("motion_encoder", precision["reason"])
        if output.video != "none":
            if output.video == "rec709":
                raise ChromaError("video_color_tags", video_tag_issue("Rec.709") or "缺少精确 Gamma 标签")
            if spec.width % 2 or spec.height % 2:
                raise ChromaError(
                    "motion_dimensions", "动画视频交付要求偶数宽高；EXR 可使用奇数尺寸。"
                )
            encoder = motion_video_preset(output.video).codec
            if output.video.startswith("prores-hq-") and output.video_encoder == "hardware":
                # Engine capability itself is verified by resolve_video_execution below.
                encoder = "prores_videotoolbox"
            if encoder not in available_encoders():
                raise ChromaError("motion_encoder", f"本机 FFmpeg 缺少 {encoder}。")
        destination = resolve_export_directory(
            export_directory if export_directory is not None else str(self.store.project_directory(record["project_id"]) / "交付") if self.store.partitioned else str(self.store.root / "exports")
        )
        pixels = spec.width * spec.height
        # Budget all simultaneous CPU copies plus GPU targets before allocating. The
        # browser additionally checks its actual texture/renderbuffer/viewport limits.
        working_bytes = pixels * (output.render_scale ** 2 * 96 + 96)
        if spec.preserved_layers:
            # Layers reuse one scratch RGBA32F target, not one full raster per layer.
            working_bytes += pixels * output.render_scale**2 * 16
        if spec.engine == "three-float-v1" and output.master_bit_depth is None and output.video_processing == "auto":
            # GPU video keeps source/depth targets plus resolve/display textures,
            # bounded packed readback/IPC buffers and a one-time sRGB thumbnail.
            # It never allocates the old supersampled CPU float copies.
            packed_bytes = 6 if output.video == "prores-4444-acescct" else 4 if output.video.startswith("prores-hq-") else 1.5 if output.video == "srgb" else 3
            working_bytes = int(pixels * (output.render_scale**2 * (40 if spec.preserved_layers else 20)
                                         + 96 + packed_bytes * 20))
        active_workers = min(output.render_workers, settings.frames)
        if output.temporal_samples > 1:
            working_bytes += pixels * output.render_scale**2 * 40
        working_bytes *= active_workers
        if output.render_workers > 1:
            # One final-resolution float32 shared slot per producer bounds reordering.
            working_bytes += pixels * 16 * active_workers
        working_bytes += settings.frames * 1024
        if working_bytes > psutil.virtual_memory().available * 0.7:
            raise ChromaError("motion_memory", "当前可用内存不足；请减少渲染并发、超采样倍率、尺寸或释放内存。", required_bytes=working_bytes)
        estimate = self.estimate_motion_render(
            spec.settings(), spec.engine, output, str(destination), record["project_id"]
        )
        sample = None
        if storage_estimate_id:
            from .motion_sampling import checked_storage_sample
            from .motion_storage import estimate_storage
            sample = checked_storage_sample(
                self.store, storage_estimate_id, spec, output, destination, record["project_id"]
            )
            estimate = estimate_storage(
                self.store, spec.settings(), spec.engine, output, destination,
                record["project_id"], sample["measurements"],
            )
        if not estimate["sufficient"]:
            raise ChromaError(
                "disk_space", "导出盘或工作区没有足够空间存储动画中间帧和交付文件。",
                destination=str(destination), required_bytes=estimate["destination_required_bytes"],
                estimate=estimate,
            )
        previous = self.store.request_snapshot(idempotency_key)
        if previous is not None:
            # Hardware availability and native failure logs can change between
            # retries. Reuse the first decision; create_job still compares the
            # complete snapshot so edits to the requested recipe remain conflicts.
            video_execution = previous.get("video_execution")
        else:
            from .motion_video_plan import resolve_video_execution

            video_plan = resolve_video_execution(spec.engine, output, settings, self.store.root)
            video_execution = video_plan.model_dump() if video_plan is not None else None
        snapshot = {
            "engine": spec.engine,
            "output": output.model_dump(),
            "video_execution": video_execution,
            "color_configuration": color_info(),
            "kind": "motion",
            "scene": spec.model_dump(),
            "revision_id": rid,
            "settings": settings.model_dump(),
            "time_plan": time_plan.model_dump(),
            "runtime": motion_identity(),
            "export_directory": str(destination),
            "export_root": str(destination),  # Freeze this selection, never a global allowlist.
            "storage_layout": DESTINATION_LAYOUT,
            # Persist the volume identity so remounts cannot redirect a frozen job.
            "destination_volume": volume_identity(destination),
            "source_color_review": self._motion_color_review(spec, rid, record["project_id"]),
        }
        # Dynamic free space is never part of an idempotent render's identity.
        if sample:
            snapshot["storage_estimate"] = {
                "id": sample["id"], "identity": sample["identity"], "measurements": sample["measurements"],
            }
        if precision:
            snapshot["precision_verification"] = precision
        # Both animation engines share the same immutable project audio contract.
        if audio := freeze_audio(self.store, record["project_id"], settings):
            snapshot["audio"] = audio
        # Freeze against the source timebase, not ceil-rounded output duration.
        if subtitles := freeze_subtitles(self.store, record["project_id"], spec.settings()):
            snapshot["subtitles"] = subtitles
        digest = hashlib.sha256(canonical(snapshot).encode()).hexdigest()
        stamp = now()
        job = Job(
            id=identifier(),
            project_id=record["project_id"],
            scene_id=scene_id,
            revision_id=rid,
            kind="motion",
            status="queued",
            settings=settings,
            created_at=stamp,
            updated_at=stamp,
            snapshot_hash=digest,
            idempotency_key=idempotency_key,
        )
        job.export_path = str(destination / bundle_name(spec.name, job.id))
        return {"job": self.store.create_job(idempotency_key, digest, job.model_dump(), snapshot),
                "video_execution": video_execution}
