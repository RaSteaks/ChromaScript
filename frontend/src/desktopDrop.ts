import type { MotionSpec } from "./types";
import type { WorkflowStep } from "./WorkflowNav";

export const AUDIO_EXTENSIONS = [
  "wav",
  "wave",
  "mp3",
  "flac",
  "aif",
  "aiff",
  "aifc",
  "ogg",
  "oga",
  "opus",
  "m4a",
  "aac",
  "mka",
] as const;
export const GLTF_EXTENSIONS = ["gltf", "glb"] as const;
export const MAX_AUDIO_DROP = 16;
export const audioPicker = {
  title: "导入音频",
  filters: [{ name: "音频", extensions: [...AUDIO_EXTENSIONS] }],
  multiple: true,
};
export const gltfPicker = {
  title: "选择 glTF 模型",
  filters: [{ name: "glTF 模型", extensions: [...GLTF_EXTENSIONS] }],
  multiple: false,
};
const audioExtensions = new Set<string>(AUDIO_EXTENSIONS);
const gltfExtensions = new Set<string>(GLTF_EXTENSIONS);
export const basename = (path: string) =>
  path.replace(/\/+$/, "").split("/").at(-1) ?? "";
export const extension = (path: string) =>
  path.endsWith("/")
    ? ""
    : (/\.([^.]+)$/.exec(basename(path))?.[1].toLowerCase() ?? "");
export const isGltfPath = (path: string) => gltfExtensions.has(extension(path));
const stem = (path: string) => basename(path).replace(/\.[^.]*$/, "");
export const audioAssetName = (path: string) =>
  Array.from(stem(path).trim()).slice(0, 120).join("") || "音频";
export const gltfAssetName = (path: string) =>
  stem(path)
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 80) || "model";

export const gltfPageHint =
  "请先在代码页打开一个 Three.js 或 React SDR 作品，再导入 glTF 模型。";
type GltfContext = {
  page: WorkflowStep;
  tab: string;
  family: "wgsl" | "motion";
  record: boolean;
  engine?: MotionSpec["engine"];
  sourceColorSpace?: MotionSpec["source_color_space"];
  dirty: boolean;
  pending: boolean;
};
export function gltfBlockReason(s: GltfContext): string | null {
  if (
    s.tab !== "workspace" ||
    s.page !== "preview" ||
    s.family !== "motion" ||
    !s.record
  )
    return gltfPageHint;
  if (s.engine !== "three-float-v1" && s.engine !== "remotion-sdr-v1")
    return "当前作品使用 Python 引擎。glTF 模型支持 Three.js 和 React SDR 作品。";
  if (
    s.engine === "three-float-v1" &&
    s.sourceColorSpace &&
    s.sourceColorSpace !== "Linear Rec.709 (sRGB)"
  )
    return "glTF 模型只支持源码色彩空间为 Linear Rec.709 (sRGB) 的 Three.js 作品。";
  if (s.dirty)
    return "当前作品有未保存修改。请先保存，再导入模型（导入会生成新修订）。";
  if (s.pending) return "作品正在保存或读取，请稍后再试。";
  return null;
}
export type DropPlan =
  | { kind: "audio"; paths: string[] }
  | { kind: "gltf"; path: string }
  | { kind: "reject"; reason: string };
type DropContext = {
  projectId: string | null;
  modalOpen: boolean;
  gltfBlock: string | null;
};
/** Suffixes route Finder drops. FFmpeg's demuxer whitelist and the model importer
 * still decode and validate the contents before adding anything to the project. */
export function planDrop(paths: string[], ctx: DropContext): DropPlan {
  const reject = (reason: string): DropPlan => ({ kind: "reject", reason });
  if (!paths.length) return reject("没有可导入的文件。");
  if (ctx.modalOpen) return reject("请先关闭当前对话框，再拖入文件。");
  const unsupported = paths.filter(
    (p) =>
      !audioExtensions.has(extension(p)) && !isGltfPath(p),
  );
  if (unsupported.length)
    return reject(
      "不支持的文件：" +
        unsupported.slice(0, 3).map(basename).join("、") +
        (unsupported.length > 3 ? " 等" : "") +
        "。可导入音频（WAV、MP3、FLAC、AIFF、OGG、M4A、AAC 等）或 glTF 模型（.gltf / .glb）。",
    );
  if (paths.some((p) => audioExtensions.has(extension(p)))) {
    if (paths.some(isGltfPath))
      return reject("音频和 glTF 模型请分开拖入。");
    if (!ctx.projectId) return reject("请先选择项目，再导入音频。");
    if (paths.length > MAX_AUDIO_DROP)
      return reject("一次最多导入 16 个音频文件。");
    return { kind: "audio", paths };
  }
  if (paths.length > 1) return reject("一次只能导入一个 glTF 模型。");
  return ctx.gltfBlock
    ? reject(ctx.gltfBlock)
    : { kind: "gltf", path: paths[0] };
}
