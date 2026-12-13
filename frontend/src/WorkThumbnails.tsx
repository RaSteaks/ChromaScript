import { useEffect, useMemo, useRef, useState } from "react";
import { call } from "./api";
import type { Rate, WorkRef } from "./sequence";

type Canvas = { width: number; height: number; fps: Rate };
type Request = {
  kind: WorkRef["kind"];
  work_id: string;
  revision_id: string;
  height: number;
  canvas?: Canvas;
};
type Tile = { offset: number; frame: number };
type FrameImage = { frame: number; mime_type: string; data: string };
const decoded = new Map<string, HTMLImageElement>();
// The strip height is fixed, but very wide shots can dominate the decoded
// surface cache well before its entry limit. Bound both costs.
const maxDecodedBytes = 32 * 1024 * 1024;
let decodedBytes = 0;
const pending = new Map<string, Promise<HTMLImageElement>>();
// List rows and timeline strips share the same local renderer. Keep requests
// bounded even when a zoom reveals many clips at once. An obsolete strip can
// leave the queue without cancelling a decode another view is waiting for.
const waiting = new Set<() => Promise<void>>();
const batchSize = 32;
let inFlight = 0;

function loadVisibleBatches() {
  while (inFlight < 2) {
    const load = waiting.values().next().value;
    if (!load) return;
    waiting.delete(load);
    inFlight++;
    void load().finally(() => {
      inFlight--;
      loadVisibleBatches();
    });
  }
}

const defaultCanvas: Canvas = {
  width: 1920,
  height: 1080,
  fps: { numerator: 30, denominator: 1 },
};
const firstFrame = [{ offset: 0, frame: 0 }];
export const STRIP_HEIGHT = 32;

async function loadBatch(args: Request, request: string, frames: number[]) {
  const missing = frames.filter(
    (f) => !decoded.has(request + f) && !pending.has(request + f),
  );
  if (missing.length) {
    // Allow for both the renderer lease and capture time. A shared request
    // outlives a single strip, but must eventually give back its queue slot.
    const response = call<{ frames: FrameImage[] }>(
      "render_work_thumbnails",
      { ...args, frames: missing },
      AbortSignal.timeout(180000),
    ).then(
      (reply) => new Map(reply.frames.map((tile) => [tile.frame, tile] as const)),
    );
    for (const frame of missing) {
      const key = request + frame;
      pending.set(
        key,
        response
          .then(async (tiles) => {
            const tile = tiles.get(frame);
            if (!tile) throw new Error("缺少缩略图");
            const image = new Image();
            image.src = `data:${tile.mime_type};base64,${tile.data}`;
            await image.decode();
            decoded.set(key, image);
            decodedBytes += image.naturalWidth * image.naturalHeight * 4;
            while (decoded.size > 384 || decodedBytes > maxDecodedBytes) {
              const oldest = decoded.entries().next().value;
              if (!oldest) break;
              decodedBytes -=
                oldest[1].naturalWidth * oldest[1].naturalHeight * 4;
              decoded.delete(oldest[0]);
            }
            return image;
          })
          .finally(() => pending.delete(key)),
      );
    }
  }
  return Promise.all(
    frames.map(async (frame) => {
      const key = request + frame;
      const hit = decoded.get(key);
      if (hit) {
        decoded.delete(key);
        decoded.set(key, hit);
      }
      const image = hit ?? (await pending.get(key)!);
      return [frame, image.src] as const;
    }),
  );
}

/** Table rows and timeline tiles share revision-pinned requests and decoded images. */
export function WorkThumbnails({
  deferred = false,
  work,
  revision,
  tiles = firstFrame,
  width = 64,
  canvas,
}: {
  deferred?: boolean;
  work: WorkRef;
  revision: string;
  tiles?: Tile[];
  width?: number;
  canvas?: Canvas;
}) {
  const element = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [result, setResult] = useState<{
    request: string;
    images: Map<number, string> | null;
  }>();
  const args = useMemo<Request>(
    () => ({
      kind: work.kind,
      work_id: work.id,
      revision_id: revision,
      height: STRIP_HEIGHT,
      canvas: work.kind === "scene" ? (canvas ?? defaultCanvas) : undefined,
    }),
    [work.kind, work.id, revision, canvas],
  );
  const request = useMemo(() => JSON.stringify(args), [args]);
  const samples = useMemo(
    () => [...new Set(tiles.map((tile) => tile.frame))].join(","),
    [tiles],
  );
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => {
      const intersecting = entries[entries.length - 1].isIntersecting;
      setVisible(intersecting);
      // Offscreen table rows must not pin image strings beyond the shared LRU.
      if (!intersecting) setResult(undefined);
    });
    observer.observe(element.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (deferred || !visible || !samples || !revision) return;
    let current = true;
    const frames = samples.split(",").map(Number);
    const images = new Map<number, string>();
    const load = async () => {
      try {
        const entries = await loadBatch(
          args,
          request,
          frames.splice(0, batchSize),
        );
        if (!current) return;
        for (const [frame, src] of entries) images.set(frame, src);
        // Give other visible clips a turn before starting the next batch.
        if (frames.length) waiting.add(load);
        else setResult({ request, images });
      } catch {
        if (current) setResult({ request, images: null });
      }
    };
    // Debounce changing zoom and discard stale completions after seeking or revision changes.
    const timer = setTimeout(() => {
      waiting.add(load);
      loadVisibleBatches();
    }, 150);
    return () => {
      current = false;
      waiting.delete(load);
      clearTimeout(timer);
    };
  }, [args, request, samples, visible, revision, deferred]);
  return (
    <span ref={element} aria-hidden="true" className="work-thumbnails">
      {(result?.request !== request || result.images !== null) &&
        tiles.map((tile) => {
          const src =
            result?.request === request
              ? result.images?.get(tile.frame)
              : undefined;
          return (
            <span key={tile.offset} style={{ left: tile.offset, width }}>
              {src && <img src={src} alt="" draggable={false} />}
            </span>
          );
        })}
    </span>
  );
}
