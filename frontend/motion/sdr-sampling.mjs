import {
  constants,
  copyFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { frameSamples } from "./time-sampling.mjs";

// The envelope is only a transport index. Freeze evaluates source frames while
// useVideoConfig still sees the original composition fps, duration and dimensions.
export const sampledScene = `function SampledScene({sampleFrames}) {
  const frame = useCurrentFrame();
  return <Freeze frame={sampleFrames ? sampleFrames[frame] : frame}><Scene /></Freeze>;
}`;

export async function renderSampledFrames(renderFrames, options, request) {
  const plan = request.time_plan;
  const indices =
    request.frame_indices ??
    (request.frame === undefined
      ? Array.from({ length: plan.frames }, (_, index) => index)
      : [request.frame]);
  const batchSize = Math.max(
    1,
    Math.floor(Math.min(64, plan.source_frames) / plan.temporal_samples),
  );
  const temporary = join(request.directory, "temporal-samples");
  // Retry restarts SDR rendering. Leftover partial sample batches are disposable.
  rmSync(temporary, { recursive: true, force: true });
  mkdirSync(request.frames, { recursive: true });
  let completed = 0;
  let lastHold;
  for (let start = 0; start < indices.length; start += batchSize) {
    mkdirSync(temporary, { recursive: true });
    const batch = indices.slice(start, start + batchSize);
    const exposures = batch.map((frame) => frameSamples(plan, frame));
    // Freeze makes equal source times identical. Capture each distinct time
    // once per batch; a fast hold may continue from the last published PNG.
    const heldOutputs = new Map(
      lastHold ? [[lastHold.time, lastHold.path]] : [],
    );
    const sampleTimes = [...new Set(exposures.flat())].filter(
      (time) => !heldOutputs.has(time),
    );
    // Very short sources still permit multiple exposure samples; each envelope
    // stays within the unchanged source duration accepted by Remotion.
    for (
      let offset = 0;
      offset < sampleTimes.length;
      offset += plan.source_frames
    ) {
      const values = sampleTimes.slice(offset, offset + plan.source_frames);
      await renderFrames({
        ...options,
        outputDir: temporary,
        inputProps: { sampleFrames: values },
        composition: {
          ...options.composition,
          props: { sampleFrames: values },
        },
        frames: values.map((_, index) => index),
        frameRange: undefined,
        imageSequencePattern: `sample-${offset}-[frame].png`,
        onStart: undefined,
        onFrameUpdate: undefined,
      });
    }
    const captures = new Map();
    for (const name of readdirSync(temporary)) {
      const match = /^sample-(\d+)-(\d+)\.png$/.exec(name);
      if (!match) continue;
      const time = sampleTimes[Number(match[1]) + Number(match[2])];
      if (time === undefined || captures.has(time))
        throw new Error("时间采样截图索引不符。");
      captures.set(time, join(temporary, name));
    }
    if (captures.size !== sampleTimes.length)
      throw new Error("时间采样截图不完整。");
    if (plan.temporal_samples === 1) {
      for (const [index, frame] of batch.entries()) {
        const time = exposures[index][0];
        const output = join(request.frames, `frame-${frame}.png`);
        const prior = heldOutputs.get(time);
        if (prior) copyFileSync(prior, output, constants.COPYFILE_FICLONE);
        else renameSync(captures.get(time), output);
        heldOutputs.set(time, output);
        lastHold = { time, path: output };
      }
    } else {
      // Repeated paths keep their full shutter weight in the same order. The
      // existing integrator still resolves linear premultiplied light and alpha.
      const groups = batch.map((frame, index) => ({
        output: join(request.frames, `frame-${frame}.png`),
        samples: exposures[index].map((time) => captures.get(time)),
      }));
      const manifest = join(temporary, "samples.json");
      writeFileSync(manifest, JSON.stringify(groups));
      // A bounded batch is merged by the same local numerical implementation
      // used by output previews; intermediate screenshots are then discarded.
      execFileSync(
        request.python,
        ["-m", "chromascript.motion_sdr_sampling", manifest],
        { stdio: "pipe" },
      );
    }
    rmSync(temporary, { recursive: true });
    completed += batch.length;
    options.onFrameUpdate?.(completed);
  }
}
