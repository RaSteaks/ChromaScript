import type { ServiceErrorCode, ServiceStatus } from "./desktopTypes";

const phases = {
  config: "读取配置…",
  takeover: "查找已在运行的服务…",
  spawn: "启动本地服务…",
  health: "等待服务就绪…",
  session: "打开工作区…",
};
export const phaseCopy = (phase: ServiceStatus["phase"]) =>
  phase ? phases[phase] : "准备中…";
const startFailed = "本地服务未能启动";
const errors: Record<ServiceErrorCode, [title: string, body: string, replacement?: string]> = {
  port_unavailable: [
    startFailed,
    "8765–8799 之间没有可用端口。请关闭占用这些端口的程序后重试。",
  ],
  spawn_failed: [startFailed, "无法启动内置服务进程。"],
  health_timeout: [startFailed, "服务在 30 秒内没有响应。"],
  crashed: ["本地服务已停止", "服务意外退出，自动重启也未成功。"],
  incompatible_service: [
    "发现旧版本的服务",
    "这个工作区已有一个旧版本的 ChromaScript 服务在运行，它不支持桌面 App。停止它会中断它正在运行的任务，之后可以在新服务中恢复。",
    "停止旧服务并重试",
  ],
  editor_unavailable: [
    "已有服务缺少编辑器",
    "此服务可用于命令行和 MCP。停止它会中断正在进行的操作，随后 App 将启动内置服务。",
    "停止服务并使用内置版本",
  ],
  editor_load_failed: [
    "编辑器未能完成加载",
    "请检查网页构建及服务日志，然后重试。",
  ],
  config_invalid: ["配置文件无效", "无法读取或重建 ChromaScript 配置文件。"],
  workspace_unavailable: ["工作区不可用", "工作区目录不存在或没有写入权限。"],
  runtime_missing: [
    "运行环境缺失",
    "App 内置的运行环境缺失或已损坏，请重新安装 ChromaScript。",
  ],
};
export function errorCopy(code?: ServiceErrorCode) {
  const [title, body, replacement] =
    code && Object.hasOwn(errors, code)
      ? errors[code]
      : [startFailed, "本地服务未能启动。"];
  return {
    title,
    body,
    stopExisting: !!replacement,
    retryLabel: replacement ?? "重试",
  };
}
