/** Native menu IDs are shared with the macOS shell's C6/C7 contract. */
export const WEB_COMMAND_IDS = [
  "file.save",
  "file.importAudio",
  "file.importGltf",
  "edit.undo",
  "edit.redo",
  "timeline.splitAtPlayhead",
  "timeline.zoomIn",
  "timeline.zoomOut",
  "timeline.fit",
  "view.page.works",
  "view.page.edit",
  "view.page.code",
  "view.page.sound",
  "view.page.delivery",
  "view.page.jobs",
  "view.expandMonitor",
  "help.shortcuts",
  "help.mcp",
] as const;
export type WebCommandId = (typeof WEB_COMMAND_IDS)[number];
export type ServiceErrorCode =
  | "port_unavailable"
  | "spawn_failed"
  | "health_timeout"
  | "crashed"
  | "incompatible_service"
  | "editor_unavailable"
  | "editor_load_failed"
  | "config_invalid"
  | "workspace_unavailable"
  | "runtime_missing";

export interface ServiceStatus {
  state: "starting" | "ready" | "restarting" | "failed";
  phase: "config" | "takeover" | "spawn" | "health" | "session" | null;
  owned: boolean;
  port: number | null;
  workspace: string | null;
  url: string | null;
  restarted: boolean;
  logPath: string;
  error: { code: ServiceErrorCode; message: string; detail?: string } | null;
}
export interface DesktopEvents {
  "desktop:jobs": { project_id: string; job_id: string; kind: string }[] | null;
  "desktop:menu": { id: WebCommandId };
  "desktop:drag": {
    kind: "enter" | "over" | "leave";
    paths: string[];
    x: number;
    y: number;
  };
  "desktop:drop": { paths: string[]; x: number; y: number };
  "desktop:service": ServiceStatus;
  "desktop:window": { fullscreen: boolean; focused: boolean };
  "desktop:notice": { kind: "status" | "error"; message: string };
}
export interface DesktopInfo {
  nativeJobEvents?: boolean;
  version: string;
  platform: "macos";
  arch: "aarch64";
  port: number | null;
  workspace: string | null;
  dev: boolean;
  window: DesktopEvents["desktop:window"];
}
export type MenuCommandState = { enabled: boolean; checked?: boolean };
export type FileFilter = { name: string; extensions: string[] };
