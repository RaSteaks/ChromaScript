import { GltfImportDialog } from "./GltfImportDialog";
import { gltfBlockReason } from "./desktopDrop";
import { createPortal } from "react-dom";
import { MotionOutputReview } from "./MotionOutputReview";
import { JobElapsed } from "./JobElapsed";
import {
  MotionStorageEstimate,
  motionSampleKey,
  type StorageSample,
} from "./MotionStorageEstimate";
import {
  useCallback,
  useEffect,
  memo,
  useMemo,
  useRef,
  useState,
  useImperativeHandle,
  type Ref,
} from "react";
import { Box, Copy, Download, Film, Square } from "lucide-react";
import { ApiError, artifactUrl, call, connect, supportsCompactReads } from "./api";
import { observeJobs } from "./jobEvents";
import {
  Button,
  Disclosure,
  Field,
  Modal,
  Notice,
  Toast,
  Textarea,
} from "./components";
import { CodeEditor } from "./LazyCodeEditor";
import { MotionSourceFiles, sourceFilesError } from "./MotionSourceEditor";
import { DeliveryDestination } from "./DeliveryDestination";
import { OpenExportFolder } from "./ExportFolders";
import { MotionPreview } from "./MotionPreview";
import { PythonWorkbenchPreview } from "./PythonPreview";
import type {
  Artifact,
  Capability,
  Job,
  MotionCapabilities,
  MotionReply,
  MotionSpec,
  MotionSource,
  MotionSourceSpace,
  MotionOutput,
  MotionDeliveryOptions,
  MotionVerification,
  SceneRecord,
} from "./types";

type Draft = {
  engine: MotionSpec["engine"];
  source_color_space: MotionSourceSpace;
  preserved_layers: MotionSource[];
  name: string;
  code: string;
  files: Record<string, string>;
  assets: Record<string, string>;
  width: string;
  height: string;
  frames: string;
  fps: string;
};
type Page<T> = { items: T[]; total: number };
import type { MotionTemplate } from "./WorkspaceLibrary";
import type { WorkflowStep } from "./WorkflowNav";

export type MotionSession = {
  record: SceneRecord | null;
  dirty: boolean;
  pending: string;
  canSave: boolean;
  error: string;
  engine?: MotionSpec["engine"];
  sourceColorSpace?: MotionSourceSpace;
  gltf: { eligible: boolean; block: string | null };
};
export type MotionWorkbenchHandle = {
  openGltfImport: (path?: string) => void;
  refresh: () => void;
  save: () => void;
  open: (id: string, onOpened?: () => void) => void;
  create: (engine: MotionSpec["engine"], template?: string) => void;
};
const pageSize = 20;
// FFmpeg's integer rational boundary; physical GPU/codec limits are checked at render.
const specificationMax = 2147483647;
const rates = [
  "24/1",
  "25/1",
  "30/1",
  "50/1",
  "60/1",
  "24000/1001",
  "30000/1001",
  "60000/1001",
];
const statusLabel: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  interrupted: "已中断",
};
const stageLabel: Record<string, string> = {
  queued: "排队",
  starting: "启动浏览器",
  compiling: "编译代码",
  rendering: "渲染画面",
  encoding: "编码视频",
  exporting: "保存文件",
  completed: "导出完成",
};
const text = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);
const fromSpec = (spec: MotionSpec): Draft => ({
  engine: spec.engine,
  source_color_space: spec.source_color_space ?? "Linear Rec.709 (sRGB)",
  preserved_layers: spec.preserved_layers ?? [],
  name: spec.name,
  code: spec.code,
  files: spec.files ?? {},
  assets: spec.assets ?? {},
  width: String(spec.width),
  height: String(spec.height),
  frames: String(spec.frames),
  fps: `${spec.fps.numerator}/${spec.fps.denominator}`,
});

function validate(draft: Draft | null): {
  spec: MotionSpec | null;
  error: string;
  field: string;
} {
  if (!draft) return { spec: null, error: "", field: "" };
  if (!draft.name.trim() || draft.name.length > 120)
    return { spec: null, error: "请输入 1–120 字的动画名称。", field: "name" };
  for (const key of ["width", "height", "frames"] as const) {
    const value = Number(draft[key]);
    const max = specificationMax;
    const min = 1;
    if (
      !/^\d+$/.test(draft[key]) ||
      !Number.isSafeInteger(value) ||
      value < min ||
      value > max
    )
      return {
        spec: null,
        error:
          "尺寸和帧数须为 1–2147483647 的整数；实际导出受硬件和编码器限制。",
        field: key,
      };
  }
  const [numerator, denominator] = draft.fps.split("/").map(Number);
  if (
    !/^\d+\/\d+$/.test(draft.fps) ||
    numerator < 1 ||
    !Number.isSafeInteger(numerator) ||
    numerator > specificationMax ||
    denominator < 1 ||
    !Number.isSafeInteger(denominator) ||
    denominator > specificationMax
  )
    return {
      spec: null,
      error: "帧率须为正整数分子/分母，例如 24000/1001。",
      field: "fps",
    };
  if (!draft.code.trim() || draft.code.length > 200000)
    return {
      spec: null,
      error: "代码不能为空，最多支持 200000 字符。",
      field: "code",
    };
  const fileError = sourceFilesError(draft.engine, draft.code, draft.files);
  if (fileError) return { spec: null, error: fileError, field: "code" };
  return {
    spec: {
      schema_version: 1,
      engine: draft.engine,
      source_color_space: draft.source_color_space,
      preserved_layers: draft.preserved_layers,
      name: draft.name,
      code: draft.code,
      files: draft.files,
      assets: draft.assets,
      width: Number(draft.width),
      height: Number(draft.height),
      frames: Number(draft.frames),
      fps: { numerator, denominator },
    },
    error: "",
    field: "",
  };
}

/** The workspace owns project/navigation; this adapter retains revision-safe source drafts. */
// Hidden adapters retain drafts without rendering on the WGSL playback clock.
export const MotionWorkbench = memo(function MotionWorkbench({
  active,
  projectDirectory,
  projectId,
  step,
  onStepChange,
  jobActions,
  onSelected,
  onSessionChange,
  onTemplates,
  ref,
}: {
  active: boolean;
  projectId: string;
  projectDirectory?: string;
  step: WorkflowStep;
  jobActions: HTMLElement | null;
  onStepChange: (step: WorkflowStep) => void;
  onSelected: () => void;
  onSessionChange: (state: MotionSession) => void;
  onTemplates: (templates: MotionTemplate[]) => void;
  ref: Ref<MotionWorkbenchHandle>;
}) {
  const [loadError, setLoadError] = useState("");
  const [caps, setCaps] = useState<MotionCapabilities | null>(null);
  const [output, setOutput] = useState<MotionOutput>({
    master_bit_depth: 32,
    video: "none",
    render_scale: 2,
  });
  const [storageSample, setStorageSample] = useState<StorageSample | null>(
    null,
  );
  const [masterDepth, setMasterDepth] = useState<16 | 32>(32);
  const outputEngine = useRef<MotionSpec["engine"]>("three-float-v1");
  const [outputError, setOutputError] = useState("");
  const [timePlanReady, setTimePlanReady] = useState(false);
  const [accelerationOpen, setAccelerationOpen] = useState(false);
  const [outputOptions, setOutputOptions] =
    useState<MotionDeliveryOptions | null>(null);
  const [destinationOptions, setDestinationOptions] =
    useState<Capability["delivery_export"]>();
  const [destination, setDestination] = useState<string | null>(null);
  const [destinationError, setDestinationError] = useState("");
  const [directoryPicking, setDirectoryPicking] = useState(false);
  const [saved, setSaved] = useState<MotionReply | null>(null);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [filePath, setFilePath] = useState("");
  const [layerIndex, setLayerIndex] = useState<number | null>(null);
  const [targetSpace, setTargetSpace] =
    useState<MotionSourceSpace>("Linear Rec.2020");
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const [syncError, setSyncError] = useState("");
  const [syncPaused, setSyncPaused] = useState(false);
  const [externalRevision, setExternalRevision] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState("");
  const [conflict, setConflict] = useState(false);
  const [discard, setDiscard] = useState<{
    action: () => void;
    label: string;
  } | null>(null);
  const [history, setHistory] = useState<Job[]>([]);
  const [jobPage, setJobPage] = useState(0);
  const [jobTotal, setJobTotal] = useState(0);
  const [jobId, setJobId] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [jobListError, setJobListError] = useState("");
  const [jobDetailError, setJobDetailError] = useState("");
  const [refresh, setRefresh] = useState(0);
  // Saving work and refreshing job history do not change installed engines.
  const [serviceEpoch, setServiceEpoch] = useState(0);
  const outputEpoch = useRef(-1);
  // Capture the revision when the user opens the dialog. Polling must not
  // silently substitute a newer asset revision under an open confirmation.
  const [gltfTarget, setGltfTarget] = useState<{ saved: MotionReply; path: string } | null>(null);
  const [reviewTarget, setReviewTarget] = useState<MotionReply | null>(null);
  const [reviewer, setReviewer] = useState("");
  const [reviewNotes, setReviewNotes] = useState("");
  const [reviewError, setReviewError] = useState("");
  const busy = useRef(false);
  const submission = useRef<{ recipe: string; key: string } | null>(null);
  const valid = useMemo(() => validate(draft), [draft]);
  // Job progress and playback updates do not change the source graph. A single
  // glTF asset can be much larger than the code, so serialize only on edits.
  const savedSource = saved?.scene;
  const savedRecipe = useMemo(
    () => savedSource && JSON.stringify(fromSpec(savedSource)),
    [savedSource],
  );
  const draftRecipe = useMemo(() => draft && JSON.stringify(draft), [draft]);
  const dirty = !!draft && !!saved && draftRecipe !== savedRecipe;
  // Use the project folder only for an untouched default, never replace a chosen export path.
  const directory =
    destination ??
    projectDirectory ??
    destinationOptions?.default_directory ??
    "";
  // Remote revisions may remove retained layers; never leave an orphaned editor selection.
  const editingLayer =
    layerIndex !== null && draft?.preserved_layers[layerIndex]
      ? layerIndex
      : null;
  const source =
    editingLayer === null ? draft : draft?.preserved_layers[editingLayer];
  // An external revision may remove the selected chapter. Fall back to its entry.
  const sourceFiles = source?.files ?? {};
  const chapter = Object.hasOwn(sourceFiles, filePath) ? filePath : "";
  const sourceSpaces =
    caps?.engines["three-float-v1"].source_color_spaces ?? [];
  const spaceLabel = (value: MotionSourceSpace) =>
    sourceSpaces.find((item) => item.value === value)?.label ?? value;
  const savedId = saved?.record.id;

  useEffect(() => {
    if (!active || !savedId || pending || composing || syncPaused || gltfTarget)
      return;
    let stopped = false;
    let reading = false;
    let halted = false;
    let failures = 0;
    let generation = 0;
    let rescan = false;
    let conflictRead: { revision_id: string; reviewed_at?: string } | undefined;
    let timer: number | undefined;
    let controller: AbortController | undefined;

    const poll = async () => {
      if (stopped || reading || document.hidden || busy.current) return;
      const baseline = savedRef.current;
      if (!baseline || baseline.record.id !== savedId) return;
      // A conflict is only a polling hint while the draft is dirty. Clearing
      // the draft must fetch the remote source to adopt it as the new baseline.
      const observed = dirty ? conflictRead : undefined;
      reading = true;
      rescan = false;
      const requestGeneration = generation;
      const abort = new AbortController();
      controller = abort;
      let delay = 1000;
      const isCurrent = () =>
        !stopped &&
        !abort.signal.aborted &&
        requestGeneration === generation &&
        !document.hidden &&
        !busy.current &&
        !composingRef.current &&
        savedRef.current?.record.id === savedId &&
        savedRef.current.record.project_id === projectId &&
        savedRef.current.revision_id === baseline.revision_id;
      try {
        const reply = await call<MotionReply | { unchanged: true }>(
          "get_motion_scene",
          {
            scene_id: savedId,
            ...(supportsCompactReads() && {
              if_revision_id: observed?.revision_id ?? baseline.revision_id,
              if_reviewed_at: observed
                ? observed.reviewed_at
                : baseline.color_review?.reviewed_at,
            }),
          },
          AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
        );
        // Recheck the live baseline, not the state captured by an old render.
        // A save, selection, IME session or hidden tab invalidates this read.
        const currentSaved = savedRef.current;
        if (!isCurrent() || !currentSaved) return;
        failures = 0;
        setSyncError("");
        if ("unchanged" in reply) return;
        if (reply.revision_id === currentSaved.revision_id) {
          conflictRead = undefined;
          // Review metadata can change without changing the immutable animation.
          if (
            JSON.stringify(reply.color_review) !==
            JSON.stringify(currentSaved.color_review)
          ) {
            savedRef.current = reply;
            setSaved(reply);
          }
          return;
        }
        const currentDraft = draftRef.current;
        if (
          currentDraft &&
          JSON.stringify(currentDraft) !==
            JSON.stringify(fromSpec(currentSaved.scene))
        ) {
          // Keep the original expected_revision_id: adopting a remote baseline
          // under a local draft would allow a later save to silently overwrite it.
          conflictRead = {
            revision_id: reply.revision_id,
            reviewed_at: reply.color_review?.reviewed_at,
          };
          setExternalRevision(reply.revision_id);
          setConflict(true);
          return;
        }
        savedRef.current = reply;
        draftRef.current = fromSpec(reply.scene);
        setSaved(reply);
        setDraft(draftRef.current);
        setExternalRevision("");
        setConflict(false);
        setStatus("已同步外部更新。");
      } catch (cause) {
        // Suspension is cancellation, while a timeout is a genuine failed read.
        // Sync owns its feedback and never clears explicit save/conflict errors.
        if (!isCurrent()) return;
        failures += 1;
        halted = failures >= 3;
        delay = failures === 1 ? 2000 : 4000;
        setSyncError(
          (halted
            ? "自动同步已暂停，代码和草稿已保留。请使用上方连接按钮重新连接。"
            : "暂时无法同步动画，代码和草稿已保留，将自动重试。") +
            " " +
            text(cause),
        );
        if (halted) setSyncPaused(true);
      } finally {
        reading = false;
        if (!stopped && !halted && !document.hidden)
          timer = window.setTimeout(() => void poll(), rescan ? 0 : delay);
      }
    };
    const visibility = () => {
      generation += 1;
      window.clearTimeout(timer);
      controller?.abort();
      rescan = !document.hidden;
      // If a suspended read is still settling, its finally schedules this scan;
      // otherwise read immediately on return. Never overlap active requests.
      if (rescan) void poll();
    };
    document.addEventListener("visibilitychange", visibility);
    void poll();
    return () => {
      stopped = true;
      controller?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [active, savedId, projectId, pending, composing, syncPaused, refresh, gltfTarget, dirty]);

  const run = useCallback(
    async <T,>(
      label: string,
      action: () => Promise<T>,
    ): Promise<T | undefined> => {
      if (busy.current) return;
      busy.current = true;
      setPending(label);
      setError("");
      setStatus("");
      try {
        return await action();
      } catch (cause) {
        setError(text(cause));
        if (cause instanceof ApiError && cause.code === "revision_conflict")
          setConflict(true);
      } finally {
        busy.current = false;
        setPending("");
      }
    },
    [],
  );

  useEffect(() => {
    let stopped = false;
    // Engine discovery is independent from the shared project library and never replaces drafts.
    void Promise.allSettled([
      call<{ items: MotionTemplate[] }>("list_motion_templates"),
      call<MotionCapabilities>("get_motion_capabilities"),
      call<NonNullable<Capability["delivery_export"]>>(
        "get_delivery_export_options",
      ),
    ]).then(([templates, capabilities, paths]) => {
      if (stopped) return;
      const failures: string[] = [];
      if (templates.status === "fulfilled") onTemplates(templates.value.items);
      else failures.push(text(templates.reason));
      if (
        capabilities.status === "fulfilled" &&
        capabilities.value.contract === "motion-dual-v1"
      )
        setCaps(capabilities.value);
      else
        failures.push(
          capabilities.status === "rejected"
            ? text(capabilities.reason)
            : "请重启本地服务以启用 HDR/SDR 动画工作流。",
        );
      if (paths.status === "fulfilled") setDestinationOptions(paths.value);
      else failures.push(text(paths.reason));
      setLoadError([...new Set(failures)].join(" "));
    });
    return () => {
      stopped = true;
    };
  }, [serviceEpoch, onTemplates]);

  const gltfContext = {
    page: step,
    tab: "workspace",
    family: "motion",
    record: !!saved,
    engine: draft?.engine,
    sourceColorSpace: draft?.source_color_space,
    dirty: false,
    pending: false,
  } as const;
  // The dialog's own in-flight import must not block its submit; track it as
  // state rather than matching the localized pending label.
  const [importingGltf, setImportingGltf] = useState(false);
  const gltfEligible = !gltfBlockReason(gltfContext);
  const gltfBlock = gltfBlockReason({
    ...gltfContext,
    dirty,
    pending: !!pending || composing,
  });
  function openGltfImport(path = "") {
    if (gltfBlock) {
      setError(gltfBlock);
      return;
    }
    if (saved) setGltfTarget({ saved, path });
  }
  async function importGltf(name: string, path: string) {
    if (!gltfTarget) return;
    // A concurrent read/save owns the lock: surface it in the dialog's Notice
    // instead of returning silently, so the user knows the import never ran.
    if (busy.current) throw new Error("作品正在保存或读取，请稍后再试。");
    busy.current = true;
    setImportingGltf(true);
    setPending("正在导入模型");
    try {
      const reply = await call<MotionReply>("import_motion_gltf", {
        scene_id: gltfTarget.saved.record.id,
        expected_revision_id: gltfTarget.saved.revision_id,
        name,
        path,
      });
      select(reply);
      setGltfTarget(null);
      setRefresh((n) => n + 1);
      setStatus(`已导入模型「${name}」，作品已保存为新修订。`);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "revision_conflict") {
        setConflict(true);
        throw new Error("作品已在别处修改。请先读取最新版本，再导入模型。");
      }
      throw cause;
    } finally {
      busy.current = false;
      setImportingGltf(false);
      setPending("");
    }
  }
  useEffect(() => {
    onSessionChange({
      error: error || loadError,
      record: saved?.record ?? null,
      dirty,
      pending,
      canSave: dirty && !!valid.spec && !pending && !composing,
      engine: draft?.engine,
      sourceColorSpace: draft?.source_color_space,
      gltf: { eligible: gltfEligible, block: gltfBlock },
    });
  }, [
    saved,
    dirty,
    pending,
    composing,
    valid.spec,
    draft?.engine,
    draft?.source_color_space,
    gltfBlock,
    gltfEligible,
    error,
    loadError,
    onSessionChange,
  ]);

  useEffect(() => {
    // Only the shared, guarded project transition may clear this editing session.
    savedRef.current = null;
    draftRef.current = null;
    setSaved(null);
    setDraft(null);
    setGltfTarget(null);
    setFilePath("");
    setLayerIndex(null);
    setJobPage(0);
    setJobId("");
    setJob(null);
    setHistory([]);
    setJobTotal(0);
    setArtifacts([]);
    setConflict(false);
    setExternalRevision("");
    setSyncError("");
    setError("");
    setStatus("");
  }, [projectId]);

  useImperativeHandle(ref, () => ({
    openGltfImport,
    refresh: () => {
      setSyncPaused(false);
      setServiceEpoch((old) => old + 1);
      setRefresh((old) => old + 1);
    },
    save: () => void save(),
    open: (id, onOpened = onSelected) => {
      // Returning from WGSL is a view change, never a reload of the retained animation draft.
      if (savedRef.current?.record.id === id) onOpened();
      else guard("打开其他作品", () => void open(id, onOpened));
    },
    create: (engine, template) =>
      guard("新建作品", () => void create(template ?? null, engine)),
  }));

  const engine = draft?.engine;
  const deliveryOpen = active && step === "delivery";
  useEffect(() => {
    if (outputEpoch.current === serviceEpoch && outputEngine.current === engine)
      return;
    outputEpoch.current = -1;
    setOutputOptions(null);
    setOutputError("");
    // Discovery can run native encoder probes. Defer them until the export
    // panel is needed. Submission still checks the actual frozen raster.
    if (!engine || !deliveryOpen) return;
    const controller = new AbortController();
    void call<MotionDeliveryOptions>(
      "get_motion_delivery_options",
      { engine },
      controller.signal,
    )
      .then((reply) => {
        if (controller.signal.aborted) return;
        if (reply.contract !== "motion-dual-v1" || reply.engine !== engine)
          throw new Error("动画输出服务版本不匹配，请重启服务。");
        outputEpoch.current = serviceEpoch;
        setOutputOptions(reply);
        // SDR's null depth is not an explicit float video-only choice. Reset on
        // source-family changes, while reconnects preserve the current mode.
        const changedEngine = outputEngine.current !== engine;
        outputEngine.current = engine;
        if (changedEngine && reply.default.master_bit_depth !== null)
          setMasterDepth(reply.default.master_bit_depth);
        // First same-engine discovery must fill newly supported defaults while
        // preserving every explicit local choice on later refreshes.
        setOutput((old) =>
          !changedEngine &&
          reply.videos.some((v) => v.value === old.video) &&
          (reply.render_workers || [1]).includes(old.render_workers ?? 1) &&
          (reply.temporal_samples ?? [1]).includes(old.temporal_samples ?? 1) &&
          (old.master_bit_depth === null
            ? (reply.video_only === true || engine === "remotion-sdr-v1") &&
              old.video !== "none"
            : reply.master_bit_depths.includes(old.master_bit_depth))
            ? {
                ...old,
                render_workers:
                  old.render_workers ?? reply.default.render_workers,
                video_processing:
                  old.video_processing ?? reply.default.video_processing,
                video_encoder: old.video_encoder ?? reply.default.video_encoder,
                video_quality: old.video_quality ?? reply.default.video_quality,
              }
            : reply.default,
        );
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setOutputError(text(cause));
      });
    return () => controller.abort();
  }, [engine, serviceEpoch, deliveryOpen]);

  useEffect(() => {
    setJobListError("");
    if (!active || !projectId) return;
    // Shared commit signals include MCP/CLI submissions. Read only this page;
    // external changes never replace the user's selected job or source draft.
    return observeJobs(
      { projectId, kind: "motion" },
      async (signal) => {
        const reply = await call<Page<Job>>(
          "list_jobs",
          {
            project_id: projectId,
            kind: "motion",
            limit: pageSize,
            offset: jobPage * pageSize,
          },
          signal,
        );
        if (signal.aborted) return;
        setHistory(reply.items);
        setJobTotal(reply.total);
        setJobListError("");
      },
      (cause) => setJobListError(text(cause)),
    );
  }, [active, projectId, jobPage, refresh]);

  useEffect(() => {
    setJobDetailError("");
    if (!active || !projectId || !jobId) return;
    // Watch the selected ID even off-page or terminal: external retries and
    // newly published artifacts still trigger a read without idle polling.
    return observeJobs(
      { projectId, jobId },
      async (signal) => {
        const reply = await call<{ job: Job; artifacts: Artifact[] }>(
          "get_job",
          { job_id: jobId },
          signal,
        );
        if (signal.aborted) return;
        setJob(reply.job);
        setArtifacts(reply.artifacts);
        setJobDetailError("");
        setHistory((old) =>
          old.map((item) => (item.id === jobId ? reply.job : item)),
        );
      },
      (cause) => setJobDetailError(text(cause)),
    );
  }, [active, projectId, jobId, refresh]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function guard(label: string, action: () => void) {
    if (dirty) setDiscard({ label, action });
    else action();
  }
  function select(reply: MotionReply) {
    // Reloading the same work preserves its open chapter, including after a conflict.
    if (
      reply.record.id !== savedRef.current?.record.id ||
      editingLayer !== null
    )
      setFilePath("");
    setLayerIndex(null);
    savedRef.current = reply;
    draftRef.current = fromSpec(reply.scene);
    setSaved(reply);
    setDraft(draftRef.current);
    setConflict(false);
    setExternalRevision("");
    setSyncError("");
    setSyncPaused(false);
    setError("");
  }
  async function open(sceneId: string, onOpened = onSelected) {
    const reply = await run("读取动画", () =>
      call<MotionReply>("get_motion_scene", { scene_id: sceneId }),
    );
    if (reply) {
      select(reply);
      onOpened();
    }
  }
  async function create(
    templateId: string | null,
    blankEngine: MotionSpec["engine"],
  ) {
    const reply = await run("创建动画", () =>
      call<MotionReply>("create_motion_scene", {
        project_id: projectId,
        template_id: templateId,
        ...(templateId === null ? { engine: blankEngine } : {}),
      }),
    );
    if (reply) {
      select(reply);
      onSelected();
      setRefresh((old) => old + 1);
      setStatus("动画已创建，可以开始编辑。");
    }
  }
  function change<K extends keyof Draft>(key: K, value: Draft[K]) {
    // Protect edits immediately, even if a background read settles before React
    // commits the input event. The same reference also guards late save replies.
    if (!draftRef.current) return;
    draftRef.current = { ...draftRef.current, [key]: value };
    setDraft(draftRef.current);
  }
  function changeSource(
    key: "code" | "files",
    value: string | Record<string, string>,
  ) {
    if (!draft) return;
    // Layer edits join the same revision/draft guard as the native foreground.
    if (editingLayer === null) {
      if (key === "code") change("code", value as string);
      else change("files", value as Record<string, string>);
    } else {
      change(
        "preserved_layers",
        draft.preserved_layers.map((layer, index) =>
          index === editingLayer ? { ...layer, [key]: value } : layer,
        ),
      );
    }
  }
  async function upgrade() {
    if (!saved || dirty || pending || composing) return;
    const captured = draftRef.current;
    const reply = await run("升级色彩管线", () =>
      call<MotionReply>("upgrade_motion_scene", {
        scene_id: saved.record.id,
        expected_revision_id: saved.revision_id,
        source_color_space: targetSpace,
      }),
    );
    if (reply) {
      // A late upgrade acknowledgement cannot discard name/time edits made while
      // the request was in flight. The existing conflict/reload flow owns recovery.
      if (draftRef.current !== captured) {
        setConflict(true);
        setExternalRevision(reply.revision_id);
        setStatus(
          "管线已升级；请求期间的本地修改已保留，请复制草稿或载入最新版本。",
        );
        return;
      }
      select(reply);
      setRefresh((old) => old + 1);
      setStatus(
        "色彩管线已升级，原有颜色与源码已保留。新内容使用目标线性空间。",
      );
    }
  }
  function compose(value: boolean) {
    composingRef.current = value;
    setComposing(value);
  }
  async function save() {
    if (!saved || !valid.spec || !draft) return;
    const captured = draft;
    const reply = await run("保存动画", () =>
      call<MotionReply>("update_motion_scene", {
        scene_id: saved.record.id,
        spec: valid.spec,
        expected_revision_id: saved.revision_id,
      }),
    );
    if (reply) {
      savedRef.current = reply;
      setSaved(reply);
      // Editing may continue while saving. A late acknowledgement never replaces newer text.
      if (draftRef.current === captured) {
        draftRef.current = fromSpec(reply.scene);
        setDraft(draftRef.current);
      }
      setConflict(false);
      setExternalRevision("");
      setRefresh((old) => old + 1);
      setStatus("动画已保存。");
    }
  }
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("已复制。");
    } catch {
      setError("复制未完成，请在代码编辑器中手动选择并复制。");
    }
  }
  async function render() {
    if (
      !saved ||
      !timePlanReady ||
      dirty ||
      !valid.spec ||
      outputOptions?.engine !== valid.spec.engine ||
      !outputOptions?.videos.find((item) => item.value === output.video)
        ?.available
    )
      return;
    const args = {
      scene_id: saved.record.id,
      expected_revision_id: saved.revision_id,
      export_directory: directory,
      output,
      storage_estimate_id:
        storageSample?.key ===
        motionSampleKey(valid.spec, output, directory, projectId)
          ? storageSample.id
          : undefined,
    };
    // A new attestation changes the frozen report, even if source/output stay
    // identical. A retry of the same evidence still reuses its original request key.
    const recipe = JSON.stringify({ args, colorReview: saved.color_review });
    if (submission.current?.recipe !== recipe)
      submission.current = { recipe, key: crypto.randomUUID() };
    const reply = await run("提交本地渲染", () =>
      call<{
        job: Job;
        video_execution?: {
          processing: "reference" | "gpu";
          hardware: boolean;
          fallback_reason?: string | null;
        } | null;
      }>("submit_motion_render", {
        ...args,
        idempotency_key: submission.current!.key,
      }),
    );
    if (reply) {
      // Acknowledgement ends this request; the next delivery freezes current audio.
      // Keep the key on uncertain failures so a deliberate retry cannot duplicate jobs.
      submission.current = null;
      setJobId(reply.job.id);
      setJob(reply.job);
      setArtifacts([]);
      setDestinationError("");
      setJobPage(0);
      setRefresh((old) => old + 1);
      let execution =
        reply.video_execution?.processing === "gpu" ? "GPU 视频处理" : "";
      if (reply.video_execution?.hardware)
        execution += (execution ? " · " : "") + "硬件编码";
      else if (reply.video_execution?.fallback_reason)
        execution += (execution ? " · " : "") + "软件编码（硬件未通过实测）";
      setStatus(
        `任务已提交${execution ? `（${execution}）` : ""}，可继续编辑；渲染使用已保存版本。`,
      );
      onStepChange("jobs");
    } else {
      setDestinationError("请核对导出目录和上方错误后重试。");
      document.getElementById("motion-directory")?.focus();
    }
  }
  async function jobAction(operation: "cancel_job" | "resume_job") {
    const reply = await run(
      operation === "cancel_job" ? "取消动画渲染" : "重试动画渲染",
      () => call<{ job: Job }>(operation, { job_id: jobId }),
    );
    if (reply) {
      setJob(reply.job);
      setRefresh((old) => old + 1);
    }
  }
  const video = artifacts.find((item) => item.kind === "video");
  const archive = artifacts.find((item) => item.kind === "master-archive");
  const thumbnail = artifacts.find((item) => item.kind === "preview-image");
  const report = artifacts.find((item) => item.kind === "report");
  const colorEncoding = artifacts.find(
    (item) => item.kind === "color-encoding",
  );
  const verification = report?.metadata.verification as
    MotionVerification | undefined;
  async function recordReview() {
    if (!reviewTarget || pending || composing) return;
    if (!reviewer.trim() || !reviewNotes.trim()) {
      setReviewError("请填写审核人和对线性颜色、显示变换及 Alpha 的审核依据。");
      document
        .getElementById(
          !reviewer.trim() ? "motion-reviewer" : "motion-review-notes",
        )
        ?.focus();
      return;
    }
    // Freeze the reviewed revision when opening the dialog; a concurrent save
    // must fail with a conflict, never apply this attestation to different code.
    const target = reviewTarget;
    const reply = await run("记录源码审核", () =>
      call<MotionReply>("record_motion_color_review", {
        scene_id: target.record.id,
        expected_revision_id: target.revision_id,
        reviewer,
        notes: reviewNotes,
      }),
    );
    if (!reply) {
      setReviewError("审核记录未保存，请查看错误并核对最新源码后重试。");
      return;
    }
    if (savedRef.current?.revision_id === reply.revision_id) {
      savedRef.current = reply;
      setSaved(reply);
    }
    setReviewTarget(null);
    setStatus("当前修订的源码审核记录已保存。");
  }
  // ProRes 422 HQ encoder choice. Discovery has already run the device check;
  // submission re-verifies the frozen size/rate and never falls back.
  const proresEncoders = outputOptions?.videos.find(
    (item) => item.value === output.video,
  )?.encoders;
  const proresEncoder =
    output.video_encoder === "hardware" ? "hardware" : "software";
  const proresEngine = proresEncoders?.find(
    (item) => item.value === "hardware",
  );
  function selectJob(id: string) {
    if (id === jobId) return;
    setJobId(id);
    setJob(null);
    setArtifacts([]);
  }
  // Python uses the daemon's numerical runtime even without a rendering browser.
  const renderAvailable =
    draft &&
    (caps?.engines[draft.engine]?.render_available ?? caps?.render_available);
  const proresEncoderUnavailable =
    !!proresEncoders &&
    !proresEncoders.find((item) => item.value === proresEncoder)?.available;
  return (
    <>
      <div
        hidden={!active}
        className="motion-workbench"
        onCompositionStartCapture={() => compose(true)}
        onCompositionEndCapture={() => compose(false)}
      >
        {gltfTarget && <GltfImportDialog initialPath={gltfTarget.path} assets={gltfTarget.saved.scene.assets ?? {}}
          block={importingGltf ? null : gltfBlock} onClose={() => setGltfTarget(null)} onImport={importGltf} />}
        {active && (
          <Toast text={pending ? pending + "…" : status} pending={!!pending} />
        )}
        {(loadError || syncPaused || (deliveryOpen && outputError)) && (
          <Button
            onClick={() =>
              void run("重新连接", async () => {
                await connect();
                setSyncPaused(false);
                setServiceEpoch((old) => old + 1);
                setRefresh((old) => old + 1);
              })
            }
          >
            重新连接动画服务
          </Button>
        )}
        {!draft && step !== "jobs" && (
          <div className="workflow-empty">
            <Film size={28} aria-hidden="true" />
            <h3>打开或新建一个作品</h3>
            <p>在“作品”页打开已有作品，或选择引擎新建作品。</p>
          </div>
        )}
        {draft && (
          <>
            <div className="motion-studio" hidden={step !== "preview"}>
              <section
                className="motion-source-panel"
                aria-label="动画代码编辑器"
              >
                <div className="section-heading">
                  <h2>动画代码</h2>
                  <span className="tiny-label">
                    {chapter ||
                      (draft.engine === "remotion-sdr-v1"
                        ? "Animation.tsx · SDR"
                        : draft.engine === "python-float-v1"
                          ? "Animation.py · numpy 浮点"
                          : "Animation.ts · HDR 浮点")}
                  </span>
                </div>
                <CodeEditor
                  key={`${saved!.record.id}:${editingLayer ?? "native"}:${chapter}`}
                  value={
                    chapter
                      ? sourceFiles[chapter]
                      : (source?.code ?? draft.code)
                  }
                  onChange={(value) =>
                    chapter
                      ? changeSource("files", {
                          ...sourceFiles,
                          [chapter]: value,
                        })
                      : changeSource("code", value)
                  }
                  onComposing={compose}
                  language={
                    draft.engine === "python-float-v1" ? "python" : "typescript"
                  }
                />
                <p id="motion-code-help" className="technical-note">
                  {draft.engine === "remotion-sdr-v1"
                    ? "React 组件 · useCurrentFrame() 驱动时间 · Tab 离开编辑器"
                    : draft.engine === "python-float-v1"
                      ? `定义 render(t, frame, width, height) → float32 H×W×4（直通 Alpha）· ${spaceLabel(source?.source_color_space ?? draft.source_color_space)} · 线性 RGB · 本地 Python 子进程渲染`
                      : `工厂返回 scene、camera、update · ${spaceLabel(source?.source_color_space ?? draft.source_color_space)} · 线性 RGB`}
                </p>
                <div className="motion-save-actions">
                  <Button
                    onClick={() =>
                      void copy(
                        Object.keys(draft.files).length ||
                          draft.preserved_layers.length
                          ? JSON.stringify(valid.spec ?? draft, null, 2)
                          : draft.code,
                      )
                    }
                  >
                    <Copy size={15} />
                    {Object.keys(draft.files).length ||
                    draft.preserved_layers.length
                      ? "复制全部源码"
                      : "复制代码"}
                  </Button>
                  {conflict && (
                    <Button
                      onClick={() =>
                        guard("载入最新版本", () => void open(saved!.record.id))
                      }
                    >
                      载入最新版本
                    </Button>
                  )}
                </div>
                <Notice
                  text={
                    externalRevision
                      ? "检测到外部更新，已保留未保存修改。可复制代码，或载入最新版本。"
                      : ""
                  }
                />
                <Notice text={syncError} error />
                <Notice text={valid.error} error />
              </section>
              <div className="motion-preview-column">
                {draft.engine === "python-float-v1" ? (
                  // No browser runtime: frames come from the local daemon.
                  <PythonWorkbenchPreview
                    spec={valid.spec}
                    active={active && step === "preview" && !composing}
                  />
                ) : (
                  <MotionPreview
                    command={active && step === "preview"}
                    projectId={projectId}
                    spec={valid.spec}
                    sceneId={saved!.record.id}
                    active={active && step === "preview"}
                    composing={composing}
                  />
                )}
                <Disclosure title="源码设置" preference="motion.source">
                  <div className="motion-settings">
                    <Field
                      label="动画名称"
                      id="motion-name"
                      invalid={valid.field === "name"}
                    >
                      <input
                        id="motion-name"
                        value={draft.name}
                        maxLength={120}
                        aria-invalid={valid.field === "name"}
                        onChange={(event) => change("name", event.target.value)}
                      />
                    </Field>
                    {draft.engine === "three-float-v1" && (
                      <div className="frame-settings">
                        <p className="technical-note">
                          当前创作空间：{spaceLabel(draft.source_color_space)}·
                          线性
                        </p>
                        <Field label="管线目标空间" id="motion-target-space">
                          <select
                            id="motion-target-space"
                            value={targetSpace}
                            disabled={!sourceSpaces.length || !!pending}
                            onChange={(event) =>
                              setTargetSpace(
                                event.target.value as MotionSourceSpace,
                              )
                            }
                          >
                            {sourceSpaces.map((space) => (
                              <option key={space.value} value={space.value}>
                                {space.label}
                              </option>
                            ))}
                          </select>
                        </Field>
                        <Button
                          disabled={
                            dirty ||
                            !!pending ||
                            composing ||
                            !sourceSpaces.length ||
                            targetSpace === draft.source_color_space
                          }
                          onClick={() => void upgrade()}
                        >
                          升级色彩管线
                        </Button>
                        {/* Pipeline consequences remain available before committing an upgrade. */}
                        <details className="technical-note">
                          <summary>管线升级说明</summary>
                          <p>
                            先保存再升级。旧源码保留为背景图层并在线性空间转换；图层之间不共享深度。扩大色域不会自动增加饱和度。
                          </p>
                        </details>
                        {!!draft.preserved_layers.length && (
                          <Field label="编辑图层" id="motion-source-layer">
                            <select
                              id="motion-source-layer"
                              value={editingLayer ?? "native"}
                              onChange={(event) => {
                                setFilePath("");
                                setLayerIndex(
                                  event.target.value === "native"
                                    ? null
                                    : Number(event.target.value),
                                );
                              }}
                            >
                              <option value="native">
                                新内容 · {spaceLabel(draft.source_color_space)}
                              </option>
                              {draft.preserved_layers.map((layer, index) => (
                                <option key={index} value={index}>
                                  保留图层 {index + 1} ·{" "}
                                  {spaceLabel(
                                    layer.source_color_space ??
                                      "Linear Rec.709 (sRGB)",
                                  )}
                                </option>
                              ))}
                            </select>
                          </Field>
                        )}
                      </div>
                    )}
                    {draft.engine !== "python-float-v1" && <Button disabled={!!pending || composing} onClick={() => openGltfImport()}><Box size={14} />导入 glTF 模型…</Button>}
                    <MotionSourceFiles
                      key={`${saved!.record.id}:${editingLayer ?? "native"}`}
                      engine={draft.engine}
                      files={sourceFiles}
                      code={source?.code ?? draft.code}
                      selected={chapter}
                      onSelect={setFilePath}
                      onFiles={(files) => changeSource("files", files)}
                      disabled={!!pending || composing}
                    />
                    <details className="technical-note">
                      <summary>代码约定与可用依赖</summary>
                      <p>
                        可导入 {caps?.engines[draft.engine].imports.join("、")}
                        。依赖均在本地安装，不支持网络资源或任意文件导入。避免使用
                        Date.now()、随机数或 useFrame()
                        累加动画；每一帧应由帧号决定。
                      </p>
                    </details>
                    {draft.engine === "three-float-v1" && (
                      <div className="technical-note">
                        <p>
                          {!dirty && saved?.color_review?.status === "reviewed"
                            ? `源码颜色契约已审核 · ${saved.color_review.reviewer}`
                            : "源码颜色契约未审核"}
                          。审核是对当前修订的人工记录，独立于浮点链路验证。
                        </p>
                        <Button
                          disabled={dirty || !!pending || composing}
                          onClick={() => {
                            setReviewTarget(saved);
                            setReviewError("");
                            setReviewNotes("");
                          }}
                        >
                          记录源码审核
                        </Button>
                      </div>
                    )}
                  </div>
                </Disclosure>
                <Disclosure title="画面与时间" preference="motion.canvas">
                  <div className="motion-settings">
                    <div className="motion-spec-fields">
                      {(
                        [
                          ["width", "宽度"],
                          ["height", "高度"],
                          ["frames", "总帧数"],
                        ] as const
                      ).map(([key, label]) => (
                        <Field
                          key={key}
                          label={label}
                          id={"motion-" + key}
                          invalid={valid.field === key}
                        >
                          <input
                            id={"motion-" + key}
                            type="number"
                            min={1}
                            max={specificationMax}
                            step={1}
                            value={draft[key]}
                            aria-invalid={valid.field === key}
                            onChange={(event) =>
                              change(key, event.target.value)
                            }
                          />
                        </Field>
                      ))}
                      <Field
                        label="常用帧率"
                        id="motion-fps"
                        hint="项目创作时基；临时降帧请在配置交付中修改输出帧率。"
                      >
                        <select
                          id="motion-fps"
                          value={draft.fps}
                          onChange={(event) =>
                            change("fps", event.target.value)
                          }
                        >
                          {!rates.includes(draft.fps) && (
                            <option value={draft.fps}>{draft.fps} fps</option>
                          )}
                          {rates.map((rate) => (
                            <option key={rate} value={rate}>
                              {rate} fps
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Field
                        label="自定义帧率（分子/分母）"
                        id="motion-custom-fps"
                        invalid={valid.field === "fps"}
                        hint="例如 24000/1001、120/1 或 1/2。"
                      >
                        <input
                          id="motion-custom-fps"
                          value={draft.fps}
                          spellCheck={false}
                          aria-invalid={valid.field === "fps"}
                          aria-describedby="motion-custom-fps-help"
                          onChange={(event) =>
                            change("fps", event.target.value)
                          }
                        />
                      </Field>
                    </div>
                  </div>
                </Disclosure>
              </div>
            </div>
            <section
              className="motion-export"
              aria-label="动画视频导出"
              hidden={step !== "delivery"}
            >
              <div>
                <h2>动画导出</h2>
                <p className="panel-description">
                  {draft.engine === "remotion-sdr-v1"
                    ? "8-bit sRGB 源 · SDR 视频"
                    : "ACEScg EXR 母版 · SDR / HDR 视频 · ACEScct 中间片"}
                </p>
              </div>
              <Notice text={outputError} error />
              {/* Desktop pairs output choices with destination/budget; both columns keep
                  the same draft owners and source order when stacked on narrow screens. */}
              <div className="motion-export-layout">
                <section
                  className="motion-export-settings"
                  aria-label="导出设置"
                >
                  <div className="section-heading">
                    <h3>格式与采样</h3>
                  </div>
                  {/* Shared server discovery owns output choices, independently of preview. */}
                  <div className="frame-settings">
                    <Field
                      label="正式导出采样"
                      id="motion-render-scale"
                      hint="采样越高，边缘越细腻、渲染越慢。"
                    >
                      <select
                        id="motion-render-scale"
                        value={output.render_scale ?? 2}
                        disabled={!!pending || !outputOptions}
                        onChange={(event) => {
                          const renderScale = Number(
                            event.currentTarget.value,
                          ) as 1 | 2 | 4;
                          setOutput((old) => ({
                            ...old,
                            render_scale: renderScale,
                          }));
                        }}
                      >
                        {(outputOptions?.render_scales || [1, 2, 4]).map(
                          (scale) => (
                            <option key={scale} value={scale}>
                              {scale}×{scale}
                              {scale === 2
                                ? " · 推荐"
                                : scale === 1
                                  ? " · 单次采样"
                                  : " · 精细"}
                            </option>
                          ),
                        )}
                      </select>
                    </Field>
                    {draft.engine === "three-float-v1" &&
                      outputOptions?.render_workers && (
                        <Field
                          label="渲染并发"
                          id="motion-render-workers"
                          hint="同时处理不同帧；并发越高，内存占用越多。共享 GPU 不保证按路数提速。"
                        >
                          <select
                            id="motion-render-workers"
                            value={output.render_workers ?? 1}
                            disabled={!!pending}
                            onChange={(event) => {
                              const workers = Number(
                                event.currentTarget.value,
                              ) as 1 | 2 | 4;
                              setOutput((old) => ({
                                ...old,
                                render_workers: workers,
                              }));
                            }}
                          >
                            {outputOptions.render_workers.map((workers) => (
                              <option key={workers} value={workers}>
                                {workers} 路 · {workers === 1 ? "串行" : "并行"}
                              </option>
                            ))}
                          </select>
                        </Field>
                      )}
                    {draft.engine !== "remotion-sdr-v1" && (
                      <Field
                        label="导出模式"
                        id="motion-delivery-mode"
                        hint={
                          output.master_bit_depth === null
                            ? "逐帧渲染并直接编码，不生成 EXR 母版，也不为视频再次渲染。中断后重新执行需从头渲染。"
                            : "保留 ACEScg EXR 母版；可同时输出视频。"
                        }
                      >
                        <select
                          id="motion-delivery-mode"
                          value={
                            output.master_bit_depth === null
                              ? "video-only"
                              : "master"
                          }
                          disabled={!!pending || !outputOptions}
                          onChange={(event) => {
                            const onlyVideo =
                              event.currentTarget.value === "video-only";
                            // Preserve the selected video and last EXR precision when toggling modes.
                            const video =
                              output.video !== "none"
                                ? output.video
                                : outputOptions?.videos.find(
                                    (item) =>
                                      item.value !== "none" && item.available,
                                  )?.value;
                            setOutput((old) => ({
                              ...old,
                              master_bit_depth: onlyVideo ? null : masterDepth,
                              video: onlyVideo ? video || "srgb" : old.video,
                            }));
                          }}
                        >
                          <option value="master">保留 EXR 母版</option>
                          <option
                            value="video-only"
                            disabled={
                              !outputOptions?.video_only ||
                              !outputOptions.videos.some(
                                (item) =>
                                  item.value !== "none" && item.available,
                              )
                            }
                          >
                            仅视频
                          </option>
                        </select>
                      </Field>
                    )}
                    {draft.engine !== "remotion-sdr-v1" &&
                      output.master_bit_depth !== null && (
                        <Field label="EXR 母版精度" id="motion-master-depth">
                          <select
                            id="motion-master-depth"
                            value={output.master_bit_depth ?? 32}
                            disabled={!!pending || !outputOptions}
                            onChange={(event) => {
                              // Capture before a discovery response rerenders the controlled select.
                              const depth = Number(
                                event.currentTarget.value,
                              ) as 16 | 32;
                              setMasterDepth(depth);
                              setOutput((old) => ({
                                ...old,
                                master_bit_depth: depth,
                              }));
                            }}
                          >
                            {(outputOptions?.master_bit_depths || [16, 32]).map(
                              (depth) => (
                                <option key={depth} value={depth}>
                                  {depth}-bit {depth === 32 ? "Float" : "Half"}{" "}
                                  · ACEScg
                                </option>
                              ),
                            )}
                          </select>
                        </Field>
                      )}
                    <Field
                      label="视频输出"
                      id="motion-hdr-video"
                      hint={
                        output.video === "prores-4444-acescct"
                          ? "场景基准调色中间片，无显示变换、不带 Alpha；Resolve 输入指定 ACEScct，Data Levels 选 Video。需要较小体积时使用仅视频模式。"
                          : "视频要求偶数尺寸；可选格式由当前源类型决定。"
                      }
                    >
                      <select
                        id="motion-hdr-video"
                        value={output.video}
                        disabled={!!pending || !outputOptions}
                        onChange={(event) => {
                          const video = event.currentTarget
                            .value as MotionOutput["video"];
                          setOutput((old) => ({
                            ...old,
                            video,
                            ...(!outputOptions?.video_encoders
                              ? {}
                              : video.startsWith("prores-hq-")
                                ? {
                                    // Explicit choice: keep hardware only while
                                    // moving between HQ transfers; otherwise
                                    // start from the historical prores_ks.
                                    video_encoder:
                                      old.video.startsWith("prores-hq-") &&
                                      old.video_encoder === "hardware"
                                        ? ("hardware" as const)
                                        : ("software" as const),
                                  }
                                : video.startsWith("prores-") ||
                                    old.video.startsWith("prores-")
                                  ? { video_encoder: "auto" as const }
                                  : {}),
                          }));
                        }}
                      >
                        {(outputOptions?.videos || [])
                          .filter(
                            (item) =>
                              output.master_bit_depth !== null ||
                              item.value !== "none",
                          )
                          .map((item) => (
                            <option
                              key={item.value}
                              value={item.value}
                              disabled={!item.available}
                            >
                              {item.label}
                              {!item.available
                                ? " · " + (item.reason || "本机缺少编码器")
                                : ""}
                            </option>
                          ))}
                      </select>
                    </Field>
                    {proresEncoders && (
                      <Field
                        label="ProRes 编码器"
                        id="motion-prores-encoder"
                        invalid={proresEncoderUnavailable}
                        hint={
                          proresEngine?.available
                            ? "已检测到本机 Apple ProRes 硬件引擎：10-bit 码值、色彩标签与 HLG 超白均已解码验证。提交时再按当前尺寸与帧率验证；硬件编码 CPU 占用低，文件通常比软件编码大。"
                            : `未检测到可用的 ProRes 硬件引擎：${proresEngine?.reason || "检测未完成"}。可使用 prores_ks 软件编码。`
                        }
                      >
                        <select
                          id="motion-prores-encoder"
                          aria-describedby="motion-prores-encoder-help"
                          value={proresEncoder}
                          disabled={!!pending}
                          onChange={(event) => {
                            const value = event.currentTarget.value as
                              "software" | "hardware";
                            setOutput((old) => ({
                              ...old,
                              video_encoder: value,
                            }));
                          }}
                        >
                          {proresEncoders.map((item) => (
                            <option
                              key={item.value}
                              value={item.value}
                              disabled={!item.available}
                            >
                              {item.label}
                              {!item.available ? " · 不可用" : ""}
                            </option>
                          ))}
                        </select>
                      </Field>
                    )}
                    {output.video !== "none" &&
                      outputOptions?.video_encoders && (
                        <details
                          className="technical-note"
                          open={accelerationOpen}
                          onToggle={(event) =>
                            setAccelerationOpen(event.currentTarget.open)
                          }
                        >
                          <summary>视频加速与编码</summary>
                          <div className="frame-settings">
                            {draft.engine === "three-float-v1" &&
                              output.master_bit_depth === null && (
                                <Field
                                  label="视频处理"
                                  id="motion-video-processing"
                                  hint="GPU 加速使用相同 ACES 配置；需要沿用原 CPU 处理路径时选择参考模式。"
                                >
                                  <select
                                    id="motion-video-processing"
                                    value={output.video_processing ?? "auto"}
                                    disabled={!!pending}
                                    onChange={(event) => {
                                      const value = event.currentTarget
                                        .value as "auto" | "reference";
                                      setOutput((old) => ({
                                        ...old,
                                        video_processing: value,
                                      }));
                                    }}
                                  >
                                    <option value="auto">
                                      GPU 加速（自动）
                                    </option>
                                    <option value="reference">CPU 参考</option>
                                  </select>
                                </Field>
                              )}
                            {["srgb", "pq", "hlg"].includes(output.video) && (
                              <>
                                <Field
                                  label="视频编码"
                                  id="motion-video-encoder"
                                  hint="自动模式在提交时验证硬件编码；不满足当前规格时使用软件编码。"
                                >
                                  <select
                                    id="motion-video-encoder"
                                    value={output.video_encoder ?? "auto"}
                                    disabled={!!pending}
                                    onChange={(event) => {
                                      const value = event.currentTarget
                                        .value as
                                        "auto" | "software" | "hardware";
                                      setOutput((old) => ({
                                        ...old,
                                        video_encoder: value,
                                      }));
                                    }}
                                  >
                                    <option value="auto">
                                      自动（优先硬件）
                                    </option>
                                    <option value="software">软件编码</option>
                                    <option value="hardware">
                                      硬件编码（必须可用）
                                    </option>
                                  </select>
                                </Field>
                                <Field
                                  label="编码优先"
                                  id="motion-video-quality"
                                  hint="更快的压缩设置可能改变细节和文件大小，色彩空间与位深保持不变。"
                                >
                                  <select
                                    id="motion-video-quality"
                                    value={output.video_quality ?? "quality"}
                                    disabled={!!pending}
                                    onChange={(event) => {
                                      const value = event.currentTarget
                                        .value as
                                        "quality" | "balanced" | "speed";
                                      setOutput((old) => ({
                                        ...old,
                                        video_quality: value,
                                      }));
                                    }}
                                  >
                                    <option value="quality">画质优先</option>
                                    <option value="balanced">均衡</option>
                                    <option value="speed">速度优先</option>
                                  </select>
                                </Field>
                              </>
                            )}
                          </div>
                          {output.master_bit_depth !== null && (
                            <p className="muted">
                              EXR 母版保留原精度处理；编码选项用于附带的视频。
                            </p>
                          )}
                          {output.video.startsWith("prores-") && (
                            <p className="muted">
                              {output.video.startsWith("prores-hq-")
                                ? "ProRes 422 HQ 的软件或硬件编码在上方“ProRes 编码器”中选择；两者使用相同的格式与精度验证。"
                                : "ProRes 使用所选格式的专用编码与精度验证。"}
                            </p>
                          )}
                        </details>
                      )}
                  </div>
                </section>
                <div className="motion-export-destination">
                  <DeliveryDestination
                    onPickingChange={setDirectoryPicking}
                    variant="animation"
                    videoOnly={
                      draft.engine !== "remotion-sdr-v1" &&
                      output.master_bit_depth === null
                    }
                    options={destinationOptions}
                    defaultDirectory={projectDirectory}
                    value={directory}
                    error={destinationError}
                    disabled={!!pending}
                    onChange={(value) => {
                      setDestination(value);
                      setDestinationError("");
                    }}
                  />
                  <MotionStorageEstimate
                    samplingActive={active}
                    spec={valid.spec}
                    output={output}
                    directory={directory}
                    projectId={projectId}
                    active={
                      active &&
                      step === "delivery" &&
                      !composing &&
                      !directoryPicking &&
                      outputOptions?.engine === draft.engine
                    }
                    onSample={setStorageSample}
                  />
                </div>
              </div>
              <MotionOutputReview
                key={saved?.record.id}
                spec={valid.spec}
                output={output}
                temporalSamples={outputOptions?.temporal_samples ?? [1]}
                active={active && step === "delivery" && !composing}
                onChange={setOutput}
                onReady={setTimePlanReady}
              />
              <div className="motion-export-actions">
                <Button
                  className="primary"
                  disabled={
                    dirty ||
                    !timePlanReady ||
                    directoryPicking ||
                    !valid.spec ||
                    !!pending ||
                    !renderAvailable ||
                    !directory.trim() ||
                    outputOptions?.engine !== draft.engine ||
                    !outputOptions?.videos.find(
                      (item) => item.value === output.video,
                    )?.available ||
                    proresEncoderUnavailable ||
                    (output.video !== "none" &&
                      !!valid.spec &&
                      (valid.spec.width % 2 !== 0 ||
                        valid.spec.height % 2 !== 0))
                  }
                  onClick={() => void render()}
                >
                  <Download size={15} />
                  导出动画
                </Button>
                <span>
                  {dirty
                    ? "请先保存当前动画。"
                    : !renderAvailable
                      ? draft.engine === "python-float-v1"
                        ? "本地 Python 渲染环境不可用。"
                        : "本地导出需要 Chrome、FFmpeg 和动画依赖。"
                      : proresEncoderUnavailable
                        ? "所选 ProRes 编码器在本机不可用，请改选另一种编码。"
                        : output.video !== "none" &&
                            valid.spec &&
                            (valid.spec.width % 2 !== 0 ||
                              valid.spec.height % 2 !== 0)
                          ? "视频要求偶数尺寸；浮点场景可选择仅导出 EXR。"
                          : "后台渲染使用已保存版本，可继续编辑。"}
                </span>
              </div>
            </section>
          </>
        )}
        <section
          className="motion-results jobs-layout"
          aria-label="动画渲染成果"
          hidden={step !== "jobs"}
        >
          <div className="job-panel">
            <div className="section-heading">
              <h2>渲染任务与成果</h2>
              <small>{jobTotal} 个任务</small>
            </div>
            <Notice
              text={
                jobListError || jobDetailError
                  ? `任务同步暂时失败，正在重试：${jobListError || jobDetailError}`
                  : ""
              }
              error
            />
            {history.length > 0 && (
              <Field label="动画渲染任务" id="motion-job">
                <select
                  id="motion-job"
                  value={jobId}
                  onChange={(event) => selectJob(event.target.value)}
                >
                  <option value="" disabled>
                    选择任务
                  </option>
                  {job && !history.some((item) => item.id === job.id) && (
                    <option value={job.id}>
                      {job.id.slice(0, 8)} · {statusLabel[job.status]}
                    </option>
                  )}
                  {history.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.id.slice(0, 8)} · {statusLabel[item.status]} ·{" "}
                      {item.settings.width} × {item.settings.height}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {history.length > 0 && (
              <div className="motion-job-list" aria-label="本页动画任务">
                {history.map((item) => (
                  <div
                    key={item.id}
                    className={"job-row" + (item.id === jobId ? " active" : "")}
                  >
                    <Button
                      className="job-identity"
                      aria-pressed={item.id === jobId}
                      onClick={() => selectJob(item.id)}
                    >
                      <Film size={14} />
                      <span>
                        {item.id.slice(0, 8)}
                        <small>
                          {item.settings.width} × {item.settings.height} ·{" "}
                          {item.settings.frames} 帧
                        </small>
                      </span>
                    </Button>
                    <div className="job-progress">
                      <span className={"state-chip job-" + item.status}>
                        {statusLabel[item.status]}
                      </span>
                      <progress
                        value={item.progress}
                        max={1}
                        aria-label={"任务 " + item.id.slice(0, 8) + " 进度"}
                      />
                    </div>
                    <JobElapsed job={item} active={active && step === "jobs"} />
                  </div>
                ))}
              </div>
            )}
            {jobActions &&
              active &&
              step === "jobs" &&
              createPortal(
                <div className="pagination">
                  <Button
                    disabled={!jobPage}
                    onClick={() => setJobPage((old) => old - 1)}
                  >
                    上一页动画任务
                  </Button>
                  <span>
                    {jobPage + 1} /{" "}
                    {Math.max(1, Math.ceil(jobTotal / pageSize))}
                  </span>
                  <Button
                    disabled={(jobPage + 1) * pageSize >= jobTotal}
                    onClick={() => setJobPage((old) => old + 1)}
                  >
                    下一页动画任务
                  </Button>
                </div>,
                jobActions,
              )}
            {!history.length && !jobId && (
              <p className="panel-description">
                导出后在这里查看进度、下载视频和验证报告。
                <Button onClick={() => onStepChange("delivery")}>
                  前往交付
                </Button>
              </p>
            )}
          </div>
          <div className="results-panel" aria-label="所选任务成果">
            <h3>任务成果</h3>
            {!job && (
              <p className="empty-small">
                {jobId ? "正在读取任务…" : "选择任务，查看生成成果"}
              </p>
            )}
            {job && (
              <>
                <div className="motion-job-status">
                  <strong className={`state-chip job-${job.status}`}>
                    {statusLabel[job.status]} ·{" "}
                    {stageLabel[job.stage] || statusLabel[job.status]}
                  </strong>
                  <span className="mono">
                    {job.completed_frames} / {job.settings.frames} 帧 ·{" "}
                    {job.settings.fps.numerator}/{job.settings.fps.denominator}{" "}
                    fps
                  </span>
                  <JobElapsed job={job} active={active && step === "jobs"} />
                  {["queued", "running"].includes(job.status) && (
                    <Button
                      disabled={!!pending}
                      onClick={() => void jobAction("cancel_job")}
                    >
                      <Square size={13} />
                      取消渲染
                    </Button>
                  )}
                  {["failed", "cancelled", "interrupted"].includes(
                    job.status,
                  ) && (
                    <Button
                      disabled={!!pending}
                      onClick={() => void jobAction("resume_job")}
                    >
                      重试渲染
                    </Button>
                  )}
                </div>
                <progress
                  aria-label="动画导出进度"
                  value={job.progress}
                  max={1}
                />
                <Notice text={job.error?.message || ""} error />
                {verification && (
                  <p className="panel-description">
                    {verification.float_pipeline_verified
                      ? "浮点链路已验证"
                      : "SDR 截图链路 · 不属于浮点母版"}
                    {verification.source_color_contract?.status !==
                      "not_applicable" && (
                      <>
                        {" "}
                        ·{" "}
                        {verification.source_color_contract?.status ===
                        "reviewed"
                          ? "源码颜色契约已审核"
                          : "源码颜色契约未审核"}
                      </>
                    )}
                    {(verification.native_color_tags_verified ||
                      verification.video?.native_color_tags_verified) &&
                      " · 视频色彩标签已验证"}
                    {verification.video?.color_declaration_verified &&
                      " · ACEScct 声明已验证；Resolve 输入需手动指定，实际导入未验证"}
                  </p>
                )}
                {thumbnail && (
                  <img
                    className="preview-image"
                    src={artifactUrl(thumbnail.id)}
                    alt="导出画面的 sRGB 预览"
                  />
                )}
                <div className="motion-artifact-actions">
                  {video && (
                    <a href={artifactUrl(video.id, true)} className="button">
                      <Download size={15} />
                      下载视频{" "}
                      {video.mime_type === "video/quicktime" ? "MOV" : "MP4"}
                    </a>
                  )}
                  {archive && (
                    // Native downloads stream to the browser's chosen location;
                    // never fetch an entire EXR archive into an in-memory Blob.
                    <a href={artifactUrl(archive.id, true)} className="button">
                      下载 ACEScg 母版 ZIP
                    </a>
                  )}
                  {report && (
                    <a href={artifactUrl(report.id, true)} className="button">
                      下载验证报告
                    </a>
                  )}
                  {colorEncoding && (
                    <a
                      href={artifactUrl(colorEncoding.id, true)}
                      className="button"
                    >
                      下载色彩编码说明
                    </a>
                  )}
                  {job.export_completed && job.export_path && (
                    <Button onClick={() => void copy(job.export_path!)}>
                      <Copy size={14} />
                      复制导出路径
                    </Button>
                  )}
                  {job.export_completed &&
                    job.status === "completed" &&
                    job.export_path && (
                      <OpenExportFolder directory={job.export_path} />
                    )}
                </div>
                {archive?.representation === "zip-stream" && (
                  <p className="panel-description">
                    母版 ZIP
                    在下载时生成，不额外占用导出盘空间；下载中断后需重新开始。
                  </p>
                )}
                {job.export_completed && (
                  <p className="mono motion-path">{job.export_path}</p>
                )}
              </>
            )}
          </div>
        </section>
      </div>
      <Modal
        open={!!reviewTarget}
        title="记录源码颜色契约审核"
        onClose={() => {
          if (!pending) setReviewTarget(null);
        }}
      >
        <p>
          仅记录修订 {reviewTarget?.revision_id.slice(0, 8)} 的审核。请确认最终
          RGB 使用各图层声明的线性空间（当前新内容为
          {spaceLabel(
            reviewTarget?.scene.source_color_space ?? "Linear Rec.709 (sRGB)",
          )}
          ），未烘焙显示 Gamma 或色调映射，且透明混合符合宿主 Alpha
          约定。此记录不会自动检查任意 shader，也不会阻止未审核代码渲染。
        </p>
        {/* Reuse the shared modal form padding and native keyboard submission. */}
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void recordReview();
          }}
        >
          <Field
            label="审核人"
            id="motion-reviewer"
            invalid={!!reviewError && !reviewer.trim()}
            hint={
              reviewError && !reviewer.trim() ? "请输入审核人。" : undefined
            }
          >
            <input
              id="motion-reviewer"
              autoFocus
              maxLength={120}
              value={reviewer}
              aria-invalid={!!reviewError && !reviewer.trim()}
              aria-describedby={
                reviewError && !reviewer.trim()
                  ? "motion-reviewer-help"
                  : undefined
              }
              disabled={!!pending}
              onChange={(event) => setReviewer(event.target.value)}
            />
          </Field>
          <Field
            label="审核依据"
            id="motion-review-notes"
            invalid={!!reviewError && !reviewNotes.trim()}
            hint={
              reviewError && !reviewNotes.trim()
                ? "请输入源码颜色契约的审核依据。"
                : undefined
            }
          >
            <Textarea
              className="resize-none"
              id="motion-review-notes"
              rows={5}
              maxLength={4000}
              value={reviewNotes}
              aria-invalid={!!reviewError && !reviewNotes.trim()}
              aria-describedby={
                reviewError && !reviewNotes.trim()
                  ? "motion-review-notes-help"
                  : undefined
              }
              disabled={!!pending}
              onChange={(event) => setReviewNotes(event.target.value)}
            />
          </Field>
          <Notice text={reviewError} error />
          <div className="modal-actions">
            <Button disabled={!!pending} onClick={() => setReviewTarget(null)}>
              取消
            </Button>
            <Button
              type="submit"
              className="primary"
              disabled={!!pending || composing}
            >
              保存审核记录
            </Button>
          </div>
        </form>
      </Modal>
      <Modal
        open={!!discard}
        title="保留当前动画草稿"
        onClose={() => setDiscard(null)}
      >
        <p>当前动画尚未保存。继续{discard?.label}会丢弃本地修改。</p>
        <div className="modal-actions">
          <Button autoFocus onClick={() => setDiscard(null)}>
            继续编辑
          </Button>
          <Button
            onClick={() => {
              const action = discard?.action;
              setDiscard(null);
              action?.();
            }}
          >
            丢弃修改并继续
          </Button>
        </div>
      </Modal>
    </>
  );
});
