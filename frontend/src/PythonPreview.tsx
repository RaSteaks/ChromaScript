import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePreviewPressure } from "./livePreview";
import { PreviewTimeline } from "./PreviewTimeline";
import { call } from "./api";
import { frameAspectStyle, Notice } from "./components";
import type { MotionSpec } from "./types";

type FrameReply = {
  frame: number;
  images: { data: string; mime_type: string }[];
  minimum?: number[];
  maximum?: number[];
};

/**
 * Python (numpy) animations have no browser runtime: each preview frame is
 * rendered by the local daemon (`render_motion_frame`) in the declared linear
 * space and returned as an OCIO-rendered sRGB PNG. The ACEScg float values stay
 * on the backend; only display copies reach the page. One request is in flight
 * at a time and the newest requested frame wins, so slow scripts never queue.
 */
export function PythonPreview({
  spec,
  frame,
  active,
  moving = false,
  revision,
  label = "Python 动画预览",
  onPresented,
}: {
  spec: MotionSpec;
  frame: number;
  active: boolean;
  moving?: boolean;
  revision?: string;
  label?: string;
  onPresented?: () => void;
}) {
  const [image, setImage] = useState<{
    src: string;
    frame: number;
    recipe: string;
    revision?: string;
  } | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const picture = useRef<HTMLImageElement>(null);
  const enqueue = useRef<((frame: number) => void) | null>(null);
  const recipe = useMemo(() => JSON.stringify(spec), [spec]);
  const pressure = usePreviewPressure(active && moving);
  const target = Math.max(0, Math.min(spec.frames - 1, Math.floor(frame)));
  const latest = useRef({ spec, target, moving, pressure });
  latest.current = { spec, target, moving, pressure };

  useLayoutEffect(() => {
    if (!active) return;
    // One pump owns one visible revision. Pointer motion replaces its pending
    // frame without aborting the in-flight draw on every pointer event.
    const controller = new AbortController();
    const signal = controller.signal;
    const source = latest.current.spec;
    let wanted: number | null = null;
    let busy = false;
    const pump = async () => {
      busy = true;
      setPending(true);
      while (wanted !== null && !signal.aborted) {
        const frame = wanted;
        wanted = null;
        const started = performance.now();
        try {
          const reply = await call<FrameReply>(
            "render_motion_frame",
            { spec: source, frame },
            signal,
          );
          if (signal.aborted) return;
          const view = latest.current;
          // Script dimensions are part of the composition. Skip obsolete
          // requests instead of resizing the canvas under a Python script.
          if (!view.moving && view.target !== reply.frame) continue;
          view.pressure(performance.now() - started);
          const png = reply.images[0];
          setImage({
            src: `data:${png.mime_type};base64,${png.data}`,
            frame: reply.frame,
            recipe,
            revision,
          });
          setError("");
        } catch (cause) {
          if (signal.aborted) return;
          if (wanted === null)
            setError(cause instanceof Error ? cause.message : String(cause));
        }
      }
      busy = false;
      setPending(false);
    };
    enqueue.current = (next) => {
      wanted = next;
      if (!busy) void pump();
    };
    return () => {
      enqueue.current = null;
      wanted = null;
      controller.abort();
    };
  }, [active, recipe, revision]);

  useEffect(() => {
    enqueue.current?.(target);
  }, [active, recipe, revision, target]);

  useEffect(() => {
    const element = picture.current;
    if (
      !active ||
      !onPresented ||
      !element ||
      !image ||
      image.recipe !== recipe ||
      image.revision !== revision
    )
      return;
    // Identical PNG bytes do not fire a second load event. Decode the displayed
    // element for each accepted reply, including a comment-only source edit.
    let current = true;
    void element.decode().then(
      () => {
        if (
          current &&
          (latest.current.moving || latest.current.target === image.frame)
        )
          onPresented();
      },
      () => {
        if (current) setError("Python 预览图片解码失败。");
      },
    );
    return () => {
      current = false;
    };
  }, [active, image, recipe, revision, onPresented]);

  return (
    <div className="python-preview">
      {image ? (
        <img
          ref={picture}
          className="viewer-image"
          alt={`${label}，第 ${image.frame} 帧`}
          src={image.src}
        />
      ) : (
        <div className="viewer-gap" role="status">
          {pending ? "正在由本地 Python 渲染…" : "尚无画面"}
        </div>
      )}
      <Notice error text={error} />
    </div>
  );
}

/**
 * Single-work authoring view: backend frames plus the shared transport. Playback
 * advances on the exact rational clock; slow scripts skip frames rather than
 * queue requests (the preview always renders the newest wanted frame).
 */
export function PythonWorkbenchPreview({
  spec,
  active,
}: {
  spec: MotionSpec | null;
  active: boolean;
}) {
  const [frame, setFrame] = useState(0);
  const [playing, setPlaying] = useState(false);
  const last = spec ? spec.frames - 1 : 0;
  useEffect(() => {
    if (!playing || !spec || !active) return;
    const origin = performance.now();
    const start = frame;
    let handle = 0;
    const tick = (now: number) => {
      const next =
        start +
        Math.floor(
          (((now - origin) / 1000) * spec.fps.numerator) / spec.fps.denominator,
        );
      if (next > last) {
        setFrame(last);
        setPlaying(false);
        return;
      }
      setFrame(next);
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
    // Restart the clock only on play/pause or a new timebase.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, spec?.fps.numerator, spec?.fps.denominator, active]);
  return (
    <section className="python-workbench-preview" aria-label="Python 动画预览">
      <div className="section-heading">
        <h2>实时预览</h2>
        <span className="tiny-label">本地 Python · ACEScg → sRGB 显示副本</span>
      </div>
      <div className="python-frame" style={frameAspectStyle(spec)}>
        {spec ? (
          <PythonPreview
            spec={spec}
            frame={Math.min(frame, last)}
            active={active}
            moving={playing}
          />
        ) : (
          <p className="panel-description">请先完善动画规格。</p>
        )}
      </div>
      <PreviewTimeline
        frame={Math.min(frame, last)}
        maxFrame={last}
        playing={playing}
        disabled={!spec}
        animation
        onPlay={() => {
          if (!playing && frame >= last) setFrame(0);
          setPlaying((p) => !p);
        }}
        onSeek={(f) => {
          setPlaying(false);
          setFrame(f);
        }}
      />
    </section>
  );
}
