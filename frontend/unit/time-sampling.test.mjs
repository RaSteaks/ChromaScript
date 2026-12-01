import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderSampledFrames } from "../motion/sdr-sampling.mjs";
import { frameSamples } from "../motion/time-sampling.mjs";

const plan = {
  source_frames: 600,
  source_fps: { numerator: 60, denominator: 1 },
  frames: 300,
  fps: { numerator: 30, denominator: 1 },
  temporal_samples: 1,
  shutter_angle: 180,
};

test("fast sampling keeps original frame/time; noninteger ratios hold the preceding frame", () => {
  assert.deepEqual(
    [0, 1, 60, 299].map((index) => frameSamples(plan, index)),
    [[0], [2], [120], [598]],
  );
  assert.deepEqual(
    frameSamples(
      { ...plan, fps: { numerator: 24, denominator: 1 }, frames: 240 },
      1,
    ),
    [2],
  );
  assert.deepEqual(
    frameSamples(
      {
        ...plan,
        source_fps: { numerator: 60000, denominator: 1001 },
        fps: { numerator: 30000, denominator: 1001 },
      },
      60,
    ),
    [120],
  );
});
test("centered exposure uses fractional original frames, clamps boundaries, and is seek-order independent", () => {
  const temporal = { ...plan, temporal_samples: 4 };
  assert.deepEqual(frameSamples(temporal, 1), [1.625, 1.875, 2.125, 2.375]);
  assert.deepEqual(frameSamples(temporal, 0), [0, 0, 0.125, 0.375]);
  assert.deepEqual(
    frameSamples({ ...temporal, source_frames: 1, frames: 1 }, 0),
    [0, 0, 0, 0],
  );
  frameSamples(temporal, 299);
  assert.deepEqual(frameSamples(temporal, 1), [1.625, 1.875, 2.125, 2.375]);
  assert.throws(() => frameSamples(plan, 300));
});

test("SDR holds spanning batches capture once and publish every output frame", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "chroma-sdr-hold-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const frames = join(directory, "frames");
  const captured = [];
  const progress = [];
  await renderSampledFrames(
    async ({ frames, composition, outputDir, imageSequencePattern }) => {
      for (const ordinal of frames) {
        const time = composition.props.sampleFrames[ordinal];
        captured.push(time);
        // Stand-in screenshot bytes identify the source pose in the published files.
        writeFileSync(
          join(outputDir, imageSequencePattern.replace("[frame]", ordinal)),
          String(time),
        );
      }
    },
    { composition: {}, onFrameUpdate: (count) => progress.push(count) },
    {
      directory,
      frames,
      time_plan: {
        ...plan,
        source_frames: 2,
        source_fps: { numerator: 24, denominator: 1 },
        frames: 5,
        fps: { numerator: 60, denominator: 1 },
      },
    },
  );
  assert.deepEqual(captured, [0, 1]);
  assert.deepEqual(progress, [2, 4, 5]);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((index) =>
      readFileSync(join(frames, `frame-${index}.png`), "utf8"),
    ),
    ["0", "0", "0", "1", "1"],
  );
});
