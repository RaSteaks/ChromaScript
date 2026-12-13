/**
 * Pure sequence model and NLE edit operations (see docs/sequence-editor.md).
 *
 * Time: video clip positions are integer frames of the sequence's exact rational
 * rate. Audio clips stay in seconds (the saved audio timeline), so every audio
 * edit converts through the rational rate instead of a rounded frame duration.
 * Every function returns a new value; callers keep history and revision state.
 */

export type Rate = { numerator: number; denominator: number };
export type FramePosition = { frame: number; rate: Rate };
export type WorkKind = "scene" | "motion_scene";
export type WorkRef = { kind: WorkKind; id: string };
export type VideoClip = {
  id: string;
  work: WorkRef;
  start_frame: number;
  source_start_frame: number;
  duration_frames: number;
  label: string;
};
export type VideoTrack = { name: string; enabled: boolean; clips: VideoClip[] };
export type SequenceSpec = {
  width: number;
  height: number;
  fps: Rate;
  tracks: VideoTrack[];
};
export type WorkSummary = {
  kind: WorkKind;
  id: string;
  name: string;
  // A running pre-upgrade service may return null for untagged SDR revisions.
  engine: string | null;
  revision_id: string;
  // Motion works have a finite authored length; WGSL scenes are unbounded in time.
  frames: number | null;
  fps: Rate | null;
  width: number | null;
  height: number | null;
  missing: boolean;
};
export type SequenceReply = {
  project_id: string;
  revision_id: string;
  // Newer services include a token covering the sequence and work revisions.
  version?: string;
  sequence: SequenceSpec;
  works: Record<string, WorkSummary>;
};
export type AudioClip = {
  audition_id?: string | null;
  candidate_id?: string | null;
  asset_id: string;
  start_seconds: number;
  source_start_seconds: number;
  duration_seconds: number | null;
  gain_db: number;
};
export type AudioAsset = {
  id: string;
  name?: string;
  duration_seconds: number;
};

export const MAX_TRACKS = 8;
export const MAX_CLIPS_PER_TRACK = 256;
export const MAX_AUDIO_CLIPS = 32;

export const workKey = (work: WorkRef) => `${work.kind}:${work.id}`;

export function emptySequence(
  fps: Rate = { numerator: 30, denominator: 1 },
): SequenceSpec {
  return {
    width: 1920,
    height: 1080,
    fps,
    tracks: [{ name: "V1", enabled: true, clips: [] }],
  };
}

export function newClipId(): string {
  const random =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replace(/-/g, "")
      : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return "c_" + random.slice(0, 22);
}

/* ---------------------------------------------------------------- time */

// Exact conversions: seconds = frame × den / num. Never use a rounded 1/fps.
export const framesToSeconds = (frame: number, rate: Rate) =>
  (frame * rate.denominator) / rate.numerator;
export const secondsToFrame = (seconds: number, rate: Rate) =>
  Math.round((seconds * rate.numerator) / rate.denominator);
export const secondsToFrameFloor = (seconds: number, rate: Rate) =>
  // A tiny epsilon keeps exact boundaries (e.g. 1.0 s at 30/1) from flooring down.
  Math.floor((seconds * rate.numerator) / rate.denominator + 1e-9);

/** Map a nonnegative frame between rational clocks. Edit points snap to the
 * nearest frame (ties forward), while a source duration must round down. */
export function frameAtRate(
  position: FramePosition,
  target: Rate,
  rounding: "nearest" | "floor" = "nearest",
): number {
  const source = position.rate;
  if (
    source.numerator === target.numerator &&
    source.denominator === target.denominator
  )
    return position.frame;
  // Products of supported 32-bit rate components can exceed JS integer precision.
  const numerator =
    BigInt(position.frame) * BigInt(source.denominator) * BigInt(target.numerator);
  const denominator = BigInt(source.numerator) * BigInt(target.denominator);
  const bias = rounding === "nearest" ? denominator / 2n : 0n;
  return Number((numerator + bias) / denominator);
}

/** Non-drop-frame SMPTE-style label; NTSC rates count nominal (rounded-up) frames. */
export function formatTimecode(frame: number, rate: Rate): string {
  const nominal = Math.max(1, Math.ceil(rate.numerator / rate.denominator));
  const f = Math.max(0, Math.floor(frame));
  const ff = f % nominal;
  const totalSeconds = Math.floor(f / nominal);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor(totalSeconds / 60) % 60)}:${pad(totalSeconds % 60)}:${pad(ff)}`;
}

export const rateLabel = (rate: Rate) =>
  rate.denominator === 1
    ? `${rate.numerator}`
    : `${(rate.numerator / rate.denominator).toFixed(3).replace(/0+$/, "")}`;

/* ------------------------------------------------------------ lookups */

export const clipEnd = (clip: VideoClip) =>
  clip.start_frame + clip.duration_frames;

export function findClip(sequence: SequenceSpec, id: string) {
  for (let track = 0; track < sequence.tracks.length; track++) {
    const index = sequence.tracks[track].clips.findIndex((c) => c.id === id);
    if (index >= 0)
      return { track, index, clip: sequence.tracks[track].clips[index] };
  }
  return null;
}

export function sequenceDuration(
  sequence: SequenceSpec,
  audio: AudioClip[] = [],
  assets: AudioAsset[] = [],
): number {
  let end = 0;
  for (const track of sequence.tracks)
    for (const clip of track.clips) end = Math.max(end, clipEnd(clip));
  for (const clip of audio) {
    const seconds = clip.start_seconds + audioLength(clip, assets);
    end = Math.max(
      end,
      Math.ceil(
        (seconds * sequence.fps.numerator) / sequence.fps.denominator - 1e-9,
      ),
    );
  }
  return end;
}

// Saved tracks guarantee non-overlapping intervals, but clients can supply
// them in any order. Index the immutable clip array without reordering the
// draft, changing its revision comparison or retaining discarded undo entries.
const chronological = new WeakMap<VideoClip[], VideoClip[]>();
function clipsByStart(clips: VideoClip[]) {
  const cached = chronological.get(clips);
  if (cached) return cached;
  const ordered = sortClips(clips);
  chronological.set(clips, ordered);
  return ordered;
}

/** Find the first clip ending after the requested frame. A gap is not a hit. */
export function trackClipAt(clips: VideoClip[], frame: number) {
  const ordered = clipsByStart(clips);
  let start = 0;
  let end = ordered.length;
  while (start < end) {
    const middle = (start + end) >>> 1;
    if (clipEnd(ordered[middle]) <= frame) start = middle + 1;
    else end = middle;
  }
  const clip = ordered[start];
  return clip && clip.start_frame <= frame
    ? { clip, next: ordered[start + 1] }
    : null;
}

/** Top-most enabled clip at a frame; the program monitor shows this picture. */
export function clipAt(sequence: SequenceSpec, frame: number) {
  for (let track = sequence.tracks.length - 1; track >= 0; track--) {
    const t = sequence.tracks[track];
    if (!t.enabled) continue;
    const hit = trackClipAt(t.clips, frame);
    if (hit)
      return {
        track,
        clip: hit.clip,
        next: hit.next,
        sourceFrame: hit.clip.source_start_frame + frame - hit.clip.start_frame,
      };
  }
  return null;
}

/** Maximum source frames a work can supply at the sequence rate (null = unbounded). */
export function workSourceLimit(
  summary: WorkSummary | undefined,
  rate: Rate,
): number | null {
  if (!summary || summary.frames === null || !summary.fps) return null;
  return Math.max(
    1,
    frameAtRate({ frame: summary.frames, rate: summary.fps }, rate, "floor"),
  );
}

const sortClips = (clips: VideoClip[]) =>
  [...clips].sort((a, b) => a.start_frame - b.start_frame);

function withTrack(
  sequence: SequenceSpec,
  track: number,
  clips: VideoClip[],
): SequenceSpec {
  return {
    ...sequence,
    tracks: sequence.tracks.map((t, i) =>
      i === track ? { ...t, clips: sortClips(clips) } : t,
    ),
  };
}

/* ------------------------------------------------------------ editing */

/**
 * Overwrite edit (Premiere "." / Resolve F10): clears [start, end) on a track by
 * trimming, splitting or removing the clips underneath, then places `clip`.
 */
export function overwriteClip(
  sequence: SequenceSpec,
  track: number,
  clip: VideoClip,
): SequenceSpec {
  const start = clip.start_frame;
  const end = clipEnd(clip);
  const kept: VideoClip[] = [];
  for (const other of sequence.tracks[track].clips) {
    if (other.id === clip.id) continue;
    const oStart = other.start_frame;
    const oEnd = clipEnd(other);
    if (oEnd <= start || oStart >= end) {
      kept.push(other);
      continue;
    }
    if (oStart < start)
      kept.push({ ...other, duration_frames: start - oStart });
    if (oEnd > end) {
      const cut = end - oStart;
      kept.push({
        ...other,
        // The left remainder keeps the identity; a split remainder needs a new id.
        id: oStart < start ? newClipId() : other.id,
        start_frame: end,
        source_start_frame: other.source_start_frame + cut,
        duration_frames: oEnd - end,
      });
    }
  }
  return withTrack(sequence, track, [...kept, clip]);
}

/** Ripple insert (Premiere "," / Resolve F9): later clips move right by the clip length. */
export function insertClip(
  sequence: SequenceSpec,
  track: number,
  clip: VideoClip,
): SequenceSpec {
  const at = clip.start_frame;
  const shift = clip.duration_frames;
  const clips: VideoClip[] = [];
  for (const other of sequence.tracks[track].clips) {
    const oEnd = clipEnd(other);
    if (oEnd <= at) clips.push(other);
    else if (other.start_frame >= at)
      clips.push({ ...other, start_frame: other.start_frame + shift });
    else {
      // Straddling clip is split at the insert point; its tail moves with the ripple.
      const cut = at - other.start_frame;
      clips.push({ ...other, duration_frames: cut });
      clips.push({
        ...other,
        id: newClipId(),
        start_frame: at + shift,
        source_start_frame: other.source_start_frame + cut,
        duration_frames: oEnd - at,
      });
    }
  }
  return withTrack(sequence, track, [...clips, clip]);
}

/** Move (optionally to another track) with overwrite semantics at the destination. */
export function moveClip(
  sequence: SequenceSpec,
  id: string,
  track: number,
  start: number,
): SequenceSpec {
  const found = findClip(sequence, id);
  if (!found) return sequence;
  const removed = withTrack(
    sequence,
    found.track,
    sequence.tracks[found.track].clips.filter((c) => c.id !== id),
  );
  return overwriteClip(removed, track, {
    ...found.clip,
    start_frame: Math.max(0, start),
  });
}

/** Neighbour limits on one track, used to clamp trims so clips never overlap. */
function neighbours(sequence: SequenceSpec, track: number, id: string) {
  const clips = clipsByStart(sequence.tracks[track].clips);
  const index = clips.findIndex((c) => c.id === id);
  return {
    previousEnd: index > 0 ? clipEnd(clips[index - 1]) : 0,
    nextStart:
      index < clips.length - 1 ? clips[index + 1].start_frame : Infinity,
  };
}

/** Drag the head: start and in-point move together, the out-point stays fixed. */
export function trimClipStart(
  sequence: SequenceSpec,
  id: string,
  start: number,
): SequenceSpec {
  const found = findClip(sequence, id);
  if (!found) return sequence;
  const { clip, track } = found;
  const { previousEnd } = neighbours(sequence, track, id);
  const end = clipEnd(clip);
  // Lower bound: previous clip, frame 0 and the work's first source frame.
  const lowest = Math.max(
    previousEnd,
    clip.start_frame - clip.source_start_frame,
    0,
  );
  const next = Math.min(Math.max(Math.round(start), lowest), end - 1);
  const delta = next - clip.start_frame;
  return withTrack(
    sequence,
    track,
    sequence.tracks[track].clips.map((c) =>
      c.id === id
        ? {
            ...c,
            start_frame: next,
            source_start_frame: c.source_start_frame + delta,
            duration_frames: c.duration_frames - delta,
          }
        : c,
    ),
  );
}

/** Drag the tail: only the duration changes, bounded by the next clip and the source. */
export function trimClipEnd(
  sequence: SequenceSpec,
  id: string,
  end: number,
  sourceLimit: number | null,
): SequenceSpec {
  const found = findClip(sequence, id);
  if (!found) return sequence;
  const { clip, track } = found;
  const { nextStart } = neighbours(sequence, track, id);
  const sourceEnd =
    sourceLimit === null
      ? Infinity
      : clip.start_frame + sourceLimit - clip.source_start_frame;
  const next = Math.max(
    clip.start_frame + 1,
    Math.min(Math.round(end), nextStart, sourceEnd),
  );
  return withTrack(
    sequence,
    track,
    sequence.tracks[track].clips.map((c) =>
      c.id === id ? { ...c, duration_frames: next - c.start_frame } : c,
    ),
  );
}

/** Razor: split strictly inside a clip; the right half gets a new id, same work. */
export function splitClip(
  sequence: SequenceSpec,
  id: string,
  frame: number,
): SequenceSpec {
  const found = findClip(sequence, id);
  if (!found) return sequence;
  const { clip, track } = found;
  if (frame <= clip.start_frame || frame >= clipEnd(clip)) return sequence;
  if (sequence.tracks[track].clips.length >= MAX_CLIPS_PER_TRACK)
    return sequence;
  const cut = frame - clip.start_frame;
  return withTrack(sequence, track, [
    ...sequence.tracks[track].clips.filter((c) => c.id !== id),
    { ...clip, duration_frames: cut },
    {
      ...clip,
      id: newClipId(),
      start_frame: frame,
      source_start_frame: clip.source_start_frame + cut,
      duration_frames: clip.duration_frames - cut,
    },
  ]);
}

/** Lift (Delete) leaves a gap; ripple (Shift+Delete) closes it on the same track. */
export function deleteClips(
  sequence: SequenceSpec,
  ids: Set<string>,
  ripple: boolean,
): SequenceSpec {
  return {
    ...sequence,
    tracks: sequence.tracks.map((track) => {
      if (!ripple)
        return { ...track, clips: track.clips.filter((c) => !ids.has(c.id)) };
      let shift = 0;
      const clips: VideoClip[] = [];
      for (const clip of clipsByStart(track.clips)) {
        if (ids.has(clip.id)) shift += clip.duration_frames;
        else clips.push({ ...clip, start_frame: clip.start_frame - shift });
      }
      return { ...track, clips };
    }),
  };
}

export function addTrack(sequence: SequenceSpec): SequenceSpec {
  if (sequence.tracks.length >= MAX_TRACKS) return sequence;
  return {
    ...sequence,
    tracks: [
      ...sequence.tracks,
      { name: `V${sequence.tracks.length + 1}`, enabled: true, clips: [] },
    ],
  };
}

/** Edit points (clip boundaries) used for snapping and Up/Down navigation. */
export function editPoints(
  sequence: SequenceSpec,
  exclude?: Set<string>,
): number[] {
  const points = new Set<number>([0]);
  for (const track of sequence.tracks)
    for (const clip of track.clips)
      if (!exclude?.has(clip.id)) {
        points.add(clip.start_frame);
        points.add(clipEnd(clip));
      }
  return [...points].sort((a, b) => a - b);
}

/** Nearest snap target within `threshold` frames, or the input unchanged. */
export function snap(
  frame: number,
  points: number[],
  threshold: number,
): number {
  let best = frame;
  let distance = threshold + 1;
  for (const point of points) {
    const d = Math.abs(point - frame);
    if (d <= threshold && d < distance) {
      best = point;
      distance = d;
    }
  }
  return best;
}

/* -------------------------------------------------------------- audio */

export function audioLength(clip: AudioClip, assets: AudioAsset[]): number {
  if (clip.duration_seconds !== null) return clip.duration_seconds;
  const asset = assets.find((a) => a.id === clip.asset_id);
  return asset
    ? Math.max(0, asset.duration_seconds - clip.source_start_seconds)
    : 0;
}

/** Greedy lane packing: overlapping audio clips mix, so lanes are display-only. */
export function audioLanes(clips: AudioClip[], assets: AudioAsset[]): number[] {
  const order = clips
    .map((_, i) => i)
    .sort((a, b) => clips[a].start_seconds - clips[b].start_seconds);
  const ends: number[] = [];
  const lanes = new Array<number>(clips.length).fill(0);
  for (const index of order) {
    const clip = clips[index];
    let lane = ends.findIndex((end) => end <= clip.start_seconds + 1e-9);
    if (lane < 0) lane = ends.push(0) - 1;
    ends[lane] = clip.start_seconds + audioLength(clip, assets);
    lanes[index] = lane;
  }
  return lanes;
}

const asset = (clip: AudioClip, assets: AudioAsset[]) =>
  assets.find((a) => a.id === clip.asset_id)?.duration_seconds ?? Infinity;

export function moveAudio(
  clips: AudioClip[],
  index: number,
  start: number,
): AudioClip[] {
  return clips.map((c, i) =>
    i === index ? { ...c, start_seconds: Math.max(0, start) } : c,
  );
}

export function trimAudioStart(
  clips: AudioClip[],
  index: number,
  start: number,
  assets: AudioAsset[],
): AudioClip[] {
  const clip = clips[index];
  const length = audioLength(clip, assets);
  const end = clip.start_seconds + length;
  // The in-point cannot precede the asset start; keep at least 1 ms (server minimum).
  const lowest = Math.max(0, clip.start_seconds - clip.source_start_seconds);
  const next = Math.min(Math.max(start, lowest), end - 0.001);
  const delta = next - clip.start_seconds;
  return clips.map((c, i) =>
    i === index
      ? {
          ...c,
          start_seconds: next,
          source_start_seconds: c.source_start_seconds + delta,
          duration_seconds: length - delta,
        }
      : c,
  );
}

export function trimAudioEnd(
  clips: AudioClip[],
  index: number,
  end: number,
  assets: AudioAsset[],
): AudioClip[] {
  const clip = clips[index];
  const available = asset(clip, assets) - clip.source_start_seconds;
  const length = Math.min(Math.max(0.001, end - clip.start_seconds), available);
  return clips.map((c, i) =>
    i === index ? { ...c, duration_seconds: length } : c,
  );
}

export function splitAudio(
  clips: AudioClip[],
  index: number,
  at: number,
  assets: AudioAsset[],
): AudioClip[] {
  const clip = clips[index];
  const length = audioLength(clip, assets);
  const cut = at - clip.start_seconds;
  if (cut <= 0.001 || cut >= length - 0.001 || clips.length >= MAX_AUDIO_CLIPS)
    return clips;
  return [
    ...clips.slice(0, index),
    { ...clip, duration_seconds: cut },
    {
      ...clip,
      start_seconds: at,
      source_start_seconds: clip.source_start_seconds + cut,
      duration_seconds: length - cut,
    },
    ...clips.slice(index + 1),
  ];
}

/** Visible film tiles stay anchored to the clip when its leading edge scrolls away. */
export function thumbnailTiles(
  clip: VideoClip,
  rate: Rate,
  source: WorkSummary,
  zoom: number,
  tileWidth: number,
  viewLeft: number,
  viewRight: number,
) {
  const width = clip.duration_frames * zoom;
  const left = clip.start_frame * zoom;
  if (
    source.missing ||
    width < tileWidth ||
    viewRight <= left ||
    viewLeft >= left + width
  )
    return [];
  const first = Math.max(0, Math.floor((viewLeft - left) / tileWidth));
  const end = Math.ceil(Math.min(width, viewRight - left) / tileWidth);
  const clock = source.fps ?? rate;
  // Authored rates can have 32-bit numerators and denominators. Hold the
  // preceding source frame by integer division before converting back to JS.
  const numerator = BigInt(rate.denominator) * BigInt(clock.numerator);
  const denominator = BigInt(rate.numerator) * BigInt(clock.denominator);
  const convert = (frame: number) =>
    Number((BigInt(frame) * numerator) / denominator);
  const spacing =
    ((tileWidth / zoom) * Number(numerator)) / Number(denominator);
  const grid = 2 ** Math.max(0, Math.floor(Math.log2(spacing)));
  const start = convert(clip.source_start_frame);
  return Array.from({ length: end - first }, (_, i) => {
    const offset = (first + i) * tileWidth;
    const sample = convert(clip.source_start_frame + Math.floor(offset / zoom));
    // Dyadic source buckets are shared across neighbouring zoom levels. A
    // trimmed clip must never sample before its in-point or past the last frame.
    const frame = Math.min(
      source.frames === null ? 2147483646 : source.frames - 1,
      Math.max(start, Math.floor(sample / grid) * grid),
    );
    return { offset, frame };
  });
}
