# Sequence editor contract (2026-12-08)

ChromaScript is moving from "one source generates one whole video" to an NLE-style
editor: many clips, each backed by one saved work (WGSL scene, Three.js float,
React SDR or Python numpy animation), spliced on a multi-track timeline into one
video. This file is the shared HTTP/MCP/CLI contract between backend and frontend.
Every capability below is a registry operation (`@operation`), so HTTP, MCP
(`chromascript.<name>`) and CLI (`chromascript call <name>`) stay equivalent.

## Time

- A sequence owns one rational `fps` (`MotionRate`) plus `width`/`height`.
- Video clip positions are **integer sequence frames**. A clip shows source frames
  `source_start_frame … source_start_frame + duration_frames - 1`, sampled at
  the sequence rate: source time `t = (source_start_frame + k) * fps.denominator / fps.numerator`.
- Audio stays in the existing `get_project_audio` / `set_project_audio` timeline
  (seconds, sample-accurate). The UI snaps audio edits to sequence frame boundaries
  computed from the exact rational rate, but storage stays in seconds.

When the editor inserts or overwrites the first video clip in a never-saved
sequence, it reads the current work revision and adopts its authored raster and
exact frame rate before calculating clip duration. The insertion point, playhead
and in/out marks snap to the nearest frame at the same time on the new clock.
An explicit format choice (including a return to the default preset) can be saved
on an empty sequence. That choice, a previous video insertion, or a saved revision
fixes the format. Undo restores the prior draft, format choice and positions on
the original clock. WGSL works take their raster and frame rate from the sequence.
When aspect ratios differ, the clip inspector can match the whole sequence’s
raster while preserving its clock and edit points. Both actions edit the draft.
HTTP, MCP and CLI use the same revision-checked `set_project_sequence` to save
the chosen dimensions, rational rate and clips together.

WGSL program-monitor requests use `render_live_preview` with `sequence_canvas: true`, the sequence width, height and fps, and the clip source frame. The daemon bounds the preview raster while preserving the logical canvas for the shader.

## Records

`sequence` record, one per project, id = project id (owned like `audio_timeline`):

```jsonc
{
  "project_id": "…",
  "revision_id": "0",            // "0" when never saved
  "sequence": {
    "width": 1920, "height": 1080,
    "fps": { "numerator": 30, "denominator": 1 },
    "tracks": [                   // index 0 = V1 (bottom); higher tracks composite over lower
      { "name": "V1", "enabled": true, "clips": [
        { "id": "c_…",            // client-generated, ^[A-Za-z0-9_-]{1,64}$, unique per sequence
          "work": { "kind": "motion_scene" | "scene", "id": "…" },
          "start_frame": 0,        // ≥0, sequence frames
          "source_start_frame": 0, // ≥0, in-point inside the work
          "duration_frames": 90,   // ≥1
          "label": "" }            // optional, ≤120 chars
      ] }
    ]
  }
}
```

Validation: 1–8 tracks, ≤256 clips per track, clips on one track never overlap,
clip ids unique across tracks, works exist and belong to the project. Gaps are
allowed (rendered as transparent black). Splitting a clip keeps the same `work`
(both halves follow later edits of that work, like NLE media). The UI offers
"duplicate as independent work" when a work is used by several clips.

## Operations

| name | serialized | purpose |
|---|---|---|
| `get_project_sequence(project_id)` | no | Returns the record above plus `works`: `{ "<kind>:<id>": { kind, id, name, engine, revision_id, frames, fps, width, height, missing } }` for every referenced work. |
| `set_project_sequence(project_id, expected_revision_id, sequence)` | yes | Revision-checked replace inside one SQLite transaction; `revision_conflict` carries `current_revision_id`. |
| `duplicate_work(project_id, kind, work_id, name?)` | yes | Copies a scene/motion work's current revision into a new independent work; returns `{kind, id, revision_id, name}`. The UI then rewrites one clip to point at it. |
| `get_audio_peaks(project_id, asset_id, buckets)` | no | `buckets` 16–8192. Returns `{asset_id, duration_seconds, sample_rate, buckets, peaks: [[min,max] per bucket, channel-merged, linear −1…1]}`. Cached by asset sha256. Display aid only; never a loudness claim. |
| `send_clip_feedback(project_id, sequence_revision_id, clip_id, message, frame?)` | yes | Creates a pending feedback item for a clip in the **saved** sequence revision (stale revision → `revision_conflict`). Records the work ref and its current `revision_id` as `base_revision_id`; `frame` is the sequence playhead, stored with the derived `source_frame`. `message` 1–4000 chars. |
| `list_clip_feedback(project_id, status?, clip_id?, limit=50, offset=0)` | no | Newest first. |
| `wait_for_clip_feedback(project_id?, after?, timeout_seconds=25)` | no | Long poll (1–50 s). Returns `{items, cursor}` of feedback with sequence number greater than `after` (any status), or an empty list on timeout. |
| `update_clip_feedback(feedback_id, status, note?, result_revision_id?)` | yes | Agent-side state: `claimed` → `resolved` / `dismissed`. `resolved` requires the work's current revision ≠ `base_revision_id` and records `result_revision_id`. |

Feedback item:

```jsonc
{ "id": "…", "seq": 17, "project_id": "…", "clip_id": "c_…",
  "sequence_revision_id": "…", "work": { "kind": "motion_scene", "id": "…" },
  "base_revision_id": "…", "frame": 42, "source_frame": 12,
  "message": "…", "status": "pending" | "claimed" | "resolved" | "dismissed",
  "note": "", "result_revision_id": null,
  "created_at": "…", "updated_at": "…", "delivered_at": null }
```

### Delivering feedback to agents

1. The daemon stores feedback durably (source of truth). Nothing is lost if no agent is connected.
   Omitting the feedback frame targets the whole clip and leaves both frame fields null. An explicit frame must lie inside its half-open range.
   Sending and updating return the feedback item directly. Listing returns `{items, total, limit, offset}`.
   Delivery is independent of the pending → claimed → resolved/dismissed workflow.
2. **Claude Code channel**: the MCP stdio server declares the experimental
   `claude/channel` capability and, per session, long-polls `wait_for_clip_feedback`
   and emits `notifications/claude/channel` with `content` = a self-contained
   instruction (edit only that work via `update_motion_scene`/`update_scene`, then
   `update_clip_feedback`) and `meta` = `{feedback_id, project_id, clip_id, work_kind, work_id}`.
   The adapter calls `get_clip_feedback_channel_state()` once per connection for the workspace high-water
   mark and undelivered pending items through that cursor, as `{items, cursor}`.
   After receiving a notification the agent calls `mark_clip_feedback_delivered(feedback_id)`; this
   idempotently timestamps receipt. Writing the notification alone leaves it eligible for replay. A disconnect between notification and acknowledgement
   can cause a replay, so claim by feedback ID before editing.
   Configure the channel server command with `chromascript --workspace <path> mcp --claude-channel`. Plain `mcp` uses polling and leaves pending notifications available.
   Requires `claude --dangerously-load-development-channels server:<name>` (research preview).
3. Any other MCP client: call `wait_for_clip_feedback` in a loop, or `list_clip_feedback`.

Agents must edit **only** the referenced work, never the sequence or other works.

## Engines

`python-float-v1` uses a trusted local Python module. Define
`render(t: float, frame: int, width: int, height: int) -> numpy.ndarray`.
Return a finite float32 array with shape (height, width, 3) or (height, width, 4),
top row first, in the declared scene-linear source color space. RGB implies alpha
1. RGBA is straight alpha in [0,1]. Each call is seekable and deterministic.
Time in seconds is `frame * fps.denominator / fps.numerator`. The host launches
its locked interpreter with `-I`, a temporary source directory and a minimal
environment. Source imports are limited to NumPy, Pillow and revision-owned
Python modules in `files`. This is an offline authoring contract for trusted code.
Python isolation and the per-frame timeout do not provide an OS security sandbox.

Create with `create_motion_scene(project_id, engine="python-float-v1")` or use
`template_id="python"`. Save with `update_motion_scene(scene_id, spec, expected_revision_id)`.
Use `render_motion_frame(spec, frame=0)` for an sRGB PNG and original ACEScg
minimum/maximum statistics. Use `get_motion_delivery_options(engine="python-float-v1")`
for output choices. Python supports one worker, integer source frames and
1×/2×/4× spatial sampling. Rate conversion holds the preceding source frame.

## Sequence render

| Operation | Reply |
|---|---|
| `get_sequence_time_plan(project_id, expected_revision_id, output?)` | `{plan, settings, source_duration, output_duration}`, same fields and rational fps as `get_motion_time_plan`. |
| `estimate_sequence_render(project_id, expected_revision_id, output?, export_directory?)` | Same storage estimate object as `estimate_motion_render`, including `sufficient`, `destination_required_bytes`, `workspace_required_bytes` and free space. |
| `submit_sequence_render(project_id, expected_revision_id, output?, export_directory?, idempotency_key?)` | `{job, video_execution}`. Poll `get_job(job.id)`. Supply a stable request key for retry-safe submission. |

An omitted output selects 32-bit ACEScg EXRs. The frozen sequence controls raster
and frame rate. Specify `render_scale: 1`, `render_workers: 1`, `temporal_samples: 1`
and omit `fps` or match the sequence rate. The compositor uses reference CPU
processing. Select `master_bit_depth: 16 | 32 | null` and `video: none | srgb |
pq | hlg | prores-hq-srgb | prores-hq-pq | prores-hq-hlg`. Video requires an
even raster and an available encoder. A null master requires video. Duration
ends at the last clip end on any track, including muted tracks. A sequence with
no clips cannot be delivered. Enabled tracks composite bottom-up in premultiplied
linear ACEScg. Gaps are transparent black. Selected project SRT tracks are frozen at submission against the sequence timebase and included in the delivery folder and ZIP. The project soundtrack is mixed once
against the full sequence duration. Work source ranges use sequence fps and
dimensions, with composition duration extended when an in-point requires it.

For PQ/HLG, the host decodes straight screenshot RGB with the sRGB EOTF,
converts linear Rec.709/D65 to ACEScg and scales radiance before association.
With the pinned ACES 2.0 1000-nit views, neutral scene white scales of
1.96917063 (PQ) and 1.96916837 (HLG) give 203.00010 and 203.00006 cd/m²,
respectively. HLG is measured through the configured 1000-nit HLG display
conversion. EXR-only uses the PQ reference placement. SDR video uses the inverse
of its exact sRGB ACES view for screenshot inserts, so a subsequent forward view
recovers the original appearance within the view's invertible gamut. Alpha
bypasses both transforms. These placements also apply to the corresponding EXRs
when exporting masters and video together.

Inspect `verification.json` → `verification.sdr_mapping` for the view,
scene-linear scale, encoded neutral and measured output luminance (before codec
quantization); it is null for sequences without enabled SDR sources. The report
also records work revisions, observed renderer identities and actual file checks.
Sequence jobs have `job.kind="motion"`, `job.scene_id=project_id` and `snapshot.engine="sequence-v1"`. The source snapshot includes the audio revision and even muted clips. A resumed master job rechecks
frame hashes and producer identities before writing more frames. Video-only
retries begin at frame zero.

### Work thumbnails

`render_work_thumbnails(kind, work_id, revision_id, frames, height, canvas=null)`
is a non-serialized registry read. Pass `scene` or `motion_scene`, a saved
revision belonging to that work, 1–32 integer source frames, and a height
from 32 to 180 pixels. Motion frames must lie within the authored duration.
WGSL uses the optional logical canvas `{width,height,fps:{numerator,denominator}}`
(default 1920×1080 at 30/1). Motion uses its own canvas and clock.

The reply is `{work:{kind,id},revision_id,frames:[{frame,mime_type:"image/png",data,width,height}]}`.
`data` is base64 PNG. Width and height describe the actual display copy.
The preview raster preserves aspect ratio and is bounded to 512px wide; small motion sources keep their native size. Frame order and duplicates follow the request. Float sources use the sRGB ACES
view with straight alpha. React uses its SDR screenshot. The cache under
`cache/thumbnails` keys tiles by work, revision, source frame, height, canvas,
renderer/runtime and OCIO identity. Sparse frames share a renderer session
and browser batches share one workspace slot. Only cache files are written.

The endpoint is `POST /api/operations/render_work_thumbnails`. The CLI accepts
`chromascript call render_work_thumbnails --arguments @request.json`; the MCP
tool `chromascript.render_work_thumbnails` receives the same fields under `request`.
