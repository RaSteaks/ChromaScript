import { relativeTime } from "./AgentQueue";
import { useEffect, useId, useState } from "react";
import { Copy, Send } from "lucide-react";
import { ApiError, call } from "./api";
import { Button, Field, Notice, Textarea } from "./components";
import { engineClass, engineLabel } from "./SequenceTimeline";
import {
  audioLength,
  formatTimecode,
  workKey,
  type AudioAsset,
  type AudioClip,
  type SequenceSpec,
  type VideoClip,
  type WorkSummary,
} from "./sequence";

export type ClipFeedback = {
  id: string;
  seq: number;
  clip_id: string;
  work: { kind: string; id: string };
  base_revision_id: string;
  frame: number | null;
  source_frame: number | null;
  message: string;
  status: "pending" | "claimed" | "resolved" | "dismissed";
  note: string;
  result_revision_id: string | null;
  created_at: string;
  updated_at: string;
  delivered_at: string | null;
};

const STATUS: Record<ClipFeedback["status"], string> = {
  pending: "等待 Agent",
  claimed: "Agent 处理中",
  resolved: "已修改",
  dismissed: "未采纳",
};

/** Integer field that commits on blur/Enter, so typing never floods undo history. */
function FrameField({
  label,
  value,
  min,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  onCommit: (v: number) => void;
}) {
  const id = useId();
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text);
    if (Number.isInteger(n) && n >= min && n !== value) onCommit(n);
    else setText(String(value));
  };
  return (
    <Field label={label} id={id}>
      <input
        id={id}
        inputMode="numeric"
        className="mono"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
    </Field>
  );
}

/**
 * Right-hand inspector. For a video clip it also hosts the feedback window:
 * the message is queued by the daemon and delivered over MCP to the connected
 * agent, which edits only this clip's work (see docs/sequence-editor.md).
 */
export function ClipInspector({
  projectId,
  feedback,
  onFeedbackSent,
  sequence,
  works,
  clip,
  audioIndex,
  audio,
  assets,
  playhead,
  savedRevision,
  dirty,
  onSave,
  onMatchRaster,
  onUpdateClip,
  onUpdateAudio,
  onIndependent,
}: {
  projectId: string;
  feedback?: ClipFeedback[];
  onFeedbackSent: () => void;
  sequence: SequenceSpec;
  works: Record<string, WorkSummary>;
  clip: VideoClip | null;
  audioIndex: number | null;
  audio: AudioClip[];
  assets: AudioAsset[];
  playhead: number;
  savedRevision: string;
  dirty: boolean;
  onSave: () => Promise<string | null>;
  onMatchRaster: (raster: Pick<SequenceSpec, "width" | "height">) => void;
  onUpdateClip: (clip: VideoClip, label: string) => void;
  onUpdateAudio: (index: number, clip: AudioClip) => void;
  onIndependent: (clip: VideoClip) => Promise<void>;
}) {
  if (clip) {
    return (
      <VideoInspector
        feedback={feedback}
        onFeedbackSent={onFeedbackSent}
        key={clip.id}
        projectId={projectId}
        sequence={sequence}
        works={works}
        clip={clip}
        playhead={playhead}
        savedRevision={savedRevision}
        dirty={dirty}
        onSave={onSave}
        onMatchRaster={onMatchRaster}
        onUpdateClip={onUpdateClip}
        onIndependent={onIndependent}
      />
    );
  }
  if (audioIndex !== null && audio[audioIndex]) {
    const a = audio[audioIndex];
    const asset = assets.find((x) => x.id === a.asset_id);
    return (
      <section className="clip-inspector" aria-label="音频片段属性">
        <div className="panel-bar">
          <h3>音频片段</h3>
        </div>
        <p className="inspector-name">{asset?.name ?? a.asset_id}</p>
        <dl className="inspector-facts mono">
          <dt>起点</dt>
          <dd>{a.start_seconds.toFixed(3)} 秒</dd>
          <dt>入点</dt>
          <dd>{a.source_start_seconds.toFixed(3)} 秒</dd>
          <dt>时长</dt>
          <dd>{audioLength(a, assets).toFixed(3)} 秒</dd>
        </dl>
        <GainField
          value={a.gain_db}
          onCommit={(gain_db) => onUpdateAudio(audioIndex, { ...a, gain_db })}
        />
        <p className="hint">
          音频在时间线上拖动、修剪或切割；保存后进入交付冻结的项目音轨。
        </p>
      </section>
    );
  }
  return (
    <section className="clip-inspector" aria-label="检查器">
      <div className="panel-bar">
        <h3>检查器</h3>
      </div>
      <p className="hint">
        选择时间线上的片段以查看属性，并向 Agent 发送针对该片段的修改反馈。
      </p>
      <dl className="inspector-facts mono">
        <dt>序列</dt>
        <dd>
          {sequence.width}×{sequence.height}
        </dd>
        <dt>帧率</dt>
        <dd>
          {sequence.fps.numerator}/{sequence.fps.denominator}
        </dd>
        <dt>轨道</dt>
        <dd>{sequence.tracks.length}</dd>
      </dl>
    </section>
  );
}

function GainField({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (v: number) => void;
}) {
  const id = useId();
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text);
    if (Number.isFinite(n) && n >= -96 && n <= 12 && n !== value) onCommit(n);
    else setText(String(value));
  };
  return (
    <Field label="增益 (dB, −96…12)" id={id}>
      <input
        id={id}
        className="mono"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
      />
    </Field>
  );
}

function VideoInspector({
  projectId,
  feedback,
  onFeedbackSent,
  sequence,
  works,
  clip,
  playhead,
  savedRevision,
  dirty,
  onSave,
  onMatchRaster,
  onUpdateClip,
  onIndependent,
}: {
  projectId: string;
  feedback?: ClipFeedback[];
  onFeedbackSent: () => void;
  sequence: SequenceSpec;
  works: Record<string, WorkSummary>;
  clip: VideoClip;
  playhead: number;
  savedRevision: string;
  dirty: boolean;
  onSave: () => Promise<string | null>;
  onMatchRaster: (raster: Pick<SequenceSpec, "width" | "height">) => void;
  onUpdateClip: (clip: VideoClip, label: string) => void;
  onIndependent: (clip: VideoClip) => Promise<void>;
}) {
  const summary = works[workKey(clip.work)];
  const sourceRaster =
    summary?.width &&
    summary.height &&
    summary.width * sequence.height !== summary.height * sequence.width
      ? { width: summary.width, height: summary.height }
      : null;
  const uses = sequence.tracks
    .flatMap((t) => t.clips)
    .filter((c) => workKey(c.work) === workKey(clip.work)).length;
  const messageId = useId();
  const [message, setMessage] = useState("");
  const [withFrame, setWithFrame] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const items =
    feedback?.filter((item) => item.clip_id === clip.id).slice(0, 20) ?? [];
  const [labelText, setLabelText] = useState(clip.label);
  useEffect(() => setLabelText(clip.label), [clip.label]);
  const inside =
    playhead >= clip.start_frame &&
    playhead < clip.start_frame + clip.duration_frames;

  const send = async () => {
    setSending(true);
    setError("");
    try {
      // Feedback targets a saved clip; unsaved edits are saved first (revision checked).
      const revision =
        dirty || savedRevision === "0" ? await onSave() : savedRevision;
      if (!revision) throw new Error("请先解决序列保存问题，再发送反馈。");
      await call<ClipFeedback>("send_clip_feedback", {
        project_id: projectId,
        sequence_revision_id: revision,
        clip_id: clip.id,
        message: message.trim(),
        ...(withFrame ? { frame: inside ? playhead : clip.start_frame } : {}),
      });
      onFeedbackSent();
      setMessage("");
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.code === "revision_conflict"
          ? "序列已在别处更新。请重新读取后再发送；你的反馈文字已保留。"
          : cause instanceof Error
            ? cause.message
            : String(cause),
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <section
      className="clip-inspector video-inspector"
      aria-label="片段属性与反馈"
    >
      <div className="inspector-scroll">
        <div className="panel-bar">
          <h3>片段</h3>
          <span className={"engine-chip engine-" + engineClass(summary)}>
            {engineLabel(summary)}
          </span>
        </div>
        <Field label="片段名称" id={messageId + "-label"}>
          <input
            id={messageId + "-label"}
            value={labelText}
            placeholder={summary?.name ?? ""}
            maxLength={120}
            onChange={(e) => setLabelText(e.target.value)}
            onBlur={() =>
              labelText !== clip.label && onUpdateClip(clip, labelText)
            }
            onKeyDown={(e) =>
              e.key === "Enter" &&
              labelText !== clip.label &&
              onUpdateClip(clip, labelText)
            }
          />
        </Field>
        <dl className="inspector-facts mono">
          <dt>作品</dt>
          <dd>{summary?.name ?? "缺失"}</dd>
          <dt>修订</dt>
          <dd>{summary?.revision_id.slice(0, 8) ?? "—"}</dd>
          <dt>起点</dt>
          <dd>{formatTimecode(clip.start_frame, sequence.fps)}</dd>
        </dl>
        {sourceRaster && (
          <div className="inspector-shared">
            <p>
              作品与序列的宽高比不同。匹配画幅会应用到整条序列，保留当前帧率。
            </p>
            <Button onClick={() => onMatchRaster(sourceRaster)}>
              将序列画幅改为 {sourceRaster.width}×{sourceRaster.height}
            </Button>
          </div>
        )}
        <h4>时间</h4>
        <div className="inspector-grid">
          <FrameField
            label="起点帧"
            value={clip.start_frame}
            min={0}
            onCommit={(v) =>
              onUpdateClip({ ...clip, start_frame: v }, labelText)
            }
          />
          <FrameField
            label="入点帧"
            value={clip.source_start_frame}
            min={0}
            onCommit={(v) =>
              onUpdateClip({ ...clip, source_start_frame: v }, labelText)
            }
          />
          <FrameField
            label="时长帧"
            value={clip.duration_frames}
            min={1}
            onCommit={(v) =>
              onUpdateClip({ ...clip, duration_frames: v }, labelText)
            }
          />
        </div>
        {uses > 1 && (
          <div className="inspector-shared">
            <p className="hint">
              此作品被 {uses} 个片段共用；修改代码会同时影响它们。
            </p>
            <Button onClick={() => void onIndependent(clip)}>
              <Copy size={14} /> 复制为独立作品
            </Button>
          </div>
        )}

        <h4>反馈给 Agent</h4>
        <ol className="feedback-list">
          {items.map((item) => (
            <li key={item.id} className={"feedback-item status-" + item.status}>
              <div className="feedback-meta">
                <span className={"state-chip status-" + item.status}>
                  {STATUS[item.status]}
                </span>
                {item.delivered_at && <span>已送达</span>}
                {item.result_revision_id && (
                  <span>→ {item.result_revision_id.slice(0, 8)}</span>
                )}
                <time className="mono" dateTime={item.created_at}>
                  {relativeTime(item.created_at)}
                </time>
              </div>
              <p>{item.message}</p>
              {item.note && <p className="hint">Agent：{item.note}</p>}
            </li>
          ))}
        </ol>
      </div>
      <div className="feedback-panel" aria-label="片段反馈">
        <Textarea
          aria-label="反馈内容"
          rows={3}
          maxLength={4000}
          value={message}
          placeholder="例如：粒子在 2 秒后更密集，颜色偏暖，结尾淡出。"
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            if (
              (e.metaKey || e.ctrlKey) &&
              e.key === "Enter" &&
              message.trim() &&
              !e.nativeEvent.isComposing &&
              !e.repeat &&
              !summary?.missing &&
              !sending
            )
              void send();
          }}
        />
        <div className="feedback-actions">
          <label className="checkbox">
            <input
              type="checkbox"
              checked={withFrame}
              onChange={(e) => setWithFrame(e.target.checked)}
            />
            附带当前帧（
            {inside
              ? `源帧 ${clip.source_start_frame + playhead - clip.start_frame}`
              : "片段首帧"}
            ）
          </label>
          <Button
            className="primary"
            disabled={!message.trim() || sending || summary?.missing}
            onClick={() => void send()}
          >
            <Send size={14} />{" "}
            {sending ? "发送中…" : dirty ? "保存序列并发送" : "发送"}
          </Button>
        </div>
        <small className="hint">⌘↵ 发送</small>
        <Notice error text={error} />
      </div>
    </section>
  );
}
