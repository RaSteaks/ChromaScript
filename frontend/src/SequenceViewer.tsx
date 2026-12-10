import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { call } from "./api";
import { Button, Notice } from "./components";
import { useLivePreview } from "./livePreview";
import { MotionPreview } from "./MotionPreview";
import { PythonPreview } from "./PythonPreview";
import { Info } from "lucide-react";
import { engineClass, engineLabel } from "./SequenceTimeline";
import {
  clipAt,
  clipEnd,
  workKey,
  type SequenceSpec,
  type VideoClip,
  type WorkSummary,
} from "./sequence";
import type { MotionSpec, Scene } from "./types";

type Loaded = { revision: string; spec: Scene | MotionSpec };

/**
 * Program monitor. Shows the top-most enabled clip under the playhead through
 * its own engine preview (display-rendered sRGB copies, never the ACEScg
 * master). Track compositing happens only in the offline sequence render, so
 * the monitor labels when lower tracks are hidden by an upper clip.
 */
export function SequenceViewer({
  projectId,
  sequence,
  works,
  playhead,
  playing,
  active,

  onSeen,
  durationHasAudio,
}: {
  durationHasAudio: boolean;
  projectId: string;
  sequence: SequenceSpec;
  works: Record<string, WorkSummary>;
  playhead: number;
  playing: boolean;
  active: boolean;
  onSeen: (key: string, revision: string) => void;
}) {
  const hit = clipAt(sequence, playhead);
  // Preload the next clip on the same track so cuts do not wait for a compile.
  const upcoming = useMemo(() => {
    if (!hit) return null;
    const clips = sequence.tracks[hit.track].clips;
    return clips.find((c) => c.start_frame >= clipEnd(hit.clip)) ?? null;
  }, [hit, sequence]);
  const mounted = useMemo(() => {
    const keys: VideoClip[] = [];
    if (hit) keys.push(hit.clip);
    if (upcoming && workKey(upcoming.work) !== (hit && workKey(hit.clip.work)))
      keys.push(upcoming);
    return keys;
  }, [hit, upcoming]);

  const [cache, setCache] = useState<Record<string, Loaded>>({});
  // Match the frozen compositor: every instance of a work uses the sequence
  // canvas/clock and the longest source range needed by any enabled instance.
  const motionSpecs = useMemo(() => {
    const specs = new Map<string, MotionSpec>();
    for (const track of sequence.tracks) {
      if (!track.enabled) continue;
      for (const clip of track.clips) {
        if (clip.work.kind !== "motion_scene") continue;
        const key = workKey(clip.work);
        const entry = cache[key];
        if (!entry) continue;
        const spec = specs.get(key) ?? {
          ...(entry.spec as MotionSpec),
          width: sequence.width,
          height: sequence.height,
          fps: sequence.fps,
        };
        spec.frames = Math.max(
          spec.frames,
          clip.source_start_frame + clip.duration_frames,
        );
        specs.set(key, spec);
      }
    }
    return specs;
  }, [cache, sequence]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [retry, setRetry] = useState(0);
  const loading = useRef(new Set<string>());
  useEffect(() => {
    for (const clip of mounted) {
      const key = workKey(clip.work);
      const summary = works[key];
      if (!summary || summary.missing) continue;
      // Reload when the saved work revision changes (e.g. an agent applied feedback).
      if (
        cache[key]?.revision === summary.revision_id ||
        loading.current.has(key)
      )
        continue;
      loading.current.add(key);
      void call<{ scene: Scene | MotionSpec; revision_id: string }>(
        clip.work.kind === "motion_scene" ? "get_motion_scene" : "get_scene",
        { scene_id: clip.work.id },
      )
        .then((reply) => {
          setCache((c) => ({
            ...c,
            [key]: { revision: reply.revision_id, spec: reply.scene },
          }));
          setErrors((e) => ({ ...e, [key]: "" }));
        })
        .catch((cause: unknown) =>
          setErrors((e) => ({
            ...e,
            [key]: cause instanceof Error ? cause.message : String(cause),
          })),
        )
        .finally(() => loading.current.delete(key));
    }
  }, [mounted, works, cache, retry]);

  const key = hit ? workKey(hit.clip.work) : "";
  const summary = hit ? works[key] : undefined;
  const loaded = hit ? cache[key] : undefined;
  // The daemon bounds the proxy raster while retaining the logical shader canvas.
  const live = useLivePreview(
    hit && hit.clip.work.kind === "scene" ? hit.clip.work.id : "",
    hit && hit.clip.work.kind === "scene" && loaded
      ? {
          spec: loaded.spec as Scene,
          sequence_canvas: true,
          width: sequence.width,
          height: sequence.height,
          fps: sequence.fps,
          frame: hit.sourceFrame,
        }
      : null,
    active && !!hit,
    playing,
  );
  // Only a presented picture acknowledges a revision. A prefetched neighbour
  // or the retained previous picture while its replacement compiles cannot.
  const acknowledge = useCallback(() => {
    if (active && loaded?.revision && loaded.revision === summary?.revision_id)
      onSeen(key, loaded.revision);
  }, [active, key, loaded?.revision, summary?.revision_id, onSeen]);
  useEffect(() => {
    if (
      hit?.clip.work.kind === "scene" &&
      live.reply &&
      !live.stale &&
      !live.loading &&
      !live.error
    )
      acknowledge();
  }, [
    hit?.clip.work.kind,
    live.reply,
    live.stale,
    live.loading,
    live.error,
    acknowledge,
  ]);
  const covered = hit
    ? sequence.tracks
        .slice(0, hit.track)
        .some(
          (t) =>
            t.enabled &&
            t.clips.some(
              (c) => c.start_frame <= playhead && playhead < clipEnd(c),
            ),
        )
    : false;

  return (
    <div className="sequence-viewer" aria-label="节目监视器">
      <div className="monitor-heading">
        <h3>节目监视器</h3>
        <span>
          {sequence.width} × {sequence.height} · {sequence.fps.numerator}/
          {sequence.fps.denominator} fps
        </span>
      </div>
      <div className="viewer-picture">
        {!hit && (
          <div className="viewer-gap">
            {sequence.tracks.every((track) => !track.clips.length) &&
            !durationHasAudio
              ? "序列为空"
              : "空白 · 无片段"}
          </div>
        )}
        {mounted.map((clip) => {
          const k = workKey(clip.work);
          const spec = motionSpecs.get(k);
          if (!spec) return null;
          const visible = hit?.clip.id === clip.id;
          const sourceFrame = visible ? hit.sourceFrame : clip.source_start_frame;
          return (
            <div key={k} className="viewer-layer" hidden={!visible}>
              {spec.engine === "python-float-v1" ? (
                <PythonPreview
                  onPresented={visible ? acknowledge : undefined}
                  spec={spec}
                  frame={sourceFrame}
                  active={active && visible}
                />
              ) : (
                <MotionPreview
                  onPresented={visible ? acknowledge : undefined}
                  spec={spec}
                  sceneId={clip.work.id}
                  projectId={projectId}
                  active={active && visible}
                  composing={false}
                  externalFrame={sourceFrame}
                  title="节目"
                />
              )}
            </div>
          );
        })}
        {hit?.clip.work.kind === "scene" && live.reply?.images[0] && (
          <img
            className="viewer-image"
            alt={`${summary?.name ?? "WGSL"} 第 ${hit.sourceFrame} 帧`}
            src={`data:image/png;base64,${live.reply.images[0].data}`}
          />
        )}
        {hit && !loaded && !errors[key] && !summary?.missing && (
          <div className="viewer-gap" role="status">
            正在读取作品…
          </div>
        )}
        {summary?.missing && (
          <div className="viewer-gap">作品已缺失，请替换片段</div>
        )}
      </div>
      <div className="viewer-status">
        <span
          className={"viewer-clip engine-chip engine-" + engineClass(summary)}
        >
          {hit
            ? `${hit.clip.label || summary?.name || "作品"} · ${engineLabel(summary)}`
            : "—"}
        </span>
        {summary && !summary.missing && (
          <span className="view-transform">
            {engineClass(summary) === "react"
              ? "SDR 网页截图 · sRGB"
              : "sRGB 显示预览 · ACES 2.0"}
          </span>
        )}
        <span className="mono">源帧 {hit ? hit.sourceFrame : "—"}</span>
        {hit && (
          <Button
            aria-label="预览与原始数值说明"
            tooltip={
              (engineClass(summary) === "react"
                ? "此作品是 SDR 网页截图，仅提供 sRGB 显示值。"
                : summary?.kind === "scene"
                  ? "在「代码」页检查已渲染帧的原始 ACEScg 数值。"
                  : "原始 ACEScg 数值保存在浮点 EXR 母版。") +
              (covered ? " 上层片段遮挡下层；叠加在导出时以线性光合成。" : "")
            }
          >
            <Info size={14} />
          </Button>
        )}
      </div>
      <Notice error text={(hit && errors[key]) || live.error || ""} />
      {hit && errors[key] && (
        <Button onClick={() => setRetry((n) => n + 1)}>重试读取作品</Button>
      )}
    </div>
  );
}
