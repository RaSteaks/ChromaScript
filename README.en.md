<div align="center">

# ChromaScript

**Create images with code. Preview, color-manage and deliver them on your own machine.**

A procedural video workbench built on ACES 2.0 · One local service for the desktop app, MCP and CLI · Fully local rendering

![Platform](https://img.shields.io/badge/platform-macOS-000000?logo=apple&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![Node](https://img.shields.io/badge/Node.js-22.12+-5FA04E?logo=nodedotjs&logoColor=white)
![Color](https://img.shields.io/badge/color-ACES_2.0_·_OCIO-8A2BE2)
![License](https://img.shields.io/badge/license-AGPL--3.0-blue)

**English** · [简体中文](README.md)

[Features](#features) ·
[Desktop app](#desktop-app) ·
[Quick start](#quick-start) ·
[Authoring](#authoring) ·
[Color pipeline](#color-pipeline) ·
[Delivery](#delivery) ·
[Audio](#audio) ·
[MCP and CLI](#mcp-and-cli) ·
[Development](#development) ·
[FAQ](#faq)

</div>

---

## Features

| | |
| --- | --- |
| 🧪 **Three authoring engines** | WGSL shaders, Three.js float animation and React / Remotion SDR animation share one project, revision and delivery flow |
| 🎨 **Linear ACEScg workflow** | Masters carry no baked display transform, and alpha never enters color processing |
| 🖥️ **Live preview** | Live WGSL preview, frame-accurate timeline and a large-screen view; HDR preview on compatible displays |
| 📦 **Verifiable delivery** | EXR, ProRes, HEVC and H.264; the actual bitstream is read back and a verification report is written |
| 🔁 **Resumable jobs** | Jobs freeze source, color and environment, and resume only after their fingerprints are checked |
| 🔊 **Project audio** | Import, local synthesis, SoundFont scores and optional cloud narration and music, mixed into the delivery |
| 🤖 **Callable by models** | Every capability has an equivalent MCP tool and CLI command, backed by one operation registry |

All rendering happens offline on your machine. Cloud audio sends requests only when you call it and have configured a key.

## Architecture

```mermaid
flowchart LR
    APP["Tauri 2 desktop<br/>Service lifecycle · Job events"] --> UI
    APP --> API
    UI["Editor WebView<br/>React · CodeMirror"] --> API
    MCP["MCP clients"] --> API
    CLI["CLI<br/>chromascript"] --> API
    API["Shared operation registry"] --> SVC["Local service<br/>scheduler · SQLite revisions"]
    SVC --> GPU["WGSL rendering<br/>wgpu"]
    SVC --> MOT["Animation rendering<br/>Chrome / Chromium"]
    GPU --> OCIO["OpenColorIO<br/>ACES 2.0"]
    MOT --> OCIO
    OCIO --> ENC["FFmpeg encoding<br/>EXR · video"]
    ENC --> OUT[("Export directory<br/>deliverables · reports")]
```

The desktop app subscribes to job events in the background and reads summaries on demand. The editor requests a compact capability list at startup, loads the tool catalogue when the MCP panel opens and checks encoders when the animation delivery panel opens. Timeline and work synchronization support conditional reads. Saves still use revision IDs for conflict detection.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [DESIGN.md](DESIGN.md) and [UX-CONTRACT.md](UX-CONTRACT.md).

## Desktop app

Open `ChromaScript.app` on an Apple silicon Mac. The app includes Python, Node, headless Chrome for rendering, FFmpeg and ffprobe. The default workspace is `~/Library/Application Support/ChromaScript/workspace`. Choose **文件 → 打开工作区…** (File → Open Workspace) to use an existing directory in place.

The app recognizes existing workspaces and asks before initializing an ordinary folder. If it finds a conflicting file such as an unrelated `server.json` or `state.sqlite3`, choose another directory. A running CLI service without editor assets can keep serving CLI and MCP clients. The launch screen offers to replace it with the bundled service.

While scrubbing, the playhead follows the pointer. WGSL previews can lower their display resolution and return to the exact source frame at standard preview quality on release. Python animations keep their script canvas dimensions. During sustained contention, supported exports can briefly yield between frames. Delivery resolution, sampling, frame rate and color settings stay unchanged.

The desktop editor and Dock share job events and reconcile after reconnection. Each reconnection selects native notifications or the local event stream again. If the code editor fails to load, continue editing in plain text and retry in place.

`list_job_summaries` scans summaries in database and job ID order. Omit `cursor` initially, then pass `next_cursor` unchanged until it is `null`. Use `active_only=true` to return queued and running jobs only. Older services retain the original query path. `list_jobs` accepts optional `summary`, `active_only` and `job_ids` and still returns full jobs by default. `render_live_preview` accepts an optional `quality` of `standard`, `reduced` or `draft`. A `busy` hint from `report_preview_activity` expires after one second.

Finish active exports before changing the renderer runtime or keep the matching app available. Rebuilding preserves the previous same-named app and disk image in `build/previous/`.

Run `scripts/build-app.sh` at the repository root to build the macOS arm64 app. The script outputs `build/ChromaScript.app` and a DMG in the same directory. Move the app to its intended location, then choose **帮助 → 安装命令行工具…** (Help → Install Command Line Tool) to create `~/.local/bin/chromascript`. Add `~/.local/bin` to PATH and run `chromascript call check_environment` to see the resolved tool paths and their sources.

**帮助 → 拷贝 MCP 配置** (Help → Copy MCP Configuration) copies a configuration for the current installation. With the CLI installed, the configuration looks like the example below. Replace the example username with your macOS username.

```json
{
  "mcpServers": {
    "chromascript": {
      "command": "/Users/your-name/.local/bin/chromascript",
      "args": ["mcp"]
    }
  }
}
```

The CLI and MCP connect to or start the workspace service even when the app window is closed. App windows open a session using a single-use launch link. Opening the loopback address directly displays a prompt to open the app.

## Quick start

### Requirements for running from source

| Dependency | Requirement |
| --- | --- |
| OS | macOS |
| Python | 3.12 |
| Node.js | 22.12+ |
| FFmpeg | `ffmpeg` and `ffprobe` on PATH, with the `libx264`, `libx265`, `prores_ks` and `dnxhd` encoders and the `zscale` filter |
| Browser | Chrome or Chromium for animation export; set a custom path with `CHROMASCRIPT_CHROME` |
| Optional | FluidSynth, for `create_music` |

### Install and run

```sh
cd /absolute/path/ChromaScript   # replace with your checkout path

./install.sh   # first install, and after every update: creates .venv, installs dependencies, builds the web app
./start.sh --dev-browser-access  # allow a development browser to open the local UI
```

Open [http://127.0.0.1:8765](http://127.0.0.1:8765), create a project and add a blank scene. Press `Ctrl+C` to stop the service.

Use `--workspace <path>` to select a workspace or `--port <port>` to change the default port of 8765. With no workspace argument, the CLI checks `CHROMASCRIPT_WORKSPACE`, the desktop configuration, then the source checkout’s `workspace/`. An installed copy falls back to the default desktop workspace. The desktop configuration is stored at `~/Library/Application Support/ChromaScript/config.json`. Set `CHROMASCRIPT_CONFIG` to use another absolute path.

## Authoring

| Engine | Good for | Output path |
| --- | --- | --- |
| **WGSL** | Procedural graphics, color experiments, parametric animation | Linear ACEScg → image sequence / video |
| **Three.js float**<br/>`three-float-v1` | HDR graphics, lighting, multi-chapter animation | RGBA32F → ACEScg EXR / video |
| **React SDR**<br/>`remotion-sdr-v1` | Text, DOM, SVG, ThreeCanvas | sRGB screenshots → SDR video |

```mermaid
flowchart LR
    A["① Scene"] --> B["② Edit and preview"] --> C["③ Delivery settings"] --> D["④ Jobs and results"]
```

- **WGSL**: `shade(ctx)` returns straight (non-premultiplied) linear ACEScg RGBA. RGB may be negative or above 1; alpha is 0–1.
- **Three.js float**: `three` is the only external package; local resources are available through `chromascript:assets`. The default export is a synchronous or async `createScene({width, height, frames, fps, frameRate})`, returning `{scene, camera, update}`. Pick the authoring space with `source_color_space` (`Linear Rec.709 (sRGB)`, `Linear Rec.2020`, `ACEScg` or `ACES2065-1`; new scenes default to linear BT.2020). One scene can be split into chapter files with `files`; see the [multi-file example](examples/motion-chapters/README.md).
- **React SDR**: React, Remotion, ThreeCanvas and Three.js imports are allowed. SDR provides no float master.

**Local glTF / GLB models**: HTTP, MCP and CLI share `import_motion_gltf(scene_id, expected_revision_id, name, path)`. Import embeds the model, local buffers and textures into a new revision's `assets`, so moving the original files does not break rendering. Source reads them with `getGLTF` (SDR) or `await loadGLTF` (float factories) from `chromascript:assets`. Assets travel with historical revisions, job snapshots and deliveries. Supported source engines are React SDR and linear Rec.709 float; Draco, Meshopt and KTX2/Basis compression are currently unsupported. Each source graph supports 16 assets; embedded JSON including retained layers is limited to 64 MiB. See the [local model guide](examples/motion-assets/README.md) for calls, examples and color/animation constraints.

[examples/](examples/README.md) has six scenes (exposure ramp, wide-gamut gradient, shapes and transparency, spiral particles, procedural noise, animated chart) and sample call parameters for the other operations.

## Color pipeline

The following pipeline applies to **WGSL and the Three.js float engine**. Images are generated and composited in linear floating point: WGSL uses ACEScg directly, while Three uses its chosen authoring space before conversion to ACEScg. Previews and display deliveries each apply one ACES output transform. EXR masters have no display look baked in, so the same scene data can produce SDR, HDR or a grading intermediate.

React SDR uses a separate 8-bit sRGB screenshot path. Compositing and downsampling happen in display-linear sRGB light, without an ACES scene output transform or a float master.

```mermaid
flowchart LR
    IN["① Input<br/>WGSL · Three RGB<br/>Hex / CSS · color params"] --> W["② Working space<br/>linear · float32"]
    W --> S["③ Sampling<br/>averaged in linear<br/>premultiplied space"]
    S --> C["Convert to linear ACEScg<br/>color-space conversion only"]
    C --> M["④ Master<br/>ACEScg EXR"]
    C --> O["⑤ ACES rendering transform<br/>SDR 100 / HDR 1000 nits"]
    O --> E["⑥ Display encoding<br/>target gamut · transfer function"]
    E --> V["⑦ Video packaging<br/>YCbCr · color tags"]
    V --> R(["⑧ Read-back verification"])
```

| Stage | Behavior |
| --- | --- |
| **Input** | WGSL return values are read as linear ACEScg; numeric Three RGB is read in the chosen authoring space (`source_color_space`). Hex / CSS colors are read as sRGB and converted in. WGSL color parameters are converted from their declared `color_space` to linear ACEScg. Do not bake tone mapping or display encoding into code |
| **Working space** | Linear float32, keeping negative values and highlights above 1: ACEScg for WGSL, the chosen authoring space for Three animation (default linear BT.2020). Alpha **never enters OCIO** |
| **Sampling** | Averaged in linear premultiplied RGB / alpha, then unpremultiplied. WGSL defaults to 4 samples; Three animation defaults to 2×2 spatial sampling |
| **Master** | Float read-back → OCIO conversion to ACEScg (alpha bypassed) → EXR, with no display look baked in |
| **ACES rendering transform** | Tone mapping and gamut processing use the target peak luminance and limiting gamut. Video without alpha is first composited over black in linear light |
| **Display encoding** | Encodes for the target gamut and transfer function. Switching between pure Gamma 2.2/2.4/2.6 within the same SDR rendering view changes only display encoding; switching between SDR and HDR changes the rendering view |
| **Video packaging** | In the CPU reference path, SDR/PQ is clamped to 0–1 and quantized to 16-bit RGB first; HLG Limited YCbCr keeps float32 RGB through matrix and range conversion. The GPU video path quantizes and packs YCbCr after float processing. Encoding writes the corresponding color tags |
| **Verification** | Reads back the actual primaries, transfer, matrix and range, then decodes strictly. ACEScct intermediates also have their explicit declaration checked. Verification mismatches fail explicitly |

Steps ⑤ ACES rendering and ⑥ display encoding together form the complete **ACES Output Transform**; display encoding is not applied twice. sRGB, PQ and HLG are not single power-law exponents.

The HLG Limited YCbCr path preserves super-whites within its actual storage code range. Values outside that range, or HLG values that Full/RGB integer outputs cannot represent, are rejected. Selecting Limited alone does not guarantee super-white preservation in every encoding path.

### Configuration and output spaces

The pipeline extends OpenColorIO's built-in CG config `cg-config-v4.0.0_aces-v2.0_ocio-v2.5` with HLG and selected pure-gamma display encodings. The base config has no HLG display, so OCIO's official built-in transform `DISPLAY - CIE-XYZ-D65_to_REC.2100-HLG-1000nit` fills the gap. `list_color_spaces` and `list_output_transforms` return the extended config's checksum, available spaces and output views; `convert_colors` converts 1–4096 RGB samples per call.

| Output | Gamut / transfer | ACES rendering view |
| --- | --- | --- |
| `sRGB` | Rec.709 / sRGB | SDR 100 nits, Rec.709 limiting gamut |
| `Rec.709` | Rec.709 / BT.1886 (Gamma 2.4 at ideal black) | SDR 100 nits, Rec.709 limiting gamut |
| `Display-P3` | P3-D65 / sRGB | SDR 100 nits, P3-D65 limiting gamut |
| `PQ` | Rec.2020 / ST 2084 | HDR 1000 nits, Rec.2020 limiting gamut |
| `P3-PQ` | P3-D65 / ST 2084 | HDR 1000 nits, P3-D65 limiting gamut |
| `HLG` | Rec.2020 / ARIB STD-B67 | Shares PQ's HDR 1000-nit rendering with a Rec.2020 limiting gamut |
| `ACEScg` · `ACES2065-1` · `ACEScct` | AP1 linear · AP0 linear · AP1 log | Pure color-space conversion, no display rendering |

The HLG implementation takes the PQ view result and re-encodes it through the CIE XYZ D65 display reference space into HLG, without another tone map. The 100/1000-nit values are the current rendering views' target peaks, not intrinsic luminance limits of the transfer-function names.

The table lists the main pixel transforms, not support for every container. Standard video deliveries require exact standardized gamut and transfer tags, so pure Gamma 2.4/2.6 video combinations are disabled rather than substituted with notes or incorrect tags.

**The ACEScct ProRes 4444 grading intermediate is an explicitly declared exception.** Standard primaries and transfer tags are unspecified (MOV `colr=2/2/1`, where BT.709 identifies only the YCbCr packing matrix). A MOV declaration and `color-encoding.json` record AP1/D60, ACEScct and the data range. Resolve imports require manually selecting ACEScct and Video data levels; declaration verification does not certify automatic recognition or an in-app import. Consult the delivery panel, `get_delivery_options` or the animation-specific `get_motion_delivery_options` for available combinations.

> [!IMPORTANT]
> - **A tag is not a conversion.** Tagging a Rec.709 picture as P3 does not create a wider gamut. Changing only `source_color_space` reinterprets the numbers; use `upgrade_motion_scene` to preserve color.
> - **The preview is not a monitor.** The WGSL web preview always uses the ACES 2.0 sRGB SDR transform, independent of delivery settings, and says nothing about true luminance or full gamut.

## Delivery

Each submission freezes the source, audio track, color configuration and rational frame rate. After export, the actual codec, bit depth, sampling and color tags are read back.

| Capability | Details |
| --- | --- |
| **EXR master** | ACEScg, 16 / 32-bit, ZIP compression |
| **Video** | HEVC Main10, H.264, Apple ProRes 422 HQ, and a ProRes 4444 ACEScct 12-bit grading intermediate |
| **Video only** | Frames go straight into the encoder; no EXR is written |
| **Hardware encoding** | VideoToolbox is tested at submission; auto mode freezes a software plan if it fails. ProRes 422 HQ offers an explicit choice of software (prores_ks) or the device's ProRes engine, detected on the export page, with no automatic fallback |
| **Parallel rendering** | Float animation can use 1 / 2 / 4 workers (`output.render_workers`) |
| **Disk estimate** | `estimate_motion_render` estimates deliverable size and peak disk use |
| **Export directory** | Any writable directory or external drive; existing files are never overwritten |

For full fields and limits, read the built-in docs: `get_documentation(topic="motion")` and `topic="motion-color"`. For DaVinci Resolve import settings, see [docs/RESOLVE_IMPORT.md](docs/RESOLVE_IMPORT.md).

## Audio

The Sound stage has direction auditions, a timeline and audio assets. Deliveries mix the frozen track revision and add an exact-length `audio.wav`. Assets are stored as 48 kHz stereo 32-bit PCM WAV.

| Source | Operation | Notes |
| --- | --- | --- |
| Import | `import_audio` | Local absolute path or Base64, up to 128 MiB |
| Local synthesis | `create_audio` | Sine, triangle, noise and timed events |
| SoundFont score | `inspect_soundfont` · `create_music` | Local SF2 + FluidSynth, up to 15 parts |
| Cloud narration | `generate_speech` | OpenRouter Gemini TTS / OpenAI Realtime, **may cost money** |
| Cloud music | `generate_music` | OpenRouter Lyria, optional reference images, **may cost money** |
| Cloud analysis | `analyze_media` | Gemini text / audio analysis, **may cost money** |
| Local review | `review_audio` | Connects to a local llama.cpp-compatible server |

Arrange the track with `get_project_audio` → `set_project_audio(expected_revision_id, timeline)`. Production guidelines come from `get_audio_guidelines(project_id)`.

### Cloud audio setup

Cloud features are off by default. Copy `.env.example` to `.env` and add your key:

```sh
cp .env.example .env && chmod 600 .env
```

```dotenv
OPENROUTER_API_KEY=your-openrouter-key
OPENROUTER_TTS_MODEL=google/gemini-3.8-flash-tts
OPENROUTER_TTS_VOICE=Kore
OPENROUTER_MUSIC_MODEL=google/lyria-3-pro-preview
OPENROUTER_ANALYSIS_MODEL=google/gemini-3.8-flash
OPENROUTER_REQUIRE_ZDR=true
# Optional direct OpenAI speech
OPENAI_API_KEY=your-openai-key
OPENAI_TTS_MODEL=gpt-realtime-2.1-mini
OPENAI_TTS_VOICE=marin
```

- Precedence: service process environment > `<workspace>/.env` > `<workspace parent>/.env`.
- OpenRouter requests require zero data retention (ZDR) and deny data collection by default. With no compliant provider they fail rather than downgrade. OpenAI retention follows account data controls; this application does not verify whether an account has ZDR enabled.
- Every call needs an `idempotency_key`; retrying with the same key returns the existing result and does not bill twice.
- Selecting OpenAI sends scripts and delivery directions directly to OpenAI; other cloud features use OpenRouter and its providers. Never give keys to an agent, enter them in the web interface or commit them to Git.
- Raw production records are kept, unencrypted, in `speech-sources/`, `music-sources/` and `analysis-sources/`.

In the web interface, open Sound → Audio assets → Cloud speech, choose a provider, enter the script, delivery directions and voice, then confirm the potentially billable generation. Audition the generated asset before adding and saving it to the timeline. Provider changes retain drafts. “Check this result” only reads existing records and never generates speech.

MCP, CLI and HTTP share `get_speech_config(provider="openai")`, `generate_speech(request={provider:"openai",text:"Verbatim script",…},…)` and the read-only `get_speech_request(project_id,idempotency_key)`. Omitting provider preserves OpenRouter. OpenAI supports `gpt-realtime-2.1-mini` (default) and `gpt-realtime-2.1`, ten built-in voices and PCM output; `marin` is the default voice, with alternatives including `cedar`. Retained source audio uses confirmed 24 kHz mono 16-bit PCM. Managed 48 kHz stereo 32-bit PCM is resampled storage, not model precision. Listen to check the model's verbatim reading; completion does not certify transcript accuracy, exact alignment or live calling.

## MCP and CLI

### Connect an MCP client

Run `./install.sh` first, then run one of these from the repository root. Paths come from the current directory, so there is nothing to replace.

**Claude Code**

```sh
claude mcp add chromascript -- "$PWD/.venv/bin/chromascript" --workspace "$PWD/workspace" mcp
```

Add `-s user` to make it available in every project; by default it applies to the current project only.

**Codex**

```sh
codex mcp add chromascript -- "$PWD/.venv/bin/chromascript" --workspace "$PWD/workspace" mcp
```

**Let an agent do it**: send this to Claude Code or Codex.

> In the ChromaScript repository root, run `./install.sh` (skip it if already installed), then register this repository as an MCP server named chromascript. The command is the absolute path of `.venv/bin/chromascript`, and the arguments are `--workspace <absolute repository path>/workspace mcp`. After adding it, list the configured MCP servers to confirm it appears, and remind me to restart the client.

**Other clients**: add this to the client's config, replacing both placeholder paths.

```json
{
  "mcpServers": {
    "chromascript": {
      "command": "/absolute/path/ChromaScript/.venv/bin/chromascript",
      "args": ["--workspace", "/absolute/path/ChromaScript/workspace", "mcp"]
    }
  }
}
```

The service started by MCP accepts desktop sessions and authenticated local clients. It uses the saved port for the matching desktop workspace and defaults to 8765 for other workspaces. Native MCP tools wrap their arguments as `{"request": {...}}`; HTTP and CLI arguments stay flat. After upgrading the code, restart the service and reconnect MCP.

While the service runs, read the calling conventions with `get_documentation(topic=...)` or the MCP resource `chromascript://docs/<topic>`. Topics: `scene`, `workflow`, `motion`, `motion-color`, `subtitles`, `audio`, `auditions`.

Subtitles support Chinese, English and bilingual output as separate UTF-8 SRT files. Never burn them into video or EXR masters.

Read `get_project_subtitles(project_id)`, then save with `set_project_subtitles(project_id, expected_revision_id, subtitles)`. `subtitles.tracks` replaces the complete selected list, with at most one track per mode (`zh` / `en` / `zh-en`). Each contains original rational `fps`, total `frames`, and `cues` (`start_frame` inclusive, `end_frame` exclusive, `zh` / `en` text). An empty list disables subtitles for future deliveries while retaining historical revisions.

Managed SRTs and source JSON live under `workspace/项目/<project-folder>/字幕/<revision>/`; the API returns actual absolute paths. Legacy layouts use `workspace/subtitles/<project-id>/` and move these files during project-folder migration. Edit through the API: new deliveries reject manually changed SRT files that no longer match saved content.

Submitting a delivery automatically freezes the selected subtitle revision and copies `subtitles.zh.srt`, `subtitles.en.srt` and/or `subtitles.zh-en.srt` to each output folder and its delivery manifest. The `delivery-archive` artifact streams the complete folder as `delivery.zip`; float master ZIPs also include subtitles. Find artifacts with `get_job` and use their download links or `export_artifact`. Later edits do not alter queued or completed deliveries; use a new idempotency key after changing subtitles.

Changing output fps alone preserves subtitle times. WGSL `start_frame/frames` trims clip cues and shift them to output zero; speed changes or reordered edits require updated cues. `export_subtitles(spec, destination)` remains an ad hoc SRT utility that neither saves nor selects project subtitles. Read the full guide with MCP `chromascript.get_documentation` using `{"request":{"topic":"subtitles"}}`, or the CLI:

```sh
.venv/bin/chromascript call get_documentation --arguments '{"topic":"subtitles"}'
```

### Command line

Use `.venv/bin/chromascript` from the repository root:

| Command | Purpose |
| --- | --- |
| `serve` | Start the web and HTTP service |
| `mcp` | Start the MCP stdio adapter |
| `doctor` | Check the local environment |
| `operations` | List every shared operation |
| `call <operation> --arguments <JSON or @file>` | Call any shared operation |
| `preview` · `render` · `inspect` | Preview a scene, render, inspect a result |
| `resume <job-id>` | Resume an interrupted job |

```sh
.venv/bin/chromascript call list_motion_templates
.venv/bin/chromascript call estimate_motion_render --arguments '{"settings":{"width":3840,"height":2160,"frames":300,"fps":{"numerator":60,"denominator":1}},"output":{"master_bit_depth":32,"video":"none","render_scale":2}}'
```

## Data and storage

Source checkouts with no workspace configuration use the Git-ignored `workspace/` directory. An empty workspace starts with the shared `state.sqlite3` database. Keep `server.json` private because it contains the service access token.

Use `chromascript call get_project_storage` to check the layout. For `legacy`, stop editing and wait for active work to finish, then run `chromascript call migrate_workspace_storage` to enable project folders. Migration keeps a rollback backup and reports missing files. Review that report before relying on the new layout.

With `project-folders-v1`, each project’s `project.sqlite3` holds its revisions. Back up a project with `export_project_folder` and check `missing_paths`. To back up an unmigrated workspace, stop the service and copy the entire workspace. Back up external deliveries separately. Use `clone_project` for an independent project identity.

### Independent output frame rate and temporal sampling

The animation's `fps / frames` remain its authoring timebase. Choose an output rate under delivery settings for a temporary 30fps export; `output.fps=null` inherits the project. A 600-frame / 60fps source becomes 300 frames / 30fps, preserving its 10-second timing.

`output.temporal_samples=1` holds the preceding source frame; `4 / 8 / 16` integrate centered shutter samples (`output.shutter_angle`, default 180°). Source code must be deterministic and seekable at fractional source frames, without per-call motion accumulation. Non-integral durations round output count up, holding the tail for less than one output frame; the actual duration is reported.

Output review renders 1–60 frames with final spatial/temporal sampling, then resizes sRGB display copies for one-shot playback at the output rate. It creates no jobs/revisions and marks retained images stale when settings change. Review is before codec compression and does not represent HDR display appearance.

HTTP, MCP and CLI share `get_motion_time_plan`, `render_motion_output_preview`, optional `output` on `render_motion_frame`, and `submit_motion_render`. Example output arguments:

```json
{"output":{"fps":{"numerator":30,"denominator":1},"temporal_samples":8,"shutter_angle":180,"master_bit_depth":32,"video":"srgb"}}
```

## Development

```sh
# Backend
.venv/bin/python -m pytest tests/test_rendering.py tests/test_live_preview.py -q
.venv/bin/ruff check src tests
.venv/bin/mypy src

# Frontend
npm --prefix frontend run test:unit
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run build
```

Web end-to-end tests use headless Playwright WebKit. Start a separate test workspace first:

```sh
test_dir="$(mktemp -d)"
CHROMASCRIPT_CONFIG="$test_dir/config.json" .venv/bin/chromascript --workspace "$test_dir/workspace" serve --port 8876 --dev-browser-access
# In another terminal:
CHROMASCRIPT_URL=http://127.0.0.1:8876 npm --prefix frontend run test:e2e -- tests/live-preview.spec.ts
```

Export pipeline tests and benchmark:

```sh
.venv/bin/python -m pytest tests/test_export_pipeline.py tests/test_frame_manifest.py -q
.venv/bin/python scripts/benchmark_exports.py --baseline-ref BASELINE_COMMIT --output /tmp/chromascript-export-benchmark
```

After editing `DESIGN.md`, a script regenerates the UI tokens; commit both together. Contribution conventions are in [AGENTS.md](AGENTS.md) and [UX-CONTRACT.md](UX-CONTRACT.md).

## FAQ

<details>
<summary><strong>The service won't start, or the web page won't open?</strong></summary>

Read the error in the terminal that launched it. If it reports an incomplete install, run `./install.sh`. If the port is taken, run `./start.sh --port 8766`.
</details>

<details>
<summary><strong>The UI didn't change after an update?</strong></summary>

Run `./install.sh` again, restart the service and refresh the page. If the existing `.venv` is incompatible, move that directory away before installing.
</details>

<details>
<summary><strong>Export options are unavailable, or rendering fails?</strong></summary>

Run `.venv/bin/chromascript doctor` and read the job error. If an encoder or filter is missing, install a complete FFmpeg and restart the service.
</details>

<details>
<summary><strong>Colors look different after importing into DaVinci Resolve?</strong></summary>

Check the input color space, gamma and data level against the delivery report. See [Resolve import notes](docs/RESOLVE_IMPORT.md).
</details>

<details>
<summary><strong>How do I continue after an interrupted render?</strong></summary>

Run `.venv/bin/chromascript resume <job-id>`. Resuming checks the source, color configuration, GPU backend and runtime fingerprint; if any of them changed it is refused and the job must be resubmitted.
</details>

<details>
<summary><strong>How do I change the data or export directory?</strong></summary>

Use `./start.sh --workspace /path/to/data` for data. Choose the export directory in the delivery panel, or type any writable absolute path.
</details>

## License

[AGPL-3.0](LICENSE) © 2026 RaSteaks
