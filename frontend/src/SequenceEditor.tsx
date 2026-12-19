import { isDesktop } from "./desktop";
import { menuOwnsKey } from "./commandKeys";
import { useCommand } from "./commands";
import type { MotionCatalog } from "./motionCatalog";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  PackageCheck,
  Magnet,
  MousePointer2,
  Pause,
  Play,
  Redo2,
  Save,
  Scissors,
  SkipBack,
  SkipForward,
  StepBack,
  StepForward,
  Undo2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { ApiError, call, supportsCompactReads } from "./api";
import { ClipInspector, type ClipFeedback } from "./ClipInspector";
import {
  Button,
  Notice,
  PreviewPanel,
  Toast,
  type PreviewPanelHandle,
} from "./components";
import { MediaPool, type PoolItem } from "./MediaPool";
import { PreviewAudio, type PreviewAudioHandle } from "./PreviewAudio";
import {
  SequenceTimeline,
  engineClass,
  type MediaPayload,
  type Selection,
  type TimelineTool,
} from "./SequenceTimeline";
import { SequenceViewer } from "./SequenceViewer";
import {
  MAX_AUDIO_CLIPS,
  addTrack,
  clipEnd,
  deleteClips,
  editPoints,
  emptySequence,
  findClip,
  formatTimecode,
  frameAtRate,
  framesToSeconds,
  insertClip,
  moveClip,
  newClipId,
  overwriteClip,
  secondsToFrame,
  sequenceDuration,
  splitAudio,
  splitClip,
  trimClipEnd,
  workKey,
  workSourceLimit,
  type AudioAsset,
  type AudioClip,
  type FramePosition,
  type SequenceReply,
  type SequenceSpec,
  type VideoClip,
  type WorkKind,
  type WorkSummary,
} from "./sequence";
import type { MotionSpec, Scene, SceneRecord } from "./types";

type Snapshot = { sequence: SequenceSpec; audio: AudioClip[] };
type HistoryEntry = Snapshot & { formatChosen: boolean };
type Layout = { left: number; right: number; timeline: number };

const DESKTOP = isDesktop();
const LAYOUT_KEY = "chromascript.sequence-layout";
const ZOOM_KEY = "chromascript.sequence-zoom";
const HISTORY_LIMIT = 200;
const RATES: [string, string][] = [
  ["24/1", "24"],
  ["24000/1001", "23.976"],
  ["25/1", "25"],
  ["30000/1001", "29.97"],
  ["30/1", "30"],
  ["50/1", "50"],
  ["60000/1001", "59.94"],
  ["60/1", "60"],
];

const readLayout = (): Layout => {
  try {
    const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) || "null");
    if (
      v &&
      [v.left, v.right, v.timeline].every((n: unknown) => typeof n === "number")
    )
      return v;
  } catch {
    /* A corrupt preference falls back to defaults. */
  }
  return { left: 240, right: 340, timeline: 300 };
};

type ProjectAudio = {
  revision_id: string;
  timeline: { clips: AudioClip[] };
  assets: AudioAsset[];
};

/** Strip UI-only fields; the server model forbids unknown audio clip keys. */
const savedAudio = (clips: AudioClip[]) =>
  clips.map((c) => ({
    ...(c.audition_id
      ? { audition_id: c.audition_id, candidate_id: c.candidate_id }
      : {}),
    asset_id: c.asset_id,
    start_seconds: c.start_seconds,
    source_start_seconds: c.source_start_seconds,
    duration_seconds: c.duration_seconds,
    gain_db: c.gain_db,
  }));

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
    !!target.closest(
      ".cm-editor, dialog, [role='dialog'], [popover]:popover-open",
    ));

async function summarize(kind: WorkKind, id: string): Promise<WorkSummary> {
  const reply = await call<{
    record?: SceneRecord;
    scene: Scene | MotionSpec;
    revision_id: string;
  }>(kind === "motion_scene" ? "get_motion_scene" : "get_scene", {
    scene_id: id,
  });
  const motion = kind === "motion_scene" ? (reply.scene as MotionSpec) : null;
  return {
    kind,
    id,
    name: reply.record?.name ?? reply.scene.name,
    engine: motion ? motion.engine : "wgsl",
    revision_id: reply.revision_id,
    frames: motion ? motion.frames : null,
    fps: motion ? motion.fps : null,
    width: motion ? motion.width : null,
    height: motion ? motion.height : null,
    missing: false,
  };
}

/**
 * NLE edit page: media pool | program monitor | inspector + feedback, with the
 * multi-track timeline below. Sequence and audio drafts are saved explicitly
 * with revision checks; conflicts keep the draft (UX-CONTRACT).
 */
export const SequenceEditor = memo(function SequenceEditor({
  projectId,
  audioRefresh = 0,
  scenes,
  active,
  feedback,
  feedbackTarget,
  onClipNames,
  onShortcuts,
  catalog,
  onFeedbackSent,
  onOpenWork,
  onCreateWork,
  onDirty,
  onDeliver,
}: {
  projectId: string;
  audioRefresh?: number;
  scenes: SceneRecord[];
  active: boolean;
  feedback?: ClipFeedback[];
  onFeedbackSent: () => void;
  feedbackTarget: { item: ClipFeedback } | null;
  catalog: MotionCatalog;
  onShortcuts: () => void;
  onClipNames: (
    names: Record<string, { name: string; engine: string }>,
  ) => void;
  onOpenWork: (kind: WorkKind, id: string) => void;
  onCreateWork: () => void;
  onDirty?: (dirty: boolean) => void;
  onDeliver?: () => void;
}) {
  const [saved, setSaved] = useState<SequenceReply | null>(null);
  const [audioSaved, setAudioSaved] = useState<{
    revision: string;
    clips: AudioClip[];
  }>({ revision: "0", clips: [] });
  const [sequence, setSequence] = useState<SequenceSpec>(() => emptySequence());
  const [audio, setAudio] = useState<AudioClip[]>([]);
  const [assets, setAssets] = useState<AudioAsset[]>([]);
  const [works, setWorks] = useState<Record<string, WorkSummary>>({});
  const [peaks, setPeaks] = useState<Record<string, number[][] | undefined>>(
    {},
  );
  // Intent is part of undo history: choosing a preset and then choosing the
  // default again still pins the format. Any saved sequence already owns it.
  const [formatChosen, setFormatChosen] = useState(false);
  const [matched, setMatched] = useState<Snapshot | null>(null);
  const [past, setPast] = useState<HistoryEntry[]>([]);
  const [future, setFuture] = useState<HistoryEntry[]>([]);
  // Keep each point on the clock where it was set. Undoing a rate change can
  // then recover even a frame that fell between frames on the other clock.
  const [cursor, setCursor] = useState<FramePosition>({
    frame: 0,
    rate: sequence.fps,
  });
  const [speed, setSpeed] = useState(0); // 0 = stopped; ±1/2/4/8 shuttle (J/K/L)
  const [scrubbing, setScrubbing] = useState(false);
  const [markPositions, setMarkPositions] = useState<{
    in: FramePosition | null;
    out: FramePosition | null;
  }>({ in: null, out: null });
  const [zoom, setZoomState] = useState(
    () => Number(localStorage.getItem(ZOOM_KEY)) || 4,
  );
  const [tool, setTool] = useState<TimelineTool>("select");
  const [snapping, setSnapping] = useState(true);
  const [selection, setSelection] = useState<Selection>(new Set());
  const [poolItem, setPoolItem] = useState<PoolItem | null>(null);
  const [layout, setLayout] = useState<Layout>(readLayout);
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [poolRefresh, setPoolRefresh] = useState(0);
  const monitorPanel = useRef<PreviewPanelHandle>(null);
  const audioHandle = useRef<PreviewAudioHandle>(null);
  const root = useRef<HTMLDivElement>(null);

  const rate = sequence.fps;
  const playhead = frameAtRate(cursor, rate);
  const marks = useMemo(
    () => ({
      in: markPositions.in && frameAtRate(markPositions.in, rate),
      out: markPositions.out && frameAtRate(markPositions.out, rate),
    }),
    [markPositions, rate],
  );
  // Playback changes the cursor, not the draft. Serializing every clip and
  // audio envelope belongs on the edit path, outside the frame clock.
  const sequenceDirty = useMemo(
    () =>
      !!saved &&
      ((saved.revision_id === "0" && formatChosen) ||
        JSON.stringify(sequence) !== JSON.stringify(saved.sequence)),
    [saved, formatChosen, sequence],
  );
  const audioDirty = useMemo(
    () => JSON.stringify(savedAudio(audio)) !== JSON.stringify(savedAudio(audioSaved.clips)),
    [audio, audioSaved.clips],
  );
  const dirty = sequenceDirty || audioDirty;
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
  const duration = useMemo(
    () => sequenceDuration(sequence, audio, assets),
    [sequence, audio, assets],
  );
  const playing = speed !== 0;
  useEffect(() => {
    const stop = () => {
      if (!active || document.hidden) {
        setSpeed(0);
        setScrubbing(false);
      }
    };
    stop();
    document.addEventListener("visibilitychange", stop);
    return () => document.removeEventListener("visibilitychange", stop);
  }, [active]);
  const previewTrack = useMemo(
    () => ({ timeline: { clips: audio }, assets }),
    [audio, assets],
  );

  const [seen, setSeen] = useState<Record<string, string>>(() => {
    try {
      return (
        JSON.parse(
          localStorage.getItem("chromascript.seen." + projectId) || "{}",
        ) ?? {}
      );
    } catch {
      return {};
    }
  });
  const remember = useCallback((key: string, revision: string) => {
    setSeen((previous) =>
      previous[key] === revision ? previous : { ...previous, [key]: revision },
    );
  }, []);
  useEffect(() => {
    localStorage.setItem(
      "chromascript.seen." + projectId,
      JSON.stringify(seen),
    );
  }, [seen, projectId]);
  useEffect(() => {
    onClipNames(
      Object.fromEntries(
        sequence.tracks.flatMap((track) =>
          track.clips.map((clip) => [
            clip.id,
            {
              name:
                clip.label || works[workKey(clip.work)]?.name || clip.work.id,
              engine: engineClass(works[workKey(clip.work)]),
            },
          ]),
        ),
      ),
    );
  }, [sequence.tracks, works, onClipNames]);
  const clipStates = useMemo(() => {
    const states: Record<string, "pending" | "claimed"> = {};
    for (const item of feedback ?? []) {
      if (
        item.status === "claimed" ||
        (item.status === "pending" && !states[item.clip_id])
      )
        states[item.clip_id] = item.status;
    }
    return states;
  }, [feedback]);

  /* ------------------------------------------------------------ loading */
  const resetHistory = useCallback(() => {
    // Undo entries contain both tracks. Once either baseline is replaced by
    // another client, replaying them could save old clips under a new revision.
    setPast([]);
    setFuture([]);
    setMatched(null);
  }, []);

  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    setLoadError("");
    Promise.all([
      call<SequenceReply>(
        "get_project_sequence",
        { project_id: projectId },
        controller.signal,
      ),
      call<ProjectAudio>("get_project_audio", { project_id: projectId }, controller.signal),
    ])
      .then(([seq, aud]) => {
        if (controller.signal.aborted) return;
        setSaved(seq);
        setSaveError("");
        setSequence(seq.sequence);
        setWorks(seq.works);
        setAudioSaved({ revision: aud.revision_id, clips: aud.timeline.clips });
        setAudio(aud.timeline.clips);
        setAssets(aud.assets);
        setFormatChosen(false);
        resetHistory();
        setSelection(new Set());
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(
          cause instanceof ApiError && cause.code === "operation_unavailable"
            ? "本地服务尚未提供序列剪辑功能，请更新并重启 ChromaScript 服务。"
            : cause instanceof Error
              ? cause.message
              : String(cause),
        );
      });
    return () => controller.abort();
  }, [projectId, reload, resetHistory]);

  // Follow external changes: work revisions (agent edits) always refresh; the
  // sequence itself is adopted only when there is no local draft to protect.
  const draftRef = useRef({
    dirty,
    saved,
    audioDirty,
    audioRevision: audioSaved.revision,
    sequence,
    audio,
    playhead,
  });
  draftRef.current = {
    dirty,
    saved,
    audioDirty,
    audioRevision: audioSaved.revision,
    sequence,
    audio,
    playhead,
  };

  useEffect(() => {
    // Initial loading already includes assets. Re-entering Edit or refreshing
    // the pool picks up Sound-page imports without replacing local clip edits.
    if (!active || !draftRef.current.saved) return;
    const controller = new AbortController();
    const base = draftRef.current.audioRevision;
    void call<ProjectAudio>(
      "get_project_audio",
      { project_id: projectId },
      controller.signal,
    )
      .then((reply) => {
        if (controller.signal.aborted) return;
        setAssets(reply.assets);
        const latest = draftRef.current;
        if (
          !latest.audioDirty &&
          latest.audioRevision === base &&
          reply.revision_id !== base
        ) {
          setAudioSaved({
            revision: reply.revision_id,
            clips: reply.timeline.clips,
          });
          setAudio(reply.timeline.clips);
          resetHistory();
        }
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setNotice(cause instanceof Error ? cause.message : String(cause));
      });
    return () => controller.abort();
  }, [active, projectId, poolRefresh, audioRefresh, resetHistory]);
  useEffect(() => {
    if (!projectId || !active || loadError) return;
    const controller = new AbortController();
    let reading = false;
    let observed: SequenceReply | null = null;
    let version: string | undefined;
    const poll = () => {
      if (reading || document.hidden) return;
      const base = draftRef.current.saved;
      const known = observed === base ? version : base?.version;
      reading = true;
      void call<SequenceReply | { unchanged: true; version: string }>(
        "get_project_sequence",
        {
          project_id: projectId,
          ...(known && supportsCompactReads() ? { if_version: known } : {}),
        },
        AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
      )
        .then((reply) => {
          // A save or reload may have completed while this read was in flight.
          if (
            controller.signal.aborted ||
            draftRef.current.saved !== base ||
            "unchanged" in reply
          )
            return;
          setWorks((w) => ({ ...w, ...reply.works }));
          if (base && reply.revision_id === base.revision_id) {
            // A work-only update may advance the token without changing our
            // undo baseline. Never accept a remote sequence hidden by a draft.
            observed = base;
            version = reply.version;
          } else if (!draftRef.current.dirty && base) {
            setSaved(reply);
            setSequence(reply.sequence);
            resetHistory();
          }
        })
        .catch(() => {
          // A replacement daemon may predate if_version. Resync once without
          // the hint while preserving the current editor and its drafts.
          observed = base;
          version = undefined;
        })
        .finally(() => {
          reading = false;
        });
    };
    const timer = window.setInterval(poll, 4000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [projectId, active, loadError, resetHistory]);

  // Waveform peaks per referenced asset (display aid only).
  useEffect(() => {
    for (const id of new Set(audio.map((c) => c.asset_id))) {
      if (id in peaks) continue;
      setPeaks((p) => ({ ...p, [id]: undefined }));
      void call<{ peaks: number[][] }>("get_audio_peaks", {
        project_id: projectId,
        asset_id: id,
        buckets: 4096,
      })
        .then((r) => setPeaks((p) => ({ ...p, [id]: r.peaks })))
        .catch(() => {
          /* Clips still render without a waveform. */
        });
    }
  }, [audio, peaks, projectId]);

  /* ------------------------------------------------------------ history */
  const apply = useCallback((next: Snapshot) => {
    setSequence(next.sequence);
    setAudio(next.audio);
  }, []);
  const commit = useCallback(
    (_label: string, before: Snapshot) => {
      setPast((p) => [
        ...p.slice(-HISTORY_LIMIT + 1),
        { ...before, formatChosen },
      ]);
      setFuture([]);
    },
    [formatChosen],
  );
  /** Apply an edit and record it as one undo step. */
  const edit = useCallback(
    (next: Snapshot, label: string) => {
      commit(label, { sequence, audio });
      apply(next);
    },
    [commit, apply, sequence, audio],
  );
  const undo = useCallback(() => {
    if (!past.length) return;
    setFuture((f) => [{ sequence, audio, formatChosen }, ...f]);
    const previous = past[past.length - 1];
    setFormatChosen(previous.formatChosen);
    apply(previous);
    setPast((p) => p.slice(0, -1));
  }, [past, sequence, audio, formatChosen, apply]);
  const redo = useCallback(() => {
    if (!future.length) return;
    setPast((p) => [...p, { sequence, audio, formatChosen }]);
    setFormatChosen(future[0].formatChosen);
    apply(future[0]);
    setFuture((f) => f.slice(1));
  }, [future, sequence, audio, formatChosen, apply]);

  /* --------------------------------------------------------------- save */
  const save = useCallback(async (): Promise<string | null> => {
    if (!saved) return null;
    setSaving(true);
    setSaveError("");
    try {
      let revision = saved.revision_id;
      if (sequenceDirty || revision === "0") {
        const reply = await call<{
          revision_id: string;
          version?: string;
          sequence: SequenceSpec;
          works?: Record<string, WorkSummary>;
        }>("set_project_sequence", {
          project_id: projectId,
          expected_revision_id: revision,
          sequence,
        });
        revision = reply.revision_id;
        setSaved({
          ...saved,
          revision_id: reply.revision_id,
          // A write may return just the saved timeline, without a work snapshot.
          version: reply.version,
          // Compare future edits to the submitted draft. A saved reply can have
          // different JSON key order after a project is reopened from SQLite.
          sequence,
          works: reply.works ?? works,
        });
        if (reply.works) setWorks((w) => ({ ...w, ...reply.works }));
      }
      if (audioDirty) {
        const reply = await call<{
          revision_id: string;
          timeline: { clips: AudioClip[] };
        }>("set_project_audio", {
          project_id: projectId,
          expected_revision_id: audioSaved.revision,
          timeline: { clips: savedAudio(audio) },
        });
        setAudioSaved({
          revision: reply.revision_id,
          clips: reply.timeline.clips,
        });
        setAudio((current) =>
          current === audio ? reply.timeline.clips : current,
        );
      }
      return revision;
    } catch (cause) {
      setSaveError(
        cause instanceof ApiError && cause.code === "revision_conflict"
          ? "序列或音轨已在别处（例如 Agent）更新。你的草稿已保留：可撤销本地修改后“读取最新”，或复制后再合并。"
          : cause instanceof Error
            ? cause.message
            : String(cause),
      );
      return null;
    } finally {
      setSaving(false);
    }
  }, [
    saved,
    sequenceDirty,
    audioDirty,
    projectId,
    sequence,
    works,
    audio,
    audioSaved,
  ]);

  /* ----------------------------------------------------------- playback */
  const setPlayhead = useCallback(
    (frame: number) => {
      setCursor((previous) =>
        previous.frame === frame && previous.rate === rate
          ? previous
          : { frame, rate },
      );
    },
    [rate],
  );
  const seek = useCallback(
    (frame: number) => {
      const f = Math.max(0, Math.round(frame));
      setPlayhead(f);
      audioHandle.current?.seek(framesToSeconds(f, rate));
    },
    [rate, setPlayhead],
  );
  const handledFeedback = useRef<typeof feedbackTarget>(null);
  useEffect(() => {
    if (
      !active ||
      !saved ||
      !feedbackTarget ||
      feedbackTarget === handledFeedback.current
    )
      return;
    handledFeedback.current = feedbackTarget;
    const { item } = feedbackTarget;
    const clip = findClip(sequence, item.clip_id)?.clip;
    if (!clip) {
      setNotice("此反馈的片段已移出序列。");
      return;
    }
    setSpeed(0);
    setSelection(new Set(["v:" + clip.id]));
    seek(
      Math.min(
        clipEnd(clip) - 1,
        Math.max(clip.start_frame, item.frame ?? clip.start_frame),
      ),
    );
  }, [active, saved, sequence, feedbackTarget, seek]);
  const clock = useRef<{ origin: number; frame: number; speed: number } | null>(
    null,
  );
  useEffect(() => {
    if (!playing) {
      clock.current = null;
      return;
    }
    clock.current = { origin: performance.now(), frame: playhead, speed };
    let handle = 0;
    const tick = (now: number) => {
      const c = clock.current;
      if (!c) return;
      // Exact rational clock: elapsed seconds × num/den, scaled by shuttle speed.
      const advanced = Math.floor(
        (((now - c.origin) / 1000) * rate.numerator * c.speed) /
          rate.denominator,
      );
      let next = c.frame + advanced;
      const end =
        marks.out !== null && marks.out > c.frame
          ? marks.out
          : Math.max(duration, 1);
      if (next >= end || next < 0) {
        next = Math.max(0, Math.min(next, end));
        setPlayhead(next);
        setSpeed(0);
        return;
      }
      setPlayhead(next);
      handle = requestAnimationFrame(tick);
    };
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
    // Re-anchor on a speed or timebase change. Frame updates share the running clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [speed, rate.numerator, rate.denominator]);
  const togglePlay = useCallback(() => {
    audioHandle.current?.unlock();
    if (playing) setSpeed(0);
    else {
      if (playhead >= duration) seek(marks.in ?? 0);
      setSpeed(1);
    }
  }, [playing, playhead, duration, seek, marks.in]);

  /* -------------------------------------------------------------- edits */
  const selectedVideo = useMemo(() => {
    const keys = [...selection].filter((k) => k.startsWith("v:"));
    return keys.length === 1
      ? findClip(sequence, keys[0].slice(2))
      : null;
  }, [selection, sequence]);
  const selectedAudio = useMemo(() => {
    const keys = [...selection].filter((k) => k.startsWith("a:"));
    return keys.length === 1 && selection.size === 1
      ? Number(keys[0].slice(2))
      : null;
  }, [selection]);
  const selectedClip = selectedVideo?.clip ?? null;
  const targetTrack = selectedVideo?.track ?? 0;

  const addMedia = useCallback(
    async (
      media: MediaPayload,
      lane: { type: "video" | "audio"; track: number } | null,
      frame: number,
      mode: "insert" | "overwrite",
    ) => {
      setNotice("");
      if (media.type === "audio") {
        if (audio.length >= MAX_AUDIO_CLIPS) {
          setNotice(`音轨最多 ${MAX_AUDIO_CLIPS} 个片段。`);
          return;
        }
        const clip: AudioClip = {
          asset_id: media.asset_id,
          start_seconds: framesToSeconds(frame, rate),
          source_start_seconds: 0,
          duration_seconds: null,
          gain_db: 0,
        };
        edit({ sequence, audio: [...audio, clip] }, "添加音频");
        setSelection(new Set([`a:${audio.length}`]));
        return;
      }
      if (lane?.type === "audio") {
        setNotice("作品是视频素材，请放到视频轨道。");
        return;
      }
      if (!saved) return;
      const key = workKey({ kind: media.kind, id: media.id });
      const firstMotion =
        media.kind === "motion_scene" &&
        sequence.tracks.every((track) => !track.clips.length);
      let summary = works[key];
      // Undo can leave a cached summary for a work absent from the saved
      // sequence. Read its current revision before it sets the draft's format.
      if (!summary || firstMotion) {
        try {
          summary = await summarize(media.kind, media.id);
          // Source reads are asynchronous. A later edit or reload owns the
          // current draft, including any format the user chose while waiting.
          if (
            draftRef.current.sequence !== sequence ||
            draftRef.current.audio !== audio ||
            draftRef.current.saved !== saved
          ) {
            setNotice("序列已更新，请重新添加素材。");
            return;
          }
          setWorks((w) => ({ ...w, [key]: summary }));
        } catch (cause) {
          setNotice(cause instanceof Error ? cause.message : String(cause));
          return;
        }
      }
      // WGSL has no authored canvas or clock. Its five-second default, like a
      // finite motion work's source range, is measured on the resulting clock.
      let base = sequence;
      if (
        firstMotion &&
        saved.revision_id === "0" &&
        !formatChosen &&
        summary.width &&
        summary.height &&
        summary.fps &&
        (sequence.width !== summary.width ||
          sequence.height !== summary.height ||
          rate.numerator !== summary.fps.numerator ||
          rate.denominator !== summary.fps.denominator)
      ) {
        base = {
          ...sequence,
          width: summary.width,
          height: summary.height,
          fps: {
            numerator: summary.fps.numerator,
            denominator: summary.fps.denominator,
          },
        };
      }
      const length =
        workSourceLimit(summary, base.fps) ??
        Math.max(1, secondsToFrame(5, base.fps));
      const clip: VideoClip = {
        id: newClipId(),
        work: { kind: media.kind, id: media.id },
        start_frame: frameAtRate({ frame, rate }, base.fps),
        source_start_frame: 0,
        duration_frames: length,
        label: "",
      };
      const track = lane?.track ?? targetTrack;
      const next =
        mode === "insert"
          ? insertClip(base, track, clip)
          : overwriteClip(base, track, clip);
      edit(
        { sequence: next, audio },
        mode === "insert" ? "插入片段" : "覆盖片段",
      );
      setFormatChosen(true);
      if (base !== sequence) setMatched({ sequence: next, audio });
      setSelection(new Set([`v:${clip.id}`]));
    },
    [audio, sequence, works, rate, edit, targetTrack, saved, formatChosen],
  );

  const splitAtPlayhead = useCallback(() => {
    // Split selected clips under the playhead; with no selection, every clip there.
    let next = sequence;
    let nextAudio = audio;
    const scoped = selection.size > 0;
    for (const track of sequence.tracks)
      for (const clip of track.clips)
        if (
          (!scoped || selection.has(`v:${clip.id}`)) &&
          clip.start_frame < playhead &&
          playhead < clipEnd(clip)
        )
          next = splitClip(next, clip.id, playhead);
    const seconds = framesToSeconds(playhead, rate);
    // Audio indices shift after each split, so walk from the end.
    for (let i = audio.length - 1; i >= 0; i--)
      if (!scoped || selection.has(`a:${i}`))
        nextAudio = splitAudio(nextAudio, i, seconds, assets);
    if (next !== sequence || nextAudio !== audio)
      edit({ sequence: next, audio: nextAudio }, "切割");
  }, [sequence, audio, selection, playhead, rate, assets, edit]);

  const removeSelection = useCallback(
    (ripple: boolean) => {
      const ids = new Set(
        [...selection].filter((k) => k.startsWith("v:")).map((k) => k.slice(2)),
      );
      const audioIdx = new Set(
        [...selection]
          .filter((k) => k.startsWith("a:"))
          .map((k) => Number(k.slice(2))),
      );
      if (!ids.size && !audioIdx.size) return;
      edit(
        {
          sequence: deleteClips(sequence, ids, ripple),
          audio: audio.filter((_, i) => !audioIdx.has(i)),
        },
        ripple ? "波纹删除" : "删除",
      );
      setSelection(new Set());
    },
    [selection, sequence, audio, edit],
  );

  const nudge = useCallback(
    (delta: number) => {
      let next = sequence;
      for (const key of selection)
        if (key.startsWith("v:")) {
          const found = findClip(next, key.slice(2));
          if (found)
            next = moveClip(
              next,
              found.clip.id,
              found.track,
              found.clip.start_frame + delta,
            );
        }
      const nextAudio = audio.map((c, i) =>
        selection.has(`a:${i}`)
          ? {
              ...c,
              start_seconds: Math.max(
                0,
                c.start_seconds + framesToSeconds(delta, rate),
              ),
            }
          : c,
      );
      edit({ sequence: next, audio: nextAudio }, "微移");
    },
    [sequence, audio, selection, rate, edit],
  );

  const setZoom = useCallback((value: number) => {
    const z = Math.min(48, Math.max(0.02, value));
    setZoomState(z);
    localStorage.setItem(ZOOM_KEY, String(z));
  }, []);
  const fit = useCallback(() => {
    const width =
      (root.current?.querySelector(".timeline-scroll")?.clientWidth ?? 1000) -
      96;
    setZoom(
      width / Math.max(duration, (rate.numerator / rate.denominator) * 10),
    );
  }, [duration, rate, setZoom]);

  /* ----------------------------------------------------------- keyboard */
  useEffect(() => {
    if (!active) return;
    const key = (e: KeyboardEvent) => {
      if (editable(e.target) || e.defaultPrevented) return;
      if (menuOwnsKey(e, DESKTOP)) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      const handled = () => e.preventDefault();
      if (mod && k === "z") return (handled(), e.shiftKey ? redo() : undo());
      if (mod && k === "y") return (handled(), redo());
      if (mod && k === "s") return (handled(), void save());
      if (mod && (k === "k" || k === "b"))
        return (handled(), splitAtPlayhead());
      if (mod && (k === "=" || k === "+"))
        return (handled(), setZoom(zoom * 1.5));
      if (mod && k === "-") return (handled(), setZoom(zoom / 1.5));
      if (mod) return;
      switch (e.key) {
        case " ":
          return (handled(), togglePlay());
        case "k":
        case "K":
          return (handled(), setSpeed(0));
        case "l":
        case "L":
          audioHandle.current?.unlock();
          return (
            handled(),
            setSpeed((s) => (s <= 0 ? 1 : Math.min(8, s * 2)))
          );
        case "j":
        case "J":
          return (
            handled(),
            setSpeed((s) => (s >= 0 ? -1 : Math.max(-8, s * 2)))
          );
        case "ArrowLeft":
          if (e.altKey) return (handled(), nudge(e.shiftKey ? -10 : -1));
          return (
            handled(),
            setSpeed(0),
            seek(playhead - (e.shiftKey ? 10 : 1))
          );
        case "ArrowRight":
          if (e.altKey) return (handled(), nudge(e.shiftKey ? 10 : 1));
          return (
            handled(),
            setSpeed(0),
            seek(playhead + (e.shiftKey ? 10 : 1))
          );
        case "ArrowUp": {
          const p = editPoints(sequence).filter((f) => f < playhead);
          return (handled(), seek(p.length ? p[p.length - 1] : 0));
        }
        case "ArrowDown": {
          const p = editPoints(sequence).find((f) => f > playhead);
          return (handled(), seek(p ?? duration));
        }
        case "Home":
          return (handled(), seek(0));
        case "End":
          return (handled(), seek(duration));
        case "i":
        case "I":
        case "o":
        case "O": {
          handled();
          const mark = k === "i" ? "in" : "out";
          setMarkPositions((m) => ({ ...m, [mark]: { frame: playhead, rate } }));
          return;
        }
        case "x":
        case "X":
          if (e.altKey)
            return (handled(), setMarkPositions({ in: null, out: null }));
          return;
        case "Delete":
        case "Backspace":
          return (handled(), removeSelection(e.shiftKey));
        case "n":
        case "N":
          return (handled(), setSnapping((s) => !s));
        case "v":
        case "V":
        case "a":
        case "A":
          return (handled(), setTool("select"));
        case "b":
        case "B":
        case "c":
        case "C":
          return (handled(), setTool("blade"));
        case "\\":
          return (handled(), fit());
        case ",":
          if (poolItem)
            return (
              handled(),
              void addMedia(poolItem.media, null, playhead, "insert")
            );
          return;
        case ".":
          if (poolItem)
            return (
              handled(),
              void addMedia(poolItem.media, null, playhead, "overwrite")
            );
          return;
        case "Escape":
          return setSelection(new Set());
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [
    active,
    undo,
    redo,
    save,
    splitAtPlayhead,
    zoom,
    setZoom,
    togglePlay,
    nudge,
    seek,
    playhead,
    rate,
    sequence,
    duration,
    removeSelection,
    fit,
    poolItem,
    addMedia,
  ]);

  useCommand("file.save", () => void save(), {
    when: active,
    enabled: dirty && !saving && !!saved,
  });
  useCommand("timeline.undo", undo, { when: active, enabled: !!past.length });
  useCommand("timeline.redo", redo, { when: active, enabled: !!future.length });
  useCommand("timeline.splitAtPlayhead", splitAtPlayhead, { when: active });
  useCommand("timeline.zoomIn", () => setZoom(zoom * 1.5), {
    when: active,
    enabled: zoom < 48,
  });
  useCommand("timeline.zoomOut", () => setZoom(zoom / 1.5), {
    when: active,
    enabled: zoom > 0.02,
  });
  useCommand("timeline.fit", fit, { when: active });

  /* ------------------------------------------------------------ layout */
  const resize =
    (edge: keyof Layout) => (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const origin = { x: event.clientX, y: event.clientY, layout };
      const move = (e: PointerEvent) => {
        const dx = e.clientX - origin.x;
        const dy = e.clientY - origin.y;
        const next = { ...origin.layout };
        if (edge === "left")
          next.left = Math.min(520, Math.max(180, origin.layout.left + dx));
        if (edge === "right")
          next.right = Math.min(560, Math.max(260, origin.layout.right - dx));
        if (edge === "timeline")
          next.timeline = Math.min(
            window.innerHeight - 260,
            Math.max(160, origin.layout.timeline - dy),
          );
        setLayout(next);
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        setLayout((l) => {
          localStorage.setItem(LAYOUT_KEY, JSON.stringify(l));
          return l;
        });
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    };
  const splitterKeys =
    (edge: keyof Layout, sign: number) => (e: React.KeyboardEvent) => {
      const step = e.shiftKey ? 40 : 10;
      const delta =
        e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -step
          : e.key === "ArrowRight" || e.key === "ArrowDown"
            ? step
            : 0;
      if (!delta) return;
      e.preventDefault();
      setLayout((l) => {
        const next = { ...l, [edge]: l[edge] + delta * sign };
        localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
        return next;
      });
    };

  const updateSettings = (
    patch: Partial<Pick<SequenceSpec, "width" | "height" | "fps">>,
  ) => {
    edit({ sequence: { ...sequence, ...patch }, audio }, "序列设置");
    setFormatChosen(true);
  };
  const hasClips = sequence.tracks.some((t) => t.clips.length > 0);
  // Cursor ticks only change the insertion point. Resolve it on demand so
  // playback doesn't rebuild the media list or disturb its filter and focus.
  const mediaPool = useMemo(
    () => (
      <MediaPool
        works={works}
        catalog={catalog}
        onRefresh={() => {
          catalog.refresh();
          setPoolRefresh((n) => n + 1);
        }}
        scenes={scenes}
        assets={assets}
        selected={poolItem}
        onSelect={setPoolItem}
        onInsert={(item, mode) =>
          void addMedia(item.media, null, draftRef.current.playhead, mode)
        }
        onOpen={(item) =>
          item.media.type === "work" &&
          onOpenWork(item.media.kind, item.media.id)
        }
        onCreate={onCreateWork}
      />
    ),
    [works, catalog, scenes, assets, poolItem, addMedia, onOpenWork, onCreateWork],
  );

  if (!projectId) return <p className="workflow-empty">请先选择项目。</p>;
  if (loadError)
    return (
      <div className="workflow-empty">
        <Notice error text={loadError} />
        <Button onClick={() => setReload((n) => n + 1)}>重试</Button>
      </div>
    );

  return (
    <div
      ref={root}
      className="sequence-editor"
      style={
        {
          "--pool-width": layout.left + "px",
          "--inspector-width": layout.right + "px",
          "--timeline-height": layout.timeline + "px",
        } as React.CSSProperties
      }
    >
      <div className="sequence-toolbar" role="toolbar" aria-label="剪辑工具">
        <div className="toolbar-cluster" role="group" aria-label="保存">
          <Button
            className={dirty ? "primary" : "outline"}
            disabled={!dirty || saving || !saved}
            onClick={() => void save()}
            title="保存序列（⌘S）"
          >
            <Save size={14} /> {saving ? "保存中…" : "保存序列"}
          </Button>
          <span className={"save-state " + (dirty ? "unsaved" : "")}>
            {dirty
              ? "未保存"
              : saved && saved.revision_id !== "0"
                ? "已保存 · " + saved.revision_id.slice(0, 8)
                : "新序列"}
          </span>
        </div>
        <div className="toolbar-cluster" role="group" aria-label="编辑历史">
          <Button
            aria-label="撤销（⌘Z）"
            disabled={!past.length}
            onClick={undo}
          >
            <Undo2 size={14} />
          </Button>
          <Button
            aria-label="重做（⇧⌘Z）"
            disabled={!future.length}
            onClick={redo}
          >
            <Redo2 size={14} />
          </Button>
        </div>
        <div className="toolbar-cluster" role="group" aria-label="片段工具">
          <Button
            aria-label="选择工具（V）"
            aria-pressed={tool === "select"}
            className={tool === "select" ? "active" : ""}
            onClick={() => setTool("select")}
          >
            <MousePointer2 size={14} />
          </Button>
          <Button
            aria-label="刀片工具（B）"
            aria-pressed={tool === "blade"}
            className={tool === "blade" ? "active" : ""}
            onClick={() => setTool("blade")}
          >
            <Scissors size={14} />
          </Button>
          <Button
            aria-label="吸附（N）"
            aria-pressed={snapping}
            className={snapping ? "active" : ""}
            onClick={() => setSnapping((s) => !s)}
          >
            <Magnet size={14} />
          </Button>
        </div>
        <div className="toolbar-cluster" role="group" aria-label="时间线视图">
          <Button
            aria-label="缩小时间线（⌘−）"
            onClick={() => setZoom(zoom / 1.5)}
          >
            <ZoomOut size={15} />
          </Button>
          <label className="zoom-control">
            <span className="sr-only">时间线缩放</span>
            <input
              type="range"
              min={-4}
              max={3.9}
              step={0.01}
              value={Math.log(zoom)}
              onChange={(e) => setZoom(Math.exp(Number(e.target.value)))}
            />
          </label>
          <Button
            aria-label="放大时间线（⌘+）"
            onClick={() => setZoom(zoom * 1.5)}
          >
            <ZoomIn size={15} />
          </Button>
          <Button onClick={fit} title="适配全部（\）">
            适配
          </Button>
        </div>
        <span className="toolbar-spacer" />
        <div className="toolbar-cluster" role="group" aria-label="序列规格">
          <label className="sequence-setting">
            <span>画幅</span>
            <select
              value={`${sequence.width}x${sequence.height}`}
              onChange={(e) => {
                const [w, h] = e.target.value.split("x").map(Number);
                updateSettings({ width: w, height: h });
              }}
            >
              {[
                "1920x1080",
                "3840x2160",
                "1280x720",
                "1080x1920",
                "2160x3840",
                "1080x1080",
                "2048x858",
              ].map((v) => (
                <option key={v} value={v}>
                  {v.replace("x", "×")}
                </option>
              ))}
              {![
                "1920x1080",
                "3840x2160",
                "1280x720",
                "1080x1920",
                "2160x3840",
                "1080x1080",
                "2048x858",
              ].includes(`${sequence.width}x${sequence.height}`) && (
                <option value={`${sequence.width}x${sequence.height}`}>
                  {sequence.width}×{sequence.height}
                </option>
              )}
            </select>
          </label>
          <label className="sequence-setting">
            <span>帧率</span>
            <select
              value={`${rate.numerator}/${rate.denominator}`}
              disabled={hasClips}
              title={
                hasClips
                  ? "序列已有片段；帧位置以帧计，修改帧率前请先清空序列"
                  : undefined
              }
              onChange={(e) => {
                const [numerator, denominator] = e.target.value
                  .split("/")
                  .map(Number);
                updateSettings({ fps: { numerator, denominator } });
              }}
            >
              {RATES.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
              {!RATES.some(
                ([v]) => v === `${rate.numerator}/${rate.denominator}`,
              ) && (
                <option value={`${rate.numerator}/${rate.denominator}`}>
                  {rate.numerator}/{rate.denominator}
                </option>
              )}
            </select>
          </label>
        </div>
        <div className="toolbar-cluster" role="group" aria-label="交付">
          {onDeliver && (
            <Button onClick={onDeliver} title="前往整片交付">
              <PackageCheck size={14} /> 交付整片
            </Button>
          )}
        </div>
      </div>
      {active && (
        <>
          <Toast error text={saveError}>
            <Button onClick={() => setReload((n) => n + 1)}>
              读取最新（放弃本地草稿）
            </Button>
          </Toast>
          <Toast text={notice} error />
          {matched?.sequence === sequence && matched.audio === audio && (
            <Toast
              text={`序列画幅已匹配作品：${sequence.width}×${sequence.height} · ${rate.numerator}${rate.denominator === 1 ? "" : "/" + rate.denominator} fps`}
            >
              <Button onClick={undo}>撤销</Button>
            </Toast>
          )}
        </>
      )}

      <div className="sequence-upper">
        {mediaPool}
        <div
          className="splitter vertical"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整媒体池宽度"
          aria-valuenow={Math.round(layout.left)}
          aria-valuemin={180}
          aria-valuemax={520}
          tabIndex={0}
          onPointerDown={resize("left")}
          onKeyDown={splitterKeys("left", 1)}
        />
        <PreviewPanel
          command={active}
          className="program-monitor"
          ref={monitorPanel}
          label="节目监视器"
          active={active}
          toolbar={
            <div className="monitor-heading">
              <h3>节目监视器</h3>
              <span>
                {sequence.width} × {sequence.height} · {rate.numerator}/{rate.denominator} fps
              </span>
            </div>
          }
        >
          <SequenceViewer
            monitorPanel={monitorPanel}
            durationHasAudio={audio.length > 0}
            onSeen={remember}
            projectId={projectId}
            sequence={sequence}
            works={works}
            playhead={playhead}
            playing={playing}
            scrubbing={scrubbing}
            active={active}
          />
          <div className="transport" role="group" aria-label="播放控制">
            <span className="mono transport-time">
              {formatTimecode(playhead, rate)}
            </span>
            <div className="transport-buttons">
              <Button aria-label="到开头（Home）" onClick={() => seek(0)}>
                <SkipBack size={15} />
              </Button>
              <Button
                aria-label="上一帧（←）"
                onClick={() => seek(playhead - 1)}
              >
                <StepBack size={15} />
              </Button>
              <Button
                className="primary transport-play"
                aria-label={playing ? "暂停（空格）" : "播放（空格）"}
                aria-pressed={playing}
                onClick={togglePlay}
              >
                {playing ? <Pause size={16} /> : <Play size={16} />}
              </Button>
              <Button
                aria-label="下一帧（→）"
                onClick={() => seek(playhead + 1)}
              >
                <StepForward size={15} />
              </Button>
              <Button aria-label="到结尾（End）" onClick={() => seek(duration)}>
                <SkipForward size={15} />
              </Button>
            </div>
            <span className="mono transport-time muted">
              {speed !== 0 && speed !== 1
                ? `${speed > 0 ? "正放" : "倒放"}×${Math.abs(speed)} · `
                : ""}
              {marks.in !== null || marks.out !== null
                ? `入 ${marks.in !== null ? formatTimecode(marks.in, rate) : "—"} 出 ${marks.out !== null ? formatTimecode(marks.out, rate) : "—"} · `
                : ""}
              {formatTimecode(duration, rate)}
            </span>
            <PreviewAudio
              compact
              key={projectId}
              ref={audioHandle}
              draftTrack={previewTrack}
              projectId={projectId}
              active={active}
              playing={speed === 1}
              seconds={framesToSeconds(playhead, rate)}
              duration={Math.max(framesToSeconds(duration, rate), 0.001)}
              frameDuration={rate.denominator / rate.numerator}
              clockKey={`sequence:${projectId}`}
            />
          </div>
        </PreviewPanel>
        <div
          className="splitter vertical"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整检查器宽度"
          aria-valuenow={Math.round(layout.right)}
          aria-valuemin={260}
          aria-valuemax={560}
          tabIndex={0}
          onPointerDown={resize("right")}
          onKeyDown={splitterKeys("right", -1)}
        />
        <ClipInspector
          feedback={feedback}
          onFeedbackSent={onFeedbackSent}
          projectId={projectId}
          sequence={sequence}
          works={works}
          clip={selectedClip}
          audioIndex={selectedAudio}
          audio={audio}
          assets={assets}
          playhead={playhead}
          savedRevision={saved?.revision_id ?? "0"}
          dirty={sequenceDirty}
          onSave={save}
          onMatchRaster={updateSettings}
          onUpdateClip={(clip, label) => {
            const found = findClip(sequence, clip.id);
            if (!found) return;
            // Numeric edits go through the same clamped trim/move rules as dragging.
            let next = sequence;
            if (clip.start_frame !== found.clip.start_frame)
              next = moveClip(next, clip.id, found.track, clip.start_frame);
            if (clip.source_start_frame !== found.clip.source_start_frame) {
              const shift =
                clip.source_start_frame - found.clip.source_start_frame;
              next = {
                ...next,
                tracks: next.tracks.map((t) => ({
                  ...t,
                  clips: t.clips.map((c) =>
                    c.id === clip.id
                      ? {
                          ...c,
                          source_start_frame: Math.max(
                            0,
                            c.source_start_frame + shift,
                          ),
                        }
                      : c,
                  ),
                })),
              };
            }
            if (clip.duration_frames !== found.clip.duration_frames) {
              const current = findClip(next, clip.id)!.clip;
              next = trimClipEnd(
                next,
                clip.id,
                current.start_frame + clip.duration_frames,
                workSourceLimit(works[workKey(clip.work)], rate),
              );
            }
            next = {
              ...next,
              tracks: next.tracks.map((t) => ({
                ...t,
                clips: t.clips.map((c) =>
                  c.id === clip.id ? { ...c, label } : c,
                ),
              })),
            };
            edit({ sequence: next, audio }, "片段属性");
          }}
          onUpdateAudio={(index, clip) =>
            edit(
              {
                sequence,
                audio: audio.map((c, i) => (i === index ? clip : c)),
              },
              "音频属性",
            )
          }
          onIndependent={async (clip) => {
            try {
              const copy = await call<{
                kind: WorkKind;
                id: string;
                revision_id: string;
                name: string;
              }>("duplicate_work", {
                project_id: projectId,
                kind: clip.work.kind,
                work_id: clip.work.id,
              });
              const summary = await summarize(copy.kind, copy.id);
              setWorks((w) => ({ ...w, [workKey(copy)]: summary }));
              const next = {
                ...sequence,
                tracks: sequence.tracks.map((t) => ({
                  ...t,
                  clips: t.clips.map((c) =>
                    c.id === clip.id
                      ? { ...c, work: { kind: copy.kind, id: copy.id } }
                      : c,
                  ),
                })),
              };
              edit({ sequence: next, audio }, "独立作品");
              catalog.refresh();
            } catch (cause) {
              setNotice(cause instanceof Error ? cause.message : String(cause));
            }
          }}
        />
      </div>

      <div
        className="splitter horizontal"
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整时间线高度"
        aria-valuenow={Math.round(layout.timeline)}
        aria-valuemin={160}
        aria-valuemax={900}
        tabIndex={0}
        onPointerDown={resize("timeline")}
        onKeyDown={splitterKeys("timeline", -1)}
      />
      <SequenceTimeline
        onShortcuts={onShortcuts}
        clipStates={clipStates}
        seen={seen}
        sequence={sequence}
        works={works}
        audio={audio}
        assets={assets}
        peaks={peaks}
        playhead={playhead}
        zoom={zoom}
        tool={tool}
        snapping={snapping}
        selection={selection}
        marks={marks}
        scrubbing={scrubbing}
        onSeek={(f, dragging) => {
          setSpeed(0);
          setScrubbing(dragging);
          // Reposition the audio device once, after the final pointer sample.
          if (dragging) setPlayhead(f);
          else seek(f);
        }}
        onZoom={setZoom}
        onSelect={setSelection}
        onChange={(s, a) => apply({ sequence: s, audio: a })}
        onCommit={commit}
        onDropMedia={(media, lane, frame) =>
          void addMedia(media, lane, frame, "overwrite")
        }
        onOpenClip={(id) => {
          const found = findClip(sequence, id);
          if (found) onOpenWork(found.clip.work.kind, found.clip.work.id);
        }}
        onToggleTrack={(track) =>
          edit(
            {
              sequence: {
                ...sequence,
                tracks: sequence.tracks.map((t, i) =>
                  i === track ? { ...t, enabled: !t.enabled } : t,
                ),
              },
              audio,
            },
            "轨道开关",
          )
        }
        onAddTrack={() =>
          edit({ sequence: addTrack(sequence), audio }, "添加轨道")
        }
      />
    </div>
  );
});
