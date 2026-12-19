"""Bounded offscreen Metal/WebGPU compute renderer with global sample coordinates."""

from __future__ import annotations

import hashlib
import math
import struct
import threading
from collections import OrderedDict
from itertools import batched
from typing import Any, Callable

import numpy as np
import wgpu
from numpy.typing import NDArray

from .color import input_rgb
from .errors import ChromaError
from .models import RenderSettings, SceneSpec

# Four independent tiles share one submission/readback (at most 16 MiB).
# Uniform slots are 256-byte aligned; each dispatch retains its own frame/origin.
TILE_BATCH_SIZE = 4
UNIFORM_STRIDE = 512

HEADER = """
struct Uniforms {
    resolution: vec2<u32>,
    tile_origin: vec2<u32>,
    tile_size: vec2<u32>,
    seed: u32,
    samples: u32,
    time_data: vec4<f32>,
    parameters: array<vec4<f32>, 24>,
    frame_index: u32,
};
@group(0) @binding(0) var<uniform> settings: Uniforms;
@group(0) @binding(1) var<storage, read_write> pixels: array<vec4<f32>>;
"""
KERNEL = """
fn chromascript_half_sample(value: vec4<f32>) -> vec4<f32> {
    let bits = bitcast<vec4<u32>>(value);
    let exponent = bits & vec4<u32>(0x7f800000u);
    // Halve normal values by their exponent. Fast-math backends may otherwise
    // reassociate a*0.5+b*0.5 into (a+b)*0.5 and reintroduce overflow.
    // Near underflow, keep the backend's ordinary float32 half/flush behavior.
    return select(value * 0.5, bitcast<vec4<f32>>(bits - vec4<u32>(0x00800000u)),
                  exponent > vec4<u32>(0x00800000u));
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
    if gid.x >= settings.tile_size.x || gid.y >= settings.tile_size.y { return; }
    let side = u32(sqrt(f32(settings.samples)));
    var samples: array<vec4<f32>, 16>;
    for (var sy = 0u; sy < side; sy++) {
        for (var sx = 0u; sx < side; sx++) {
            let offset = (vec2<f32>(f32(sx), f32(sy)) + 0.5) / f32(side);
            let dims = vec2<f32>(settings.resolution);
            // Preview pixels sample the original logical resolution. Pixel-sized
            // effects therefore keep their scale while the raster does less work.
            let pixel = (vec2<f32>(settings.tile_origin + gid.xy) + offset)
                        * (dims / settings.time_data.zw);
            let uv = vec2<f32>(pixel.x / dims.x, 1.0 - pixel.y / dims.y);
            let ctx = SceneContext(pixel, uv, dims, settings.time_data.x,
                                   settings.frame_index, settings.seed, make_parameters());
            // shade() returns scene-linear ACEScg, including literal RGB values.
            // Apply the selected ACES display/output transform only after rendering.
            let c = shade(ctx);
            // Validate every sample, including hidden RGB, before averaging can hide
            // invalid values. IEEE exponent bits identify both infinity and NaN.
            if any((bitcast<vec4<u32>>(c) & vec4<u32>(0x7f800000u)) == vec4<u32>(0x7f800000u)) {
                pixels[gid.y * settings.tile_size.x + gid.x] = vec4<f32>(bitcast<f32>(0x7fc00000u), 0.0, 0.0, 1.0);
                return;
            }
            if c.a < 0.0 || c.a > 1.0 {
                pixels[gid.y * settings.tile_size.x + gid.x] = vec4<f32>(0.0, 0.0, 0.0, -1.0);
                return;
            }
            // Keep coverage-weighted radiance: hidden RGB must not bleed into edges.
            samples[sy * side + sx] = vec4<f32>(c.rgb * c.a, c.a);
        }
    }
    // Sample counts are powers of two. Average pairs before adding, so a finite
    // constant near float32's maximum never needs an overflowing N-times sum.
    // Balanced reduction also avoids repeatedly rounding small contributions.
    for (var stride = settings.samples / 2u; stride > 0u; stride /= 2u) {
        for (var i = 0u; i < stride; i++) {
            samples[i] = chromascript_half_sample(samples[i])
                         + chromascript_half_sample(samples[i + stride]);
        }
    }
    let sum = samples[0];
    var rgb = vec3<f32>(0.0);
    if sum.a > 0.0 { rgb = sum.rgb / sum.a; }
    pixels[gid.y * settings.tile_size.x + gid.x] = vec4<f32>(rgb, sum.a);
}
"""


def shader_source(scene: SceneSpec) -> str:
    fields, values = [], []
    for index, parameter in enumerate(scene.parameters):
        kind = {"number": "f32", "color": "vec3<f32>", "boolean": "bool"}[parameter.kind]
        fields.append(f"    {parameter.name}: {kind},")
        expression = f"settings.parameters[{index}]." + (
            "xyz" if parameter.kind == "color" else "x"
        )
        values.append(f"({expression} > 0.5)" if parameter.kind == "boolean" else expression)
    if not fields:
        fields, values = ["    unused: f32,"], ["0.0"]
    definitions = "\n".join(fields)
    return (
        HEADER
        + f"""
struct SceneParameters {{
{definitions}
}};
struct SceneContext {{
    pixel: vec2<f32>,
    uv: vec2<f32>,
    resolution: vec2<f32>,
    time: f32,
    frame: u32,
    seed: u32,
    params: SceneParameters,
}};
fn make_parameters() -> SceneParameters {{
    return SceneParameters({", ".join(values)});
}}
"""
        + scene.code
        + KERNEL
    )


class Renderer:
    """A worker owns one GPU device and reuses bounded buffers across frames."""

    def __init__(self) -> None:
        try:
            adapter = wgpu.gpu.request_adapter_sync(power_preference="high-performance")
            if adapter is None:
                raise RuntimeError("No GPU adapter")
            self.device = adapter.request_device_sync()
            self.info = dict(adapter.info)
            # Auto layouts belong to one compiled pipeline. Keep each tile
            # size's four binding sets with that pipeline and evict them together.
            self.cache: OrderedDict[str, tuple[Any, dict[int, list[Any]]]] = OrderedDict()
            self.lock = threading.Lock()
            self.uniform = self.device.create_buffer(
                size=UNIFORM_STRIDE * TILE_BATCH_SIZE,
                usage=wgpu.BufferUsage.UNIFORM | wgpu.BufferUsage.COPY_DST,
            )
            self.output = self.device.create_buffer(
                size=512 * 512 * 16 * TILE_BATCH_SIZE,
                usage=wgpu.BufferUsage.STORAGE | wgpu.BufferUsage.COPY_SRC,
            )
            # Storage cannot be CPU-mapped directly. The renderer lock lets
            # every pipeline and tile size share one 16 MiB staging buffer.
            self.readback = self.device.create_buffer(
                size=self.output.size,
                usage=wgpu.BufferUsage.COPY_DST | wgpu.BufferUsage.MAP_READ,
            )
        except Exception as exc:
            raise ChromaError("gpu_unavailable", f"GPU initialization failed: {exc}") from exc

    def _resources(self, scene: SceneSpec) -> tuple[Any, dict[int, list[Any]]]:
        source = shader_source(scene)
        key = hashlib.sha256(source.encode()).hexdigest()
        if key not in self.cache:
            try:
                module = self.device.create_shader_module(code=source)
                pipeline = self.device.create_compute_pipeline(
                    layout="auto", compute={"module": module, "entry_point": "main"}
                )
                self.cache[key] = (pipeline, {})
            except Exception as exc:
                raise ChromaError("shader_compile", str(exc), generated_source=source) from exc
            # Interactive code edits must not retain an unbounded number of GPU pipelines.
            if len(self.cache) > 16:
                self.cache.popitem(last=False)
        self.cache.move_to_end(key)
        return self.cache[key]

    def pipeline(self, scene: SceneSpec) -> Any:
        return self._resources(scene)[0]

    def validate(self, scene: SceneSpec) -> dict[str, Any]:
        with self.lock:
            self.pipeline(scene)
        return {
            "valid": True,
            "gpu": self.info,
            "parameter_count": len(scene.parameters),
            "source_sha256": hashlib.sha256(shader_source(scene).encode()).hexdigest(),
        }

    def render(
        self,
        scene: SceneSpec,
        settings: RenderSettings,
        frame: int,
        on_tile: Callable[[], None] | None = None,
        *,
        resolution: tuple[int, int] | None = None,
    ) -> NDArray[np.float32]:
        with self.lock:
            return self._render(scene, settings, frame, on_tile, resolution)

    def _render(
        self,
        scene: SceneSpec,
        settings: RenderSettings,
        frame: int,
        on_tile: Callable[[], None] | None,
        resolution: tuple[int, int] | None,
    ) -> NDArray[np.float32]:
        pipeline, bindings = self._resources(scene)
        params = np.zeros((24, 4), dtype=np.float32)
        for index, parameter in enumerate(scene.parameters):
            value = scene.values.get(parameter.name, parameter.default)
            if parameter.kind == "color":
                # Decode the parameter's storage space once; shader inputs and
                # output remain linear ACEScg regardless of the delivery target.
                params[index, :3] = input_rgb(value, parameter.color_space)
            else:
                params[index, 0] = float(value)
        tile_bytes = settings.tile_size**2 * 16
        if tile_bytes not in bindings:
            layout = pipeline.get_bind_group_layout(0)
            bindings[tile_bytes] = [
                self.device.create_bind_group(
                    layout=layout,
                    entries=[
                        {"binding": 0, "resource": {
                            "buffer": self.uniform, "offset": slot * UNIFORM_STRIDE, "size": 448,
                        }},
                        {"binding": 1, "resource": {
                            "buffer": self.output, "offset": slot * tile_bytes, "size": tile_bytes,
                        }},
                    ],
                )
                for slot in range(TILE_BATCH_SIZE)
            ]
        binds = bindings[tile_bytes]
        # Sequence in-points can exceed float32's exact integer range. Append
        # a u32 for ctx.frame, retaining all existing uniform offsets/time_data.
        # Frame time comes from the rational clock. All slots share the same
        # frame constants; only tile_origin and tile_size vary between batches.
        header = struct.pack(
            "<8I4f", *(resolution or (settings.width, settings.height)),
            0, 0, 0, 0, scene.seed, settings.samples,
            frame * settings.fps.denominator / settings.fps.numerator,
            float(frame), float(settings.width), float(settings.height),
        )
        slot_data = header + params.tobytes() + struct.pack("<I", frame)
        uniforms = bytearray(slot_data.ljust(UNIFORM_STRIDE, b"\0")) * TILE_BATCH_SIZE
        image = np.empty((settings.height, settings.width, 4), dtype=np.float32)
        tiles = (
            (x, y, min(settings.tile_size, settings.width - x),
             min(settings.tile_size, settings.height - y))
            for y in range(0, settings.height, settings.tile_size)
            for x in range(0, settings.width, settings.tile_size)
        )
        for batch in batched(tiles, TILE_BATCH_SIZE):
            encoder = self.device.create_command_encoder()
            compute = encoder.begin_compute_pass()
            compute.set_pipeline(pipeline)
            for slot, (x, y, width, height) in enumerate(batch):
                struct.pack_into("<4I", uniforms, slot * UNIFORM_STRIDE + 8, x, y, width, height)
                compute.set_bind_group(0, binds[slot])
                compute.dispatch_workgroups(math.ceil(width / 8), math.ceil(height / 8))
            compute.end()
            self.device.queue.write_buffer(
                self.uniform, 0, memoryview(uniforms)[:len(batch) * UNIFORM_STRIDE]
            )
            # Copy only through the last tile, including the gaps between slots.
            # Recording the copy here avoids a fresh staging allocation per batch.
            last_width, last_height = batch[-1][2:]
            size = (len(batch) - 1) * tile_bytes + last_width * last_height * 16
            encoder.copy_buffer_to_buffer(self.output, 0, self.readback, 0, size)
            self.device.queue.submit([encoder.finish()])
            self.readback.map_sync(wgpu.MapMode.READ, 0, size)
            try:
                # Mapped views expire at unmap. Copy directly into the owned
                # ACEScg frame and never retain a NumPy view across batches.
                memory = self.readback.read_mapped(0, size, copy=False)
                for slot, (x, y, width, height) in enumerate(batch):
                    image[y : y + height, x : x + width] = np.frombuffer(
                        memory, dtype=np.float32, count=width * height * 4, offset=slot * tile_bytes
                    ).reshape(height, width, 4)
                    if on_tile:
                        on_tile()
            finally:
                # Cancellation at a tile boundary must leave the next draw usable.
                self.readback.unmap()
        if not np.isfinite(image).all():
            raise ChromaError("non_finite_pixels", "Shader produced NaN or infinity")
        # Finiteness was checked above, so two extrema cover all pixels
        # without allocating three full-frame boolean masks.
        alpha = image[..., 3]
        if alpha.min() < 0 or alpha.max() > 1:
            raise ChromaError("invalid_alpha", "Shader alpha must be in [0, 1]")
        return image
