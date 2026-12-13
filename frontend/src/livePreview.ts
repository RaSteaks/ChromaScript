import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  previewResponse,
  reportPreviewPressure,
  type PreviewQuality,
} from "./api";
import type { Scene } from "./types";

export type LivePreviewRequest = {
  sequence_canvas?: true;
  spec: Scene;
  width: number;
  height: number;
  fps: { numerator: number; denominator: number };
  frame: number;
};
export type LivePreviewReply = {
  src: string;
  width: number;
  height: number;
  frame: number;
};
type PreviewState = {
  sceneId: string;
  attempt: string;
  imageRecipe: string;
  reply: LivePreviewReply | null;
  pending: boolean;
  error: string;
};

// Skip obsolete display frames without changing the shader's rational time.
export const LIVE_PLAYBACK_INTERVAL = 1000 / 24;
const EDIT_DELAY = 180;
const qualities: PreviewQuality[] = ["standard", "reduced", "draft"];

// Report sustained contention only. A dropped hint expires independently in
// the daemon and worker, even if the WebView disappears without cleanup.
export function usePreviewPressure(enabled: boolean) {
  const slow = useRef(0);
  const reported = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const release = () => {
      slow.current = 0;
      if (reported.current !== null) reportPreviewPressure(false);
      reported.current = null;
    };
    document.addEventListener("visibilitychange", release);
    return () => {
      document.removeEventListener("visibilitychange", release);
      release();
    };
  }, [enabled]);
  return useCallback(
    (elapsed: number) => {
      if (!enabled || document.hidden) return;
      slow.current =
        elapsed > 2 * LIVE_PLAYBACK_INTERVAL ? slow.current + 1 : 0;
      const now = performance.now();
      if (
        slow.current >= 2 &&
        (reported.current === null || now - reported.current >= 500)
      ) {
        reported.current = now;
        reportPreviewPressure(true);
      } else if (!slow.current && reported.current !== null) {
        reported.current = null;
        reportPreviewPressure(false);
      }
    },
    [enabled],
  );
}

async function draw(
  request: LivePreviewRequest,
  quality: PreviewQuality,
): Promise<LivePreviewReply> {
  const response = await previewResponse(
    request,
    quality,
    AbortSignal.timeout(15000),
  );
  if (response.headers.get("content-type") === "image/png") {
    return {
      frame: Number(response.headers.get("X-Frame")),
      width: Number(response.headers.get("X-Width")),
      height: Number(response.headers.get("X-Height")),
      src: URL.createObjectURL(await response.blob()),
    };
  }
  const result = await response.json();
  const image = result.images[0];
  return {
    frame: result.frame,
    width: image.width,
    height: image.height,
    src: `data:image/png;base64,${image.data}`,
  };
}

export function useLivePreview(
  sceneId: string,
  request: LivePreviewRequest | null,
  enabled: boolean,
  playing: boolean,
  scrubbing = false,
) {
  const [state, setState] = useState<PreviewState | null>(null);
  const [retry, setRetry] = useState(0);
  const [visible, setVisible] = useState(() => !document.hidden);
  const inFlight = useRef<Promise<LivePreviewReply> | null>(null);
  const latestFrame = useRef(0);
  const wake = useRef<(() => void) | null>(null);
  // A moving cursor must not invalidate every in-flight render on a slow GPU.
  // Releasing the pointer restores a frame-specific, standard-quality recipe.
  const moving = playing || scrubbing;
  const spec = request?.spec;
  const sequenceCanvas = request?.sequence_canvas;
  const width = request?.width;
  const height = request?.height;
  const numerator = request?.fps.numerator;
  const denominator = request?.fps.denominator;
  const stillFrame = moving ? undefined : request?.frame;
  const recipe = useMemo(
    () =>
      spec
        ? JSON.stringify({
            spec,
            sequence_canvas: sequenceCanvas,
            width,
            height,
            fps: { numerator, denominator },
            frame: stillFrame,
          })
        : "",
    [spec, sequenceCanvas, width, height, numerator, denominator, stillFrame],
  );
  const active = enabled && visible && !!recipe;
  const pressure = usePreviewPressure(active && moving);

  useEffect(() => {
    latestFrame.current = request?.frame ?? 0;
    wake.current?.();
  }, [request?.frame]);

  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  useEffect(() => {
    const src = state?.reply?.src;
    if (src?.startsWith("blob:")) return () => URL.revokeObjectURL(src);
  }, [state?.reply?.src]);

  useEffect(() => {
    if (!active) return;
    const base: LivePreviewRequest = JSON.parse(recipe);
    let stopped = false;
    let busy = false;
    let timer: number | undefined;
    let lastStarted = -Infinity;
    let lastFrame = -1;
    let level = scrubbing ? 1 : 0;
    let fastFrames = 0;
    const schedule = () => {
      if (
        stopped ||
        busy ||
        timer !== undefined ||
        lastFrame === latestFrame.current
      )
        return;
      const delay = Math.max(
        0,
        lastStarted + LIVE_PLAYBACK_INTERVAL - performance.now(),
      );
      timer = window.setTimeout(() => void render(), delay);
    };
    const render = async () => {
      timer = undefined;
      busy = true;
      // Cancelling a fetch does not stop native GPU work. Wait for the old
      // draw, then take exactly one current target, even after a direction change.
      if (inFlight.current) await inFlight.current.catch(() => {});
      if (stopped) return;
      lastFrame = latestFrame.current;
      lastStarted = performance.now();
      // A moving picture stays ready between frames. Only the first draw of
      // a new recipe needs to update the pending indicator.
      setState((old) =>
        moving && old?.sceneId === sceneId && old.imageRecipe === recipe && !old.error
          ? old
          : {
              sceneId,
              attempt: recipe,
              imageRecipe: old?.sceneId === sceneId ? old.imageRecipe : "",
              reply: old?.sceneId === sceneId ? old.reply : null,
              pending: true,
              error: "",
            },
      );
      const task = draw({ ...base, frame: lastFrame }, qualities[level]);
      inFlight.current = task;
      try {
        const reply = await task;
        if (stopped) {
          if (reply.src.startsWith("blob:")) URL.revokeObjectURL(reply.src);
          return;
        }
        setState({
          sceneId,
          attempt: recipe,
          imageRecipe: recipe,
          reply,
          pending: false,
          error: "",
        });
        if (moving) {
          const elapsed = performance.now() - lastStarted;
          // Reduce raster cost first. Recover more slowly to avoid alternating
          // between two sizes on scenes just over the refresh budget.
          pressure(level === qualities.length - 1 ? elapsed : 0);
          fastFrames =
            elapsed < LIVE_PLAYBACK_INTERVAL * 0.7 ? fastFrames + 1 : 0;
          if (elapsed > LIVE_PLAYBACK_INTERVAL * 1.2)
            level = Math.min(level + 1, qualities.length - 1);
          if (fastFrames >= 5) {
            level = Math.max(0, level - 1);
            fastFrames = 0;
          }
        }
      } catch (error) {
        if (!stopped) {
          wake.current = null;
          setState((old) => ({
            sceneId,
            attempt: recipe,
            imageRecipe: old?.sceneId === sceneId ? old.imageRecipe : "",
            reply: old?.sceneId === sceneId ? old.reply : null,
            pending: false,
            error:
              error instanceof Error && error.name === "TimeoutError"
                ? "实时预览超时。请简化场景代码后重试。"
                : error instanceof Error
                  ? error.message
                  : String(error),
          }));
        }
        return;
      } finally {
        busy = false;
        if (inFlight.current === task) inFlight.current = null;
      }
      if (moving) schedule();
    };
    if (moving) wake.current = schedule;
    // Code edits still debounce. Timeline seeks, including release, do not.
    timer = window.setTimeout(
      () => void render(),
      moving || sequenceCanvas ? 0 : EDIT_DELAY,
    );
    return () => {
      stopped = true;
      wake.current = null;
      window.clearTimeout(timer);
    };
  }, [
    active,
    moving,
    scrubbing,
    recipe,
    retry,
    sceneId,
    sequenceCanvas,
    pressure,
  ]);

  const current = state?.sceneId === sceneId ? state : null;
  return {
    active,
    reply: current?.reply ?? null,
    loading: active && (current?.attempt !== recipe || !!current?.pending),
    stale: !!current?.reply && current.imageRecipe !== recipe,
    error: current?.attempt === recipe ? current.error : "",
    retry: () => setRetry((value) => value + 1),
  };
}
