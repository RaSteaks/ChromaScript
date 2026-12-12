import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type DragEvent as ReactDragEvent,
} from "react";
import { WorkThumbnails, STRIP_HEIGHT } from "./WorkThumbnails";
import { Eye, EyeOff, Plus } from "lucide-react";
import { Button } from "./components";
import {
  audioLanes,
  audioLength,
  clipEnd,
  editPoints,
  formatTimecode,
  framesToSeconds,
  moveAudio,
  moveClip,
  secondsToFrame,
  snap,
  splitAudio,
  splitClip,
  thumbnailTiles,
  trimAudioEnd,
  trimAudioStart,
  trimClipEnd,
  trimClipStart,
  workKey,
  workSourceLimit,
  type AudioAsset,
  type AudioClip,
  type SequenceSpec,
  type WorkSummary,
} from "./sequence";

/** Media dragged from the pool: a saved work (video) or an audio asset. */
export type MediaPayload =
  | { type: "work"; kind: WorkSummary["kind"]; id: string }
  | { type: "audio"; asset_id: string };
export const MEDIA_MIME = "application/x-chromascript-media";
export type TimelineTool = "select" | "blade";
/** Selection keys: `v:<clip id>` for video, `a:<index>` for audio clips. */
export type Selection = Set<string>;

const HEADER_WIDTH = 76;
const RULER_HEIGHT = 28;
const VIDEO_HEIGHT = 56;
const AUDIO_HEIGHT = 44;
const EDGE = 7; // px trim handle width
const SNAP_PX = 8;

type Drag = {
  mode: "move" | "trim-start" | "trim-end";
  key: string;
  originX: number;
  originSequence: SequenceSpec;
  originAudio: AudioClip[];
  moved: boolean;
};

export function SequenceTimeline({
  sequence,
  clipStates,
  seen,
  works,
  audio,
  assets,
  peaks,
  playhead,
  zoom,
  tool,
  snapping,
  selection,
  marks,
  scrubbing,
  onSeek,
  onZoom,
  onSelect,
  onChange,
  onCommit,
  onDropMedia,
  onOpenClip,
  onToggleTrack,
  onAddTrack,
  onShortcuts,
}: {
  sequence: SequenceSpec;
  clipStates: Record<string, "pending" | "claimed">;
  seen: Record<string, string>;
  works: Record<string, WorkSummary>;
  audio: AudioClip[];
  assets: AudioAsset[];
  peaks: Record<string, number[][] | undefined>;
  playhead: number;
  zoom: number; // CSS px per sequence frame
  tool: TimelineTool;
  snapping: boolean;
  selection: Selection;
  marks: { in: number | null; out: number | null };
  scrubbing: boolean;
  onSeek: (frame: number, dragging: boolean) => void;
  onZoom: (zoom: number) => void;
  onSelect: (selection: Selection) => void;
  /** Live update while dragging; not recorded in undo history. */
  onChange: (sequence: SequenceSpec, audio: AudioClip[]) => void;
  /** One undoable step, from the state before the gesture to the result. */
  onCommit: (
    label: string,
    before: { sequence: SequenceSpec; audio: AudioClip[] },
  ) => void;
  onDropMedia: (
    media: MediaPayload,
    lane: { type: "video" | "audio"; track: number },
    frame: number,
  ) => void;
  onOpenClip: (clipId: string) => void;
  onToggleTrack: (track: number) => void;
  onShortcuts: () => void;
  onAddTrack: () => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ left: 0, width: 0 });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const update = () =>
      setView({ left: Math.max(0, el.scrollLeft), width: el.clientWidth });
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, []);
  const drag = useRef<Drag | null>(null);
  const [dropFrame, setDropFrame] = useState<number | null>(null);
  const rate = sequence.fps;
  const canvas = useMemo(
    () => ({ width: sequence.width, height: sequence.height, fps: rate }),
    [sequence.width, sequence.height, rate],
  );
  const lanes = useMemo(() => audioLanes(audio, assets), [audio, assets]);
  const audioLaneCount = Math.max(1, ...lanes.map((l) => l + 1));
  const duration = useMemo(() => {
    let end = 0;
    for (const t of sequence.tracks)
      for (const c of t.clips) end = Math.max(end, clipEnd(c));
    audio.forEach((c) => {
      end = Math.max(
        end,
        secondsToFrame(c.start_seconds + audioLength(c, assets), rate),
      );
    });
    return end;
  }, [sequence, audio, assets, rate]);
  // Leave room after the last clip to drop new media, like an NLE's open timeline.
  const contentFrames =
    Math.max(duration, playhead) +
    Math.ceil(600 / zoom) +
    (rate.numerator / rate.denominator) * 10;
  const contentWidth = Math.ceil(contentFrames * zoom);
  const trackOrder = sequence.tracks.map(
    (_, i) => sequence.tracks.length - 1 - i,
  );

  const frameAt = useCallback(
    (clientX: number) => {
      const box = scroller.current!.getBoundingClientRect();
      const x =
        clientX - box.left - HEADER_WIDTH + scroller.current!.scrollLeft;
      return Math.max(0, Math.round(x / zoom));
    },
    [zoom],
  );
  const snapTargets = useCallback(
    (exclude: Set<string>) => {
      // Selection keys are "v:<id>"; editPoints excludes by bare clip id.
      const ids = new Set(
        [...exclude].filter((k) => k.startsWith("v:")).map((k) => k.slice(2)),
      );
      const points = editPoints(sequence, ids);
      points.push(playhead);
      if (marks.in !== null) points.push(marks.in);
      if (marks.out !== null) points.push(marks.out);
      audio.forEach((c, i) => {
        if (exclude.has(`a:${i}`)) return;
        points.push(secondsToFrame(c.start_seconds, rate));
        points.push(
          secondsToFrame(c.start_seconds + audioLength(c, assets), rate),
        );
      });
      return points;
    },
    [sequence, playhead, marks, audio, assets, rate],
  );
  const snapped = useCallback(
    (frame: number, exclude: Set<string>) =>
      snapping
        ? snap(
            frame,
            snapTargets(exclude),
            Math.max(1, Math.round(SNAP_PX / zoom)),
          )
        : frame,
    [snapping, snapTargets, zoom],
  );

  // Keep the playhead visible during playback/stepping (page-style follow).
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || drag.current) return;
    const x = playhead * zoom;
    const view = el.clientWidth - HEADER_WIDTH;
    if (x < el.scrollLeft || x > el.scrollLeft + view - 24)
      el.scrollLeft = Math.max(0, x - view * 0.1);
  }, [playhead, zoom]);

  const anchor = useRef<{ frame: number; offset: number } | null>(null);
  const previousZoom = useRef(zoom);
  // Ctrl/⌘ or Alt + wheel (and trackpad pinch) zooms around the pointer.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey && !event.altKey) return;
      event.preventDefault();
      const box = el.getBoundingClientRect();
      anchor.current = {
        frame: frameAt(event.clientX),
        offset: event.clientX - box.left - HEADER_WIDTH,
      };
      onZoom(zoom * Math.exp(-event.deltaY * 0.002));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [zoom, onZoom, frameAt]);

  // After a zoom, keep the anchor frame under the same screen position.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || previousZoom.current === zoom) return;
    const a = anchor.current ?? {
      frame: playhead,
      offset: playhead * previousZoom.current - el.scrollLeft,
    };
    el.scrollLeft = Math.max(0, a.frame * zoom - a.offset);
    anchor.current = null;
    previousZoom.current = zoom;
  }, [zoom, playhead]);

  /* ---------------------------------------------------------- scrubbing */
  const scrubSession = useRef<AbortController | null>(null);
  useEffect(() => () => scrubSession.current?.abort(), []);
  const scrub = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    scrubSession.current?.abort();
    const session = new AbortController();
    scrubSession.current = session;
    const signal = session.signal;
    const pointer = event.pointerId;
    event.currentTarget.setPointerCapture(pointer);
    let x = event.clientX;
    let pending = 0;
    onSeek(frameAt(x), true);
    // Keep the most recent coordinate, not a queue of pointer events. Release
    // must also commit a sample that arrived between display refreshes.
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return;
      x = e.clientX;
      if (!pending) pending = requestAnimationFrame(() => {
        pending = 0;
        onSeek(frameAt(x), true);
      });
    };
    const finish = () => {
      session.abort();
      scrubSession.current = null;
      if (scroller.current) onSeek(frameAt(x), false);
    };
    const up = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return;
      if (e.type === "pointerup") x = e.clientX;
      finish();
    };
    signal.addEventListener("abort", () => cancelAnimationFrame(pending));
    window.addEventListener("pointermove", move, { signal });
    window.addEventListener("pointerup", up, { signal });
    window.addEventListener("pointercancel", up, { signal });
    event.currentTarget.addEventListener("lostpointercapture", up, { signal });
    window.addEventListener("blur", finish, { signal });
    document.addEventListener("visibilitychange", finish, { signal });
  };

  /* -------------------------------------------------------- clip gestures */
  const select = (key: string, additive: boolean) => {
    if (additive) {
      const next = new Set(selection);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      onSelect(next);
    } else if (!selection.has(key) || selection.size > 1)
      onSelect(new Set([key]));
  };

  const startGesture = (event: ReactPointerEvent<HTMLElement>, key: string) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const frame = frameAt(event.clientX);
    if (tool === "blade") {
      // Razor at the pointer, snapping to the playhead and edit points.
      const at = snapped(frame, new Set());
      const before = { sequence, audio };
      if (key.startsWith("v:")) {
        const next = splitClip(sequence, key.slice(2), at);
        if (next !== sequence) {
          onChange(next, audio);
          onCommit("切割片段", before);
        }
      } else {
        const next = splitAudio(
          audio,
          Number(key.slice(2)),
          framesToSeconds(at, rate),
          assets,
        );
        if (next !== audio) {
          onChange(sequence, next);
          onCommit("切割音频", before);
        }
      }
      return;
    }
    select(key, event.shiftKey || event.metaKey || event.ctrlKey);
    const box = event.currentTarget.getBoundingClientRect();
    const local = event.clientX - box.left;
    const mode: Drag["mode"] =
      local <= EDGE
        ? "trim-start"
        : local >= box.width - EDGE
          ? "trim-end"
          : "move";
    drag.current = {
      mode,
      key,
      originX: event.clientX,
      originSequence: sequence,
      originAudio: audio,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const continueGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d) return;
    const deltaFrames = Math.round((event.clientX - d.originX) / zoom);
    if (!d.moved && Math.abs(event.clientX - d.originX) < 3) return;
    d.moved = true;
    const exclude = new Set([d.key]);
    if (d.key.startsWith("v:")) {
      const id = d.key.slice(2);
      const original = d.originSequence.tracks
        .flatMap((t) => t.clips)
        .find((c) => c.id === id);
      if (!original) return;
      const limit = workSourceLimit(works[workKey(original.work)], rate);
      let next = d.originSequence;
      if (d.mode === "move") {
        // Snap whichever edge (head or tail) lands closest to a target.
        const head = original.start_frame + deltaFrames;
        const snappedHead = snapped(head, exclude);
        const snappedTail =
          snapped(head + original.duration_frames, exclude) -
          original.duration_frames;
        const start = snappedHead !== head ? snappedHead : snappedTail;
        // Vertical movement retargets the track under the pointer.
        const target = (
          document.elementFromPoint(
            event.clientX,
            event.clientY,
          ) as HTMLElement | null
        )?.closest<HTMLElement>("[data-video-track]");
        const fromTrack = d.originSequence.tracks.findIndex((t) =>
          t.clips.some((c) => c.id === id),
        );
        const track = target ? Number(target.dataset.videoTrack) : fromTrack;
        next = moveClip(d.originSequence, id, track, start);
      } else if (d.mode === "trim-start")
        next = trimClipStart(
          d.originSequence,
          id,
          snapped(original.start_frame + deltaFrames, exclude),
        );
      else
        next = trimClipEnd(
          d.originSequence,
          id,
          snapped(clipEnd(original) + deltaFrames, exclude),
          limit,
        );
      onChange(next, d.originAudio);
    } else {
      const index = Number(d.key.slice(2));
      const original = d.originAudio[index];
      const startFrame = secondsToFrame(original.start_seconds, rate);
      const endFrame = secondsToFrame(
        original.start_seconds + audioLength(original, assets),
        rate,
      );
      let next = d.originAudio;
      if (d.mode === "move") {
        // Keep the sub-frame offset of unaligned clips; snap by whole frames.
        const head = snapped(startFrame + deltaFrames, exclude);
        next = moveAudio(
          d.originAudio,
          index,
          original.start_seconds + framesToSeconds(head - startFrame, rate),
        );
      } else if (d.mode === "trim-start")
        next = trimAudioStart(
          d.originAudio,
          index,
          framesToSeconds(snapped(startFrame + deltaFrames, exclude), rate),
          assets,
        );
      else
        next = trimAudioEnd(
          d.originAudio,
          index,
          framesToSeconds(snapped(endFrame + deltaFrames, exclude), rate),
          assets,
        );
      onChange(d.originSequence, next);
    }
  };

  const endGesture = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved)
      onCommit(d.mode === "move" ? "移动片段" : "修剪片段", {
        sequence: d.originSequence,
        audio: d.originAudio,
      });
  };

  /* ------------------------------------------------------------- drops */
  const accepts = (event: ReactDragEvent) =>
    event.dataTransfer.types.includes(MEDIA_MIME);
  const dragOver = (event: ReactDragEvent) => {
    if (!accepts(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDropFrame(snapped(frameAt(event.clientX), new Set()));
  };
  const drop = (
    event: ReactDragEvent,
    lane: { type: "video" | "audio"; track: number },
    frame = snapped(frameAt(event.clientX), new Set()),
  ) => {
    if (!accepts(event)) return;
    event.preventDefault();
    setDropFrame(null);
    try {
      const media = JSON.parse(
        event.dataTransfer.getData(MEDIA_MIME),
      ) as MediaPayload;
      onDropMedia(media, lane, frame);
    } catch {
      /* Foreign drag payloads are ignored. */
    }
  };

  /* ------------------------------------------------------------ render */
  const x = (frame: number) => frame * zoom;
  const cursor = tool === "blade" ? "timeline-blade" : "";
  const empty =
    !audio.length && sequence.tracks.every((track) => !track.clips.length);
  const videoHeight = trackOrder.length * VIDEO_HEIGHT;

  return (
    <div className={"sequence-timeline " + cursor} aria-label="序列时间线">
      <div
        className="timeline-scroll"
        ref={scroller}
        onDragOver={(event) => {
          if (empty && !event.defaultPrevented && accepts(event)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            setDropFrame(0);
          }
        }}
        onDrop={(event) => {
          // Dropping into the empty area below the lanes starts the sequence at zero.
          if (empty && !event.defaultPrevented)
            drop(event, { type: "video", track: 0 }, 0);
        }}
        onDragLeave={() => setDropFrame(null)}
      >
        <div
          className="timeline-content"
          style={{ width: contentWidth + HEADER_WIDTH }}
        >
          <div className="timeline-ruler-row" style={{ height: RULER_HEIGHT }}>
            <div
              className="timeline-corner mono"
              style={{ width: HEADER_WIDTH }}
            >
              {formatTimecode(playhead, rate)}
            </div>
            <div
              className="timeline-ruler"
              role="slider"
              tabIndex={-1}
              aria-label="时间线播放头"
              aria-valuemin={0}
              aria-valuemax={Math.max(duration, playhead)}
              aria-valuenow={playhead}
              aria-valuetext={formatTimecode(playhead, rate)}
              onPointerDown={scrub}
            >
              <Ruler width={contentWidth} zoom={zoom} rate={rate} view={view} />
              {[marks.in, marks.out].map(
                (mark, i) =>
                  mark !== null && (
                    <i
                      key={i}
                      className="ruler-mark"
                      style={{ left: x(mark) }}
                      aria-hidden="true"
                    />
                  ),
              )}
              {marks.in !== null &&
                marks.out !== null &&
                marks.out > marks.in && (
                  <div
                    className="timeline-range"
                    style={{
                      left: x(marks.in),
                      width: x(marks.out - marks.in),
                    }}
                  />
                )}
            </div>
          </div>

          {trackOrder.map((trackIndex) => {
            const track = sequence.tracks[trackIndex];
            return (
              <div
                className="timeline-lane"
                key={"v" + trackIndex}
                style={{ height: VIDEO_HEIGHT }}
              >
                <div
                  className="timeline-header"
                  style={{ width: HEADER_WIDTH }}
                >
                  <span className="mono">{track.name}</span>
                  <Button
                    className="icon-button"
                    aria-pressed={!track.enabled}
                    aria-label={
                      track.enabled
                        ? `隐藏 ${track.name}`
                        : `显示 ${track.name}`
                    }
                    onClick={() => onToggleTrack(trackIndex)}
                  >
                    {track.enabled ? <Eye size={14} /> : <EyeOff size={14} />}
                  </Button>
                </div>
                <div
                  className={
                    "timeline-track video" + (track.enabled ? "" : " disabled")
                  }
                  data-video-track={trackIndex}
                  onPointerDown={(e) => {
                    if (e.target === e.currentTarget) {
                      onSelect(new Set());
                      scrub(e);
                    }
                  }}
                  onDragOver={dragOver}
                  onDrop={(e) => drop(e, { type: "video", track: trackIndex })}
                >
                  {track.clips.map((clip) => {
                    const summary = works[workKey(clip.work)];
                    const state = clipStates[clip.id];
                    const lastSeen = seen[workKey(clip.work)];
                    const revised =
                      !!lastSeen &&
                      !!summary?.revision_id &&
                      lastSeen !== summary.revision_id;
                    const tileWidth = Math.max(
                      1,
                      Math.round(
                        (STRIP_HEIGHT * sequence.width) / sequence.height,
                      ),
                    );
                    const tiles =
                      summary && view.width > 0
                        ? thumbnailTiles(
                            clip,
                            rate,
                            summary,
                            zoom,
                            tileWidth,
                            view.left - tileWidth,
                            view.left + view.width - HEADER_WIDTH + tileWidth,
                          )
                        : [];
                    const key = `v:${clip.id}`;
                    const name = clip.label || summary?.name || "缺失作品";
                    return (
                      <div
                        key={clip.id}
                        role="button"
                        tabIndex={0}
                        aria-pressed={selection.has(key)}
                        aria-label={`${name}，${formatTimecode(clip.start_frame, rate)} 起，${clip.duration_frames} 帧${state ? (state === "claimed" ? "，处理中" : "，等待") : ""}${revised ? "，新修订" : ""}`}
                        className={
                          "timeline-clip engine-" +
                          engineClass(summary) +
                          (selection.has(key) ? " selected" : "") +
                          (summary?.missing || !summary ? " missing" : "")
                        }
                        style={{
                          left: x(clip.start_frame),
                          width: Math.max(2, x(clip.duration_frames)),
                        }}
                        onPointerDown={(e) => startGesture(e, key)}
                        onPointerMove={continueGesture}
                        onPointerUp={endGesture}
                        onPointerCancel={endGesture}
                        onDoubleClick={() => onOpenClip(clip.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            e.stopPropagation();
                            if (e.key === "Enter" && selection.has(key))
                              onOpenClip(clip.id);
                            else select(key, e.shiftKey);
                          }
                        }}
                      >
                        <span
                          className="clip-handle start"
                          aria-hidden="true"
                        />
                        {tiles.length > 0 && (
                          <WorkThumbnails
                            deferred={scrubbing}
                            work={clip.work}
                            revision={summary.revision_id}
                            canvas={canvas}
                            tiles={tiles}
                            width={tileWidth}
                          />
                        )}
                        <span className="clip-label">
                          <span className="clip-title">{name}</span>
                          <span className="clip-meta">
                            <span
                              className={
                                "engine-chip engine-" + engineClass(summary)
                              }
                            >
                              {engineLabel(summary)}
                            </span>
                            {state && (
                              <span className={"state-chip status-" + state}>
                                {state === "claimed" ? "处理中" : "等待"}
                              </span>
                            )}
                            {revised && (
                              <span className="state-chip new-revision">
                                新修订
                              </span>
                            )}
                          </span>
                        </span>
                        <span className="clip-handle end" aria-hidden="true" />
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}

          <div className="timeline-divider" />

          {Array.from({ length: audioLaneCount }, (_, lane) => (
            <div
              className="timeline-lane"
              key={"a" + lane}
              style={{ height: AUDIO_HEIGHT }}
            >
              <div className="timeline-header" style={{ width: HEADER_WIDTH }}>
                <span className="mono">A{lane + 1}</span>
              </div>
              <div
                className="timeline-track audio"
                onPointerDown={(e) => {
                  if (e.target === e.currentTarget) {
                    onSelect(new Set());
                    scrub(e);
                  }
                }}
                onDragOver={dragOver}
                onDrop={(e) => drop(e, { type: "audio", track: lane })}
              >
                {audio.map((clip, index) => {
                  if (lanes[index] !== lane) return null;
                  const key = `a:${index}`;
                  const length = audioLength(clip, assets);
                  const asset = assets.find((a) => a.id === clip.asset_id);
                  const left =
                    (clip.start_seconds * rate.numerator * zoom) /
                    rate.denominator;
                  const width = Math.max(
                    2,
                    (length * rate.numerator * zoom) / rate.denominator,
                  );
                  return (
                    <div
                      key={key}
                      role="button"
                      tabIndex={0}
                      aria-pressed={selection.has(key)}
                      aria-label={`音频 ${asset?.name ?? clip.asset_id}，${clip.start_seconds.toFixed(3)} 秒起，${length.toFixed(3)} 秒`}
                      className={
                        "timeline-clip audio" +
                        (selection.has(key) ? " selected" : "")
                      }
                      style={{ left, width }}
                      onPointerDown={(e) => startGesture(e, key)}
                      onPointerMove={continueGesture}
                      onPointerUp={endGesture}
                      onPointerCancel={endGesture}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          e.stopPropagation();
                          select(key, e.shiftKey);
                        }
                      }}
                    >
                      <Waveform
                        peaks={peaks[clip.asset_id]}
                        assetSeconds={asset?.duration_seconds ?? 0}
                        from={clip.source_start_seconds}
                        length={length}
                        gainDb={clip.gain_db}
                        width={width}
                      />
                      <span className="clip-handle start" aria-hidden="true" />
                      <span className="clip-title">
                        {asset?.name ?? "音频"}
                      </span>
                      <span className="clip-handle end" aria-hidden="true" />
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Playhead and drop guide span every lane below the ruler. */}
          <div
            className="timeline-playhead"
            aria-hidden="true"
            style={{
              left: HEADER_WIDTH + x(playhead),
              height:
                RULER_HEIGHT + videoHeight + audioLaneCount * AUDIO_HEIGHT + 1,
            }}
          />
          {dropFrame !== null && (
            <div
              className="timeline-drop"
              aria-hidden="true"
              style={{
                left: HEADER_WIDTH + x(dropFrame),
                top: RULER_HEIGHT,
                height: videoHeight + audioLaneCount * AUDIO_HEIGHT + 1,
              }}
            />
          )}
        </div>
      </div>
      {empty && (
        <div className="timeline-empty">
          把媒体池里的作品拖到这里，或选中后按 <kbd>,</kbd> 插入
        </div>
      )}
      <div className="timeline-footer">
        <Button
          onClick={onAddTrack}
          disabled={sequence.tracks.length >= 8}
          aria-label="添加视频轨道"
        >
          <Plus size={14} /> 视频轨
        </Button>
        <Button onClick={onShortcuts}>
          快捷键 <kbd>?</kbd>
        </Button>
      </div>
    </div>
  );
}

export function engineClass(summary: WorkSummary | undefined): string {
  if (!summary || summary.missing) return "missing";
  if (summary.kind === "scene") return "wgsl";
  if (summary.engine === null || summary.engine.startsWith("remotion"))
    return "react";
  if (summary.engine.startsWith("python")) return "python";
  return "three";
}
export function engineLabel(summary: WorkSummary | undefined): string {
  return {
    wgsl: "WGSL",
    react: "React SDR",
    python: "Python",
    three: "Three.js",
    missing: "缺失",
  }[engineClass(summary)]!;
}

/** Adaptive ticks: major steps land on whole seconds when zoomed out. */
function Ruler({
  width,
  zoom,
  rate,
  view,
}: {
  width: number;
  zoom: number;
  rate: SequenceSpec["fps"];
  view: { left: number; width: number };
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    // Only the visible slice is drawn; the canvas follows the scroll position.
    const dpr = window.devicePixelRatio || 1;
    const visible = Math.min(width, view.width + 200);
    c.width = Math.ceil(visible * dpr);
    c.height = Math.ceil(RULER_HEIGHT * dpr);
    c.style.width = visible + "px";
    c.style.left = view.left + "px";
    const g = c.getContext("2d");
    if (!g) return;
    g.scale(dpr, dpr);
    const style = getComputedStyle(c);
    const muted = style.getPropertyValue("--color-muted").trim() || "#999";
    const border = style.getPropertyValue("--color-border").trim() || "#444";
    const fps = rate.numerator / rate.denominator;
    const nominal = Math.max(1, Math.ceil(fps));
    const steps = [
      1,
      2,
      5,
      10,
      nominal,
      nominal * 2,
      nominal * 5,
      nominal * 10,
      nominal * 30,
      nominal * 60,
      nominal * 300,
      nominal * 600,
    ];
    const major = steps.find((s) => s * zoom >= 80) ?? steps[steps.length - 1];
    const minor =
      steps
        .slice()
        .reverse()
        .find((s) => s < major && s * zoom >= 8 && major % s === 0) ?? major;
    g.clearRect(0, 0, visible, RULER_HEIGHT);
    g.font = "10px " + (style.getPropertyValue("--font-mono") || "monospace");
    g.textBaseline = "top";
    const first = Math.floor(view.left / zoom / minor) * minor;
    for (let f = first; f * zoom <= view.left + visible; f += minor) {
      const px = Math.round(f * zoom - view.left) + 0.5;
      const isMajor = f % major === 0;
      g.fillStyle = isMajor ? muted : border;
      g.fillRect(px, isMajor ? 12 : 20, 1, isMajor ? 16 : 8);
      if (isMajor) {
        const label = formatTimecode(f, rate);
        // The sticky track header occupies part of the measured scroll viewport.
        const laneEnd = Math.min(view.width - HEADER_WIDTH, width - view.left);
        if (px >= 0 && px + 3 + g.measureText(label).width <= laneEnd)
          g.fillText(label, px + 3, 2);
      }
    }
  }, [width, zoom, rate, view]);
  return (
    <canvas ref={canvas} className="timeline-ruler-canvas" aria-hidden="true" />
  );
}

/** Sample peaks (linear full scale) for the trimmed slice; display only, not loudness. */
function Waveform({
  peaks,
  assetSeconds,
  from,
  length,
  gainDb,
  width,
}: {
  peaks: number[][] | undefined;
  assetSeconds: number;
  from: number;
  length: number;
  gainDb: number;
  width: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = canvas.current;
    if (!c || !peaks?.length || !assetSeconds) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.min(4096, Math.max(1, Math.round(width)));
    const h = AUDIO_HEIGHT - 6;
    c.width = Math.ceil(w * dpr);
    c.height = Math.ceil(h * dpr);
    c.style.width = w + "px";
    const g = c.getContext("2d");
    if (!g) return;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    g.fillStyle =
      getComputedStyle(c).getPropertyValue("--color-clipWave").trim() || "#9bb";
    const gain = 10 ** (gainDb / 20);
    const perSecond = peaks.length / assetSeconds;
    for (let px = 0; px < w; px++) {
      const a = Math.floor((from + (px / w) * length) * perSecond);
      const b = Math.max(
        a + 1,
        Math.floor((from + ((px + 1) / w) * length) * perSecond),
      );
      let lo = 0;
      let hi = 0;
      for (let i = a; i < b && i < peaks.length; i++) {
        lo = Math.min(lo, peaks[i][0]);
        hi = Math.max(hi, peaks[i][1]);
      }
      const top = (0.5 - Math.min(1, hi * gain) / 2) * h;
      const bottom = (0.5 - Math.max(-1, lo * gain) / 2) * h;
      g.fillRect(px, top, 1, Math.max(1, bottom - top));
    }
  }, [peaks, assetSeconds, from, length, gainDb, width]);
  return <canvas ref={canvas} className="clip-wave" aria-hidden="true" />;
}
