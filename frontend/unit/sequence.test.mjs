import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Compile the production model for Node; these tests never launch a browser.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/sequence.ts", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const s = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const work = { kind: "motion_scene", id: "w1" };
const clip = (id, start, duration, source = 0) => ({
  id,
  work,
  start_frame: start,
  source_start_frame: source,
  duration_frames: duration,
  label: "",
});
const seq = (...clips) => ({
  width: 1920,
  height: 1080,
  fps: { numerator: 30, denominator: 1 },
  tracks: [{ name: "V1", enabled: true, clips }],
});
const spans = (sequence, track = 0) =>
  sequence.tracks[track].clips.map((c) => [
    c.start_frame,
    c.duration_frames,
    c.source_start_frame,
  ]);

test("timecode uses nominal frames and exact rational seconds", () => {
  assert.equal(
    s.formatTimecode(0, { numerator: 30, denominator: 1 }),
    "00:00:00:00",
  );
  assert.equal(
    s.formatTimecode(3 * 30 + 12, { numerator: 30, denominator: 1 }),
    "00:00:03:12",
  );
  assert.equal(
    s.formatTimecode(30, { numerator: 30000, denominator: 1001 }),
    "00:00:01:00",
  );
  assert.equal(
    s.framesToSeconds(30, { numerator: 30000, denominator: 1001 }),
    1.001,
  );
  assert.equal(s.secondsToFrameFloor(1, { numerator: 30, denominator: 1 }), 30);
});

test("frame positions snap to the nearest destination frame on the exact rational clock", () => {
  const rate = { numerator: 30000, denominator: 1001 };
  assert.equal(
    s.frameAtRate(
      { frame: 150, rate },
      { numerator: 24000, denominator: 1001 },
    ),
    120,
  );
  const oneFps = { numerator: 1, denominator: 1 };
  assert.equal(
    s.frameAtRate({ frame: 1, rate: { numerator: 2, denominator: 1 } }, oneFps),
    1,
  );
  // The result is just below a half-frame boundary at this supported rate.
  // Converting through floating-point seconds would round it up.
  const position = {
    frame: 1073741824,
    rate: { numerator: 2147483647, denominator: 2147483646 },
  };
  assert.equal(s.frameAtRate(position, oneFps), 1073741823);
  assert.equal(
    s.workSourceLimit({ frames: 3, fps: { numerator: 2, denominator: 1 } }, oneFps),
    1,
  );
});

test("split keeps the work and offsets the right half's source", () => {
  const out = s.splitClip(seq(clip("a", 10, 30, 5)), "a", 20);
  assert.deepEqual(spans(out), [
    [10, 10, 5],
    [20, 20, 15],
  ]);
  assert.equal(out.tracks[0].clips[0].id, "a");
  assert.notEqual(out.tracks[0].clips[1].id, "a");
  // A cut on an edit point is not a split; the sequence is returned unchanged.
  const unchanged = seq(clip("a", 10, 30));
  assert.equal(s.splitClip(unchanged, "a", 10), unchanged);
});

test("overwrite trims, splits and removes underlying clips", () => {
  const base = seq(clip("a", 0, 30), clip("b", 40, 10), clip("c", 60, 30));
  const out = s.overwriteClip(base, 0, clip("n", 20, 50));
  assert.deepEqual(spans(out), [
    [0, 20, 0],
    [20, 50, 0],
    [70, 20, 10],
  ]);
  const middle = s.overwriteClip(seq(clip("a", 0, 30)), 0, clip("n", 10, 5));
  assert.deepEqual(spans(middle), [
    [0, 10, 0],
    [10, 5, 0],
    [15, 15, 15],
  ]);
});

test("ripple insert shifts later clips and splits a straddling clip", () => {
  const out = s.insertClip(
    seq(clip("a", 0, 20), clip("b", 30, 10)),
    0,
    clip("n", 10, 5),
  );
  assert.deepEqual(spans(out), [
    [0, 10, 0],
    [10, 5, 0],
    [15, 10, 10],
    [35, 10, 0],
  ]);
});

test("trims clamp to neighbours and source limits", () => {
  const base = seq(clip("a", 0, 20), clip("b", 30, 20, 10));
  assert.deepEqual(spans(s.trimClipStart(base, "b", 5)), [
    [0, 20, 0],
    [20, 30, 0],
  ]);
  assert.deepEqual(spans(s.trimClipEnd(base, "a", 100, null)), [
    [0, 30, 0],
    [30, 20, 10],
  ]);
  assert.deepEqual(spans(s.trimClipEnd(base, "b", 200, 45)), [
    [0, 20, 0],
    [30, 35, 10],
  ]);
});

test("ripple delete closes gaps on the same track only", () => {
  const out = s.deleteClips(
    seq(clip("a", 0, 10), clip("b", 10, 10), clip("c", 25, 5)),
    new Set(["b"]),
    true,
  );
  assert.deepEqual(spans(out), [
    [0, 10, 0],
    [15, 5, 0],
  ]);
});

test("program monitor shows the top-most enabled clip", () => {
  const sequence = {
    ...seq(clip("a", 0, 100)),
    tracks: [
      { name: "V1", enabled: true, clips: [clip("a", 0, 100)] },
      { name: "V2", enabled: true, clips: [clip("b", 20, 10, 3)] },
    ],
  };
  assert.equal(s.clipAt(sequence, 25).clip.id, "b");
  assert.equal(s.clipAt(sequence, 25).sourceFrame, 8);
  sequence.tracks[1].enabled = false;
  assert.equal(s.clipAt(sequence, 25).clip.id, "a");
  assert.equal(s.clipAt(sequence, 100), null);
});

test("snapping and audio lane packing", () => {
  assert.equal(s.snap(48, [0, 50, 90], 3), 50);
  assert.equal(s.snap(45, [0, 50, 90], 3), 45);
  const assets = [{ id: "x", duration_seconds: 10 }];
  const audio = [
    {
      asset_id: "x",
      start_seconds: 0,
      source_start_seconds: 0,
      duration_seconds: 4,
      gain_db: 0,
    },
    {
      asset_id: "x",
      start_seconds: 2,
      source_start_seconds: 0,
      duration_seconds: null,
      gain_db: 0,
    },
    {
      asset_id: "x",
      start_seconds: 4,
      source_start_seconds: 0,
      duration_seconds: 1,
      gain_db: 0,
    },
  ];
  assert.deepEqual(s.audioLanes(audio, assets), [0, 1, 0]);
  const split = s.splitAudio(audio, 1, 5, assets);
  assert.deepEqual(
    split
      .slice(1, 3)
      .map((c) => [
        c.start_seconds,
        c.source_start_seconds,
        c.duration_seconds,
      ]),
    [
      [2, 0, 3],
      [5, 3, 7],
    ],
  );
});

test("filmstrip tiles hold exact source frames at large rational rates", () => {
  const rate = { numerator: 24000, denominator: 1001 };
  const source = { frames: 1000, fps: { numerator: 30000, denominator: 1001 } };
  assert.deepEqual(
    s.thumbnailTiles(clip("a", 40, 64, 9), rate, source, 2, 32, 80, 208),
    [
      { offset: 0, frame: 11 },
      { offset: 32, frame: 16 },
      { offset: 64, frame: 48 },
      { offset: 96, frame: 64 },
    ],
  );
  const nearlyOne = { numerator: 2147483646, denominator: 2147483647 };
  assert.equal(
    s.thumbnailTiles(
      clip("a", 0, 16, 2147483646),
      { numerator: 1, denominator: 1 },
      { frames: 2147483647, fps: nearlyOne },
      32,
      32,
      0,
      32,
    )[0].frame,
    2147483645,
  );
});

test("filmstrip stays on the clip grid during scroll and skips narrow and offscreen clips", () => {
  const c = clip("a", 10, 48);
  const rate = { numerator: 30, denominator: 1 };
  const source = { frames: null, fps: null };
  const tiles = (left, right, zoom = 2) =>
    s.thumbnailTiles(c, rate, source, zoom, 32, left, right);
  assert.deepEqual(tiles(54, 88), tiles(20, 116).slice(1, 3));
  assert.deepEqual(tiles(20, 116, 0.25), []);
  assert.deepEqual(tiles(116, 240), []);
  assert.deepEqual(tiles(0, 20), []);
  assert.equal(tiles(20, 116)[2].frame, tiles(40, 232, 4)[4].frame);
});
