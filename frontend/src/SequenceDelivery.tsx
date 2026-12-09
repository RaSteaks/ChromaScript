import { useEffect, useMemo, useState } from "react";
import { Clapperboard, RefreshCw, Send } from "lucide-react";
import { ApiError, call } from "./api";
import { Button, Field, Notice } from "./components";
import { DeliveryDestination } from "./DeliveryDestination";
import { engineClass, engineLabel } from "./SequenceTimeline";
import {
  clipEnd,
  formatTimecode,
  workKey,
  type SequenceReply,
} from "./sequence";
import type { Capability, MotionDeliveryOptions, MotionOutput } from "./types";

// Sequence delivery accepts these encodings (docs/sequence-editor.md › Sequence render).
const SEQUENCE_VIDEOS = new Set([
  "none",
  "srgb",
  "pq",
  "hlg",
  "prores-hq-srgb",
  "prores-hq-pq",
  "prores-hq-hlg",
]);

type Estimate = {
  destination_required_bytes: number;
  workspace_required_bytes: number;
  destination_free_bytes: number;
  workspace_free_bytes: number;
  same_volume: boolean;
  sufficient: boolean;
  unmeasured_components?: string[];
};
type TimePlan = {
  settings: { frames: number; fps: { numerator: number; denominator: number } };
};

const bytes = (n: number) =>
  n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(2)} GiB`
    : `${(n / 1024 ** 2).toFixed(1)} MiB`;

/**
 * 整片交付 (Resolve's Deliver page for the sequence): freezes the saved sequence
 * revision, every referenced work revision and the soundtrack, then renders one
 * ACEScg composite through the shared motion output presets. Submission is an
 * explicit user action with a stable idempotency key per configuration.
 */
export function SequenceDelivery({
  projectId,
  options,
  defaultDirectory,
  active,
  visible,
  sequenceDirty,
  onEdit,
  onSubmitted,
}: {
  projectId: string;
  options: Capability["delivery_export"] | undefined;
  defaultDirectory?: string;
  visible: boolean;
  active: boolean;
  sequenceDirty: boolean;
  onEdit: () => void;
  onSubmitted: (jobId: string) => void;
}) {
  const [reply, setReply] = useState<SequenceReply | null>(null);
  const [videos, setVideos] = useState<MotionDeliveryOptions["videos"]>([]);
  const [video, setVideo] = useState<MotionOutput["video"]>("srgb");
  const [master, setMaster] = useState<16 | 32 | null>(null);
  const [quality, setQuality] = useState<"quality" | "balanced" | "speed">(
    "quality",
  );
  const [encoder, setEncoder] = useState<"auto" | "software" | "hardware">(
    "auto",
  );
  const [directory, setDirectory] = useState("");
  const [directoryError, setDirectoryError] = useState("");
  const [plan, setPlan] = useState<TimePlan | null>(null);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [estimateError, setEstimateError] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!active || !projectId) return;
    const controller = new AbortController();
    setError("");
    Promise.all([
      call<SequenceReply>(
        "get_project_sequence",
        { project_id: projectId },
        controller.signal,
      ),
      call<MotionDeliveryOptions>(
        "get_motion_delivery_options",
        { engine: "three-float-v1" },
        controller.signal,
      ),
    ])
      .then(([seq, opts]) => {
        if (controller.signal.aborted) return;
        setReply(seq);
        setVideos(opts.videos.filter((v) => SEQUENCE_VIDEOS.has(v.value)));
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => controller.abort();
  }, [active, projectId, reload]);

  const clips = useMemo(
    () => reply?.sequence.tracks.flatMap((t) => t.clips) ?? [],
    [reply],
  );
  const engines = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of clips) {
      const summary = reply?.works[workKey(c.work)];
      seen.set(engineClass(summary), engineLabel(summary));
    }
    return [...seen.entries()];
  }, [clips, reply]);
  const hasSdr = engines.some(([key]) => key === "react");
  const end = clips.reduce((m, c) => Math.max(m, clipEnd(c)), 0);
  const output: MotionOutput = useMemo(
    () => ({
      master_bit_depth: master,
      video,
      render_scale: 1,
      render_workers: 1,
      temporal_samples: 1,
      video_quality: quality,
      video_encoder: encoder,
    }),
    [master, video, quality, encoder],
  );
  const selected = videos.find((v) => v.value === video);
  const invalid =
    (video === "none" && master === null) ||
    (selected !== undefined && !selected.available) ||
    (video !== "none" &&
      reply !== null &&
      (reply.sequence.width % 2 !== 0 || reply.sequence.height % 2 !== 0));
  const revision = reply?.revision_id ?? "0";
  const target = directory || defaultDirectory || "";
  // A stable key per frozen configuration makes a retried click idempotent.
  const recipe = JSON.stringify({ projectId, revision, output, target });
  const idempotency = useMemo(
    () =>
      `seq-${typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : Date.now()}`,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recipe],
  );

  // Time plan and storage estimate follow the saved revision and output recipe.
  useEffect(() => {
    if (!active || !reply || revision === "0" || !clips.length || invalid) {
      setPlan(null);
      setEstimate(null);
      return;
    }
    const controller = new AbortController();
    setEstimateError("");
    const timer = window.setTimeout(() => {
      Promise.all([
        call<TimePlan>(
          "get_sequence_time_plan",
          { project_id: projectId, expected_revision_id: revision, output },
          controller.signal,
        ),
        call<Estimate>(
          "estimate_sequence_render",
          {
            project_id: projectId,
            expected_revision_id: revision,
            output,
            ...(target ? { export_directory: target } : {}),
          },
          controller.signal,
        ),
      ])
        .then(([p, e]) => {
          if (controller.signal.aborted) return;
          setPlan(p);
          setEstimate(e);
        })
        .catch((cause: unknown) => {
          if (!controller.signal.aborted)
            setEstimateError(
              cause instanceof Error ? cause.message : String(cause),
            );
        });
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [
    active,
    reply,
    revision,
    clips.length,
    invalid,
    output,
    projectId,
    target,
  ]);

  const submit = async () => {
    setSubmitting(true);
    setError("");
    try {
      const result = await call<{ job: { id: string } }>(
        "submit_sequence_render",
        {
          project_id: projectId,
          expected_revision_id: revision,
          output,
          ...(target ? { export_directory: target } : {}),
          idempotency_key: idempotency,
        },
      );
      onSubmitted(result.job.id);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "revision_conflict") {
        setError("序列已更新，已重新读取；请确认后再提交。");
        setReload((n) => n + 1);
      } else setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSubmitting(false);
    }
  };

  const fps = reply?.sequence.fps;
  return (
    <section
      hidden={!visible}
      className="sequence-delivery"
      aria-labelledby="sequence-delivery-title"
    >
      <div className="section-heading">
        <h3 id="sequence-delivery-title">
          <Clapperboard size={16} aria-hidden="true" /> 整片交付（序列）
        </h3>
        <Button
          aria-label="重新读取序列"
          onClick={() => setReload((n) => n + 1)}
        >
          <RefreshCw size={14} />
        </Button>
      </div>
      {sequenceDirty && (
        <Notice text="剪辑页有未保存的序列修改；交付只使用已保存的版本。" />
      )}
      {sequenceDirty && <Button onClick={onEdit}>返回剪辑保存</Button>}
      {reply && !clips.length && (
        <div className="workflow-empty">
          <p>序列还没有片段。先在“剪辑”中把作品放到时间线上。</p>
          <Button className="primary" onClick={onEdit}>
            前往剪辑
          </Button>
        </div>
      )}
      {reply && clips.length > 0 && fps && (
        <>
          <dl className="inspector-facts mono sequence-summary">
            <dt>修订</dt>
            <dd>{revision.slice(0, 8)}</dd>
            <dt>画幅</dt>
            <dd>
              {reply.sequence.width}×{reply.sequence.height}
            </dd>
            <dt>帧率</dt>
            <dd>
              {fps.numerator}/{fps.denominator}
            </dd>
            <dt>时长</dt>
            <dd>
              {formatTimecode(plan?.settings.frames ?? end, fps)}（
              {plan?.settings.frames ?? end} 帧）
            </dd>
            <dt>片段</dt>
            <dd>
              {clips.length} 个 ·{" "}
              {engines.map(([, label]) => label).join(" / ")}
            </dd>
          </dl>
          <div className="sequence-delivery-fields">
            <Field label="视频" id="sequence-video">
              <select
                id="sequence-video"
                value={video}
                onChange={(e) =>
                  setVideo(e.target.value as MotionOutput["video"])
                }
              >
                {videos.map((v) => (
                  <option key={v.value} value={v.value} disabled={!v.available}>
                    {v.label}
                    {v.available ? "" : `（${v.reason || "不可用"}）`}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="ACEScg EXR 母版" id="sequence-master">
              <select
                id="sequence-master"
                value={master === null ? "none" : String(master)}
                onChange={(e) =>
                  setMaster(
                    e.target.value === "none"
                      ? null
                      : (Number(e.target.value) as 16 | 32),
                  )
                }
              >
                <option value="none">不导出母版（仅视频）</option>
                <option value="16">16-bit half</option>
                <option value="32">32-bit float</option>
              </select>
            </Field>
            {video !== "none" && (
              <>
                <Field label="编码质量" id="sequence-quality">
                  <select
                    id="sequence-quality"
                    value={quality}
                    onChange={(e) =>
                      setQuality(e.target.value as typeof quality)
                    }
                  >
                    <option value="quality">质量优先</option>
                    <option value="balanced">平衡</option>
                    <option value="speed">速度优先</option>
                  </select>
                </Field>
                <Field label="编码器" id="sequence-encoder">
                  <select
                    id="sequence-encoder"
                    value={encoder}
                    onChange={(e) =>
                      setEncoder(e.target.value as typeof encoder)
                    }
                  >
                    <option value="auto">自动</option>
                    <option value="software">软件</option>
                    <option value="hardware">硬件</option>
                  </select>
                </Field>
              </>
            )}
          </div>
          {video === "none" && master === null && (
            <Notice error text="仅视频交付需要选择一种视频编码。" />
          )}
          {video !== "none" &&
            (reply.sequence.width % 2 !== 0 ||
              reply.sequence.height % 2 !== 0) && (
              <Notice error text="视频编码需要偶数宽高，请在剪辑页调整画幅。" />
            )}
          {hasSdr && (
            <p className="technical-note">
              序列含 React SDR 片段：HDR 输出中 SDR 白按 BT.2408 图形白（203
              cd/m²）放置；SDR 输出使用 sRGB
              视图的逆变换保持外观。实际映射记录在交付的 verification.json。
            </p>
          )}
          <DeliveryDestination
            variant="sequence"
            options={options}
            defaultDirectory={defaultDirectory}
            value={directory}
            error={directoryError}
            disabled={submitting}
            videoOnly={master === null}
            onChange={(value) => {
              setDirectory(value);
              setDirectoryError("");
            }}
          />
          {estimate && (
            <p
              className={
                "technical-note " + (estimate.sufficient ? "" : "warning")
              }
            >
              预计目标需 {bytes(estimate.destination_required_bytes)}（可用{" "}
              {bytes(estimate.destination_free_bytes)}）
              {!estimate.same_volume &&
                ` · 工作区需 ${bytes(estimate.workspace_required_bytes)}（可用 ${bytes(estimate.workspace_free_bytes)}）`}
              {estimate.sufficient ? "" : " · 空间不足"}
            </p>
          )}
          <Notice error text={estimateError} />
          <Notice error text={error} />
          <Button
            className="primary"
            disabled={
              submitting ||
              invalid ||
              sequenceDirty ||
              revision === "0" ||
              (estimate !== null && !estimate.sufficient)
            }
            onClick={() => void submit()}
          >
            <Send size={14} /> {submitting ? "提交中…" : "提交整片交付"}
          </Button>
        </>
      )}
      {!reply && !error && <p className="panel-description">正在读取序列…</p>}
      {!reply && error && <Notice error text={error} />}
    </section>
  );
}
