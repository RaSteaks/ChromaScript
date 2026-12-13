# Architecture

## Shared service

Python models define versioned Project, SceneSpec, RenderSettings, ColorPipeline, DeliveryConfiguration, Job and Artifact contracts. operations.py derives input schemas from typed public service methods. The same operations power FastAPI routes, generic CLI calls and namespaced MCP tools. Product transitions are serialized per service; SQLite transactions protect immutable revisions and idempotent jobs.

The Tauri 2 supervisor manages the local daemon and editor WebView. A background reader coalesces job IDs from the authenticated event stream. It requests project-scoped summaries for a single-project batch, reconciles the full summary list after a reconnect or overflow and sends invalidations to the editor. The supervisor checks the live queue independently before stopping a service. Legacy services retain paged polling.

The desktop editor shares session discovery between concurrent readers. When the session advertises `compact_reads`, it can request `get_capabilities(compact=true)`, omit audio from project library requests and fetch current engine and frame counts with `list_motion_scenes(include_metadata=true)`. The operation catalogue and encoder probes load on demand. HTTP handlers pass the registry's validated models directly into the shared execution path, retaining omitted fields and the same workspace lease.

## Rendering and color

A worker owns one native wgpu device. It compiles a generated uniform/context wrapper around user WGSL, dispatches bounded tiles and checks every sample. Sampling reduces coverage-weighted linear radiance with balanced pairwise means, unassociates output, and writes the original float cache atomically. Normal float32 values are halved through exponent bits to prevent fast-math reassociation into an overflowing sum; ordinary underflow limitations remain.

OCIO owns input transforms, ACES view rendering and display encoding. RGB is processed independently from Alpha. HLG adds an official OCIO display encoding to the fixed CG config. Stored thumbnails decode already-rendered sRGB to display-linear light, filter premultiplied float planes, unassociate and re-encode before integer quantization. FFmpeg changes matrix/range/sampling without another tone map. MOV power curves without exact TRC identifiers use explicit comments and manual-import guidance; colr and gama are never combined. Delivery checks compare decoded profiles, component types, chroma subsampling and required channels while allowing legitimately wider decoder storage.

The Three float bridge fixes opaque custom-shader coverage at one in the compiled shader copy, without editing authored code or RGB. Transparent materials require NormalBlending. Transparent ShaderMaterial/RawShaderMaterial outputs are straight RGB with the default `premultipliedAlpha:false`; when the author explicitly sets `premultipliedAlpha:true`, the shader must already associate RGB with Alpha. The bridge does not infer association from arbitrary shader output or repair a mismatched flag. Built-in Three materials retain their own premultiplication. CPU readback unassociates the resulting framebuffer once before OCIO.

`render_live_preview` accepts a complete unsaved draft and renders one transient frame through the daemon's reusable device. The single-sample raster fits 1280 × 720 or 720 × 1280 while shader coordinates retain the logical canvas and rational frame time. Playback and scrubbing can reduce the raster to 75% or 50% on each axis. Releasing the pointer requests the current frame at standard preview quality. The editor prefers a binary, straight-alpha 8-bit sRGB PNG. The original float frame stays separate from this display copy.

The 16-entry GPU pipeline cache also owns tile bindings. The CPU processes supersampled rows in complete sample groups, composites in associated linear light and sends only RGB through OCIO. The encoder reuses its input buffer. EXR readback still compares every pixel against the requested storage precision. Cached FFmpeg format descriptions are tied to the executable and never certify a particular output.

## Durability

Each dispatcher pass drains pending notifications and reads active jobs from the same project connections. Cross-project pages merge ordered keys from at most twelve databases at once. Larger scans retain up to `offset + limit` keys between batches and fetch payloads for the requested page. A reopened source must still match the record ID, row ID, ordering timestamp and filter. An ordinary work or timeline save refreshes its own human-readable files. Explicit project refresh reconciles all projections and reports manual edits.

The daemon owns a single dispatcher lock per workspace. Workers are independent process groups and continue after MCP or HTTP clients disconnect. Snapshot identity includes code, values, seed, settings, color config, package versions and numerical source fingerprint. Shared cached frames are checksummed before reuse.

A cancelled/failed/interrupted task can resume when its frozen identity still matches. Pixel files and manifests are atomically replaced. Existing output artifacts are immutable identities by job/path; retrying an export retains the job's frozen recipe.

## Interfaces

Conditional reads use opaque versions. The sequence version includes the saved timeline revision and referenced work pointers. Feedback versions cover the filtered list and subsequent acknowledgements or edits. Motion reads compare both source revision and review timestamp. Only consumers of a saved soundtrack may use the timeline revision to skip asset reads, since an unused import can change the asset list independently. Clients keep their current data on `unchanged=true` and use the original expected revision for writes.

stdio adapters proxy to the daemon. Streamable HTTP is mounted on the same local service. Tool results use generated input/output schemas, structured JSON, native image content and managed resource URIs. Native previews are bounded PNGs; original large media remain artifacts.

The React UI is another client. Native selects keep OS ownership. Media uses a same-site HttpOnly cookie; mutations use in-memory bearer tokens and local-origin checks. Local clients read their descriptor from the workspace. Export paths are constrained to declared roots.

## Limits

macOS/Metal is the validated primary target. Outputs are offline; source scenes are 2D/procedural. Float32 GPU time has finite precision, while file timestamps use rational timebases. A codec's decoded storage depth may exceed its effective input precision. Image-sequence sidecars remain authoritative where consumers ignore header timing/color metadata.

## User-defined delivery

The delivery capability matrix resolves compatible container, codec, profile, depth, sampling, color, alpha, range, compression and quality choices using the installed native encoder pixel formats. The last changed field takes priority; compatible values survive. The workbench and model clients consume the same choices. Submission strictly validates the complete configuration and freezes resolved output descriptions without saving or looking up presets. The legacy DeliveryPreset representation remains an internal worker/output contract and compatibility API for older jobs and scripts.
