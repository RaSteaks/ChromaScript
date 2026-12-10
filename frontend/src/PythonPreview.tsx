import { useEffect, useRef, useState } from "react";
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
  label = "Python 动画预览",
  onPresented,
}: {
  spec: MotionSpec;
  frame: number;
  active: boolean;
  label?: string;
  onPresented?: () => void;
}) {
  const [image, setImage] = useState<{
    src: string;
    frame: number;
    recipe: string;
  } | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const wanted = useRef<{ recipe: string; frame: number } | null>(null);
  const recipe = JSON.stringify(spec);
  const latest = useRef({ recipe, spec });
  latest.current = { recipe, spec };

  useEffect(() => {
    if (!active) return;
    const target = Math.max(0, Math.min(spec.frames - 1, Math.floor(frame)));
    wanted.current = { recipe, frame: target };
    const pump = async () => {
      if (busy.current || !wanted.current) return;
      const job = wanted.current;
      wanted.current = null;
      busy.current = true;
      setPending(true);
      try {
        // Edits are debounced by the source editor; recipe identity guards stale replies.
        const reply = await call<FrameReply>("render_motion_frame", {
          spec: JSON.parse(job.recipe) as MotionSpec,
          frame: job.frame,
        });
        if (job.recipe === latest.current.recipe && reply.images[0]) {
          setImage({
            src: `data:${reply.images[0].mime_type};base64,${reply.images[0].data}`,
            frame: job.frame,
            recipe: job.recipe,
          });
          setError("");
        }
      } catch (cause) {
        if (job.recipe === latest.current.recipe)
          setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        busy.current = false;
        setPending(false);
        if (wanted.current) void pump();
      }
    };
    void pump();
  }, [recipe, frame, active, spec.frames]);

  useEffect(() => {
    if (active && image?.recipe === recipe) onPresented?.();
  }, [active, image?.recipe, recipe, onPresented]);

  return (
    <div className="python-preview">
      {image ? (
        <img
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
