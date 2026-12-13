import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { call } from "./api";
import { Button, Notice, type PreviewPanelHandle } from "./components";
import { useLivePreview } from "./livePreview";
import { MotionPreview } from "./MotionPreview";
import { PythonPreview } from "./PythonPreview";
import { Info } from "lucide-react";
import { engineClass, engineLabel } from "./SequenceTimeline";
import {
  clipAt,
  trackClipAt,
  workKey,
  type SequenceSpec,
  type WorkSummary,
} from "./sequence";
import type { MotionSpec, Scene } from "./types";

type Loaded = { revision: string; spec: Scene | MotionSpec };

// Keep a short backward seek cheap without retaining every visited source
// graph (which can include embedded model data) until the project closes.
const MAX_CACHED_WORKS = 4;

/**
 * Program monitor. Shows the top-most enabled clip under the playhead through
 * its own engine preview (display-rendered sRGB copies, never the ACEScg
 * master). Track compositing happens only in the offline sequence render, so
 * the monitor labels when lower tracks are hidden by an upper clip.
 */
export function SequenceViewer({
  projectId,
  monitorPanel,
  sequence,
  works,
  playhead,
  playing,
  scrubbing,
  active,
  onSeen,
  durationHasAudio,
}: {
  monitorPanel: RefObject<PreviewPanelHandle | null>;
  durationHasAudio: boolean;
  projectId: string;
  sequence: SequenceSpec;
  works: Record<string, WorkSummary>;
  playhead: number;
  playing: boolean;
  scrubbing: boolean;
  active: boolean;
  onSeen: (key: string, revision: string) => void;
}) {
  const hit = useMemo(() => clipAt(sequence, playhead), [sequence, playhead]);
  // Pin source selection to cuts. Advancing one frame need not prefetch
  // or walk the clip list again while the same clip stays visible.
  const currentClip = hit?.clip;
  const upcoming = hit?.next;
  const mounted = useMemo(() => {
    if (!currentClip) return [];
    return upcoming && workKey(upcoming.work) !== workKey(currentClip.work)
      ? [currentClip, upcoming]
      : [currentClip];
  }, [currentClip, upcoming]);

  const [cache, setCache] = useState<Record<string, Loaded>>({});
  // Match the frozen compositor: every instance of a work uses the sequence
  // canvas/clock and the longest source range needed by any enabled instance.
  const sourceEnds = useMemo(() => {
    const ends = new Map<string, number>();
    for (const track of sequence.tracks) {
      if (!track.enabled) continue;
      for (const clip of track.clips) {
        if (clip.work.kind !== "motion_scene") continue;
        const key = workKey(clip.work);
        ends.set(
          key,
          Math.max(
            ends.get(key) ?? 0,
            clip.source_start_frame + clip.duration_frames,
          ),
        );
      }
    }
    return ends;
  }, [sequence.tracks]);
  const [errors, setErrors] = useState<
    Record<string, { revision: string; message: string } | undefined>
  >({});
  const clearError = useCallback((key: string) => {
    setErrors((previous) => {
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);
  const loading = useRef(
    new Map<string, { revision: string; controller: AbortController }>(),
  );
  useEffect(() => {
    const requests = loading.current;
    return () => {
      for (const request of requests.values()) request.controller.abort();
      requests.clear();
    };
  }, []);
  useEffect(() => {
    const retained = new Set(mounted.map((clip) => workKey(clip.work)));
    for (const [key, request] of loading.current) {
      const summary = works[key];
      if (
        !active ||
        !retained.has(key) ||
        summary?.missing ||
        summary?.revision_id !== request.revision
      ) {
        loading.current.delete(key);
        request.controller.abort();
      }
    }
    const keys = Object.keys(cache);
    if (keys.length > MAX_CACHED_WORKS) {
      const expired = keys
        .filter((key) => !retained.has(key))
        .slice(0, keys.length - MAX_CACHED_WORKS);
      setCache((previous) => {
        const next = { ...previous };
        for (const key of expired) delete next[key];
        return next;
      });
    }
    if (!active) return;
    for (const clip of mounted) {
      if (scrubbing && clip !== currentClip) continue;
      const key = workKey(clip.work);
      const summary = works[key];
      if (!summary || summary.missing) continue;
      // Pin the read to the polled revision. A failure remains visible until
      // explicit retry or a new revision, even during playback and polling.
      if (
        cache[key]?.revision === summary.revision_id ||
        errors[key]?.revision === summary.revision_id ||
        loading.current.has(key)
      )
        continue;
      const controller = new AbortController();
      loading.current.set(key, { revision: summary.revision_id, controller });
      void call<{ scene: Scene | MotionSpec; revision_id: string }>(
        clip.work.kind === "motion_scene" ? "get_motion_scene" : "get_scene",
        { scene_id: clip.work.id, revision_id: summary.revision_id },
        AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
      )
        .then((reply) => {
          if (controller.signal.aborted) return;
          setCache((c) => ({
            ...c,
            [key]: { revision: reply.revision_id, spec: reply.scene },
          }));
          clearError(key);
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          setErrors((e) => ({
            ...e,
            [key]: {
              revision: summary.revision_id,
              message: cause instanceof Error ? cause.message : String(cause),
            },
          }));
        })
        .finally(() => {
          if (loading.current.get(key)?.controller === controller)
            loading.current.delete(key);
        });
    }
  }, [active, mounted, works, cache, errors, scrubbing, currentClip, clearError]);

  const key = hit ? workKey(hit.clip.work) : "";
  const summary = hit ? works[key] : undefined;
  const error =
    errors[key]?.revision === summary?.revision_id ? errors[key]?.message : "";
  const loaded = hit ? cache[key] : undefined;
  // The daemon bounds the proxy raster while retaining the logical shader canvas.
  const live = useLivePreview(
    hit && loaded ? `${projectId}/${hit.clip.id}/${loaded.revision}` : "",
    hit && hit.clip.work.kind === "scene" && loaded && !summary?.missing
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
    scrubbing,
  );
  // Only a presented picture acknowledges a revision. A prefetched neighbour
  // or the retained previous picture while its replacement compiles cannot.
  const acknowledge = useCallback(() => {
    if (active && loaded?.revision && loaded.revision === summary?.revision_id)
      onSeen(key, loaded.revision);
  }, [active, key, loaded?.revision, summary?.revision_id, onSeen]);
  const covered =
    hit &&
    sequence.tracks.some(
      (track, index) =>
        index < hit.track && track.enabled && trackClipAt(track.clips, playhead),
    );

  return (
    <div className="sequence-viewer">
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
          const sourceEnd = sourceEnds.get(k);
          if (sourceEnd === undefined || !cache[k] || works[k]?.missing)
            return null;
          const visible = hit?.clip.id === clip.id;
          const sourceFrame = visible
            ? hit.sourceFrame
            : clip.source_start_frame;
          return (
            <div key={k} className="viewer-layer" hidden={!visible}>
              <MotionLayer
                source={cache[k]}
                sequence={sequence}
                sourceEnd={sourceEnd}
                moving={playing || scrubbing}
                onPresented={visible ? acknowledge : undefined}
                sceneId={clip.work.id}
                projectId={projectId}
                active={active && visible}
                frame={sourceFrame}
                monitorPanel={monitorPanel}
              />
            </div>
          );
        })}
        {hit?.clip.work.kind === "scene" && !summary?.missing && live.reply && (
          <img
            className="viewer-image"
            alt={`${summary?.name ?? "WGSL"} 第 ${live.reply.frame} 帧`}
            src={live.reply.src}
            onLoad={() => {
              if (!live.stale && !live.error) acknowledge();
            }}
          />
        )}
        {hit && !loaded && !error && !summary?.missing && (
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
      <Notice error text={error || live.error || ""} />
      {error && (
        <Button onClick={() => clearError(key)}>
          重试读取作品
        </Button>
      )}
    </div>
  );
}

// Keep the source spec referentially stable when a neighbouring clip loads.
// The preview adapters serialize that object to track source revisions.
const MotionLayer = memo(function MotionLayer({
  source,
  sequence,
  sourceEnd,
  moving,
  onPresented,
  sceneId,
  projectId,
  active,
  frame,
  monitorPanel,
}: {
  source: Loaded;
  sequence: SequenceSpec;
  sourceEnd: number;
  moving: boolean;
  onPresented?: () => void;
  sceneId: string;
  projectId: string;
  active: boolean;
  frame: number;
  monitorPanel: RefObject<PreviewPanelHandle | null>;
}) {
  const spec = useMemo(() => {
    const original = source.spec as MotionSpec;
    return {
      ...original,
      width: sequence.width,
      height: sequence.height,
      fps: sequence.fps,
      frames: Math.max(original.frames, sourceEnd),
    };
  }, [source, sequence.width, sequence.height, sequence.fps, sourceEnd]);
  if (spec.engine === "python-float-v1")
    return (
      <PythonPreview
        revision={source.revision}
        moving={moving}
        onPresented={onPresented}
        spec={spec}
        frame={frame}
        active={active}
      />
    );
  return (
    <MotionPreview
      moving={moving}
      onPresented={onPresented}
      spec={spec}
      sceneId={sceneId}
      projectId={projectId}
      active={active}
      composing={false}
      externalFrame={frame}
      monitorPanel={monitorPanel}
    />
  );
});
