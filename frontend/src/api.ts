import { isDesktop, relaunchSession } from "./desktop";
import type { Operation } from "./types";
/** Shared transport: tokens are in memory; mutations are never silently retried. */
let token = "";
let adaptivePreview = false;
/** Keep conflict codes available to editors while preserving existing Error messages. */
export class ApiError extends Error {
  constructor(
    message: string,
    public code: string = "request_failed",
  ) {
    super(message);
  }
}
export async function connect(
  signal?: AbortSignal,
): Promise<{ workspace: string }> {
  // Reconnecting notification streams bound session discovery as well as data reads.
  let response = await fetch("/api/session", { signal });
  // Only session discovery is repeatable: exchange the restarted daemon's
  // HttpOnly cookie in place, then read its new in-memory bearer once.
  if (isDesktop() && response.status === 401) {
    const body = await response.json().catch(() => null);
    if (body?.error?.code === "desktop_session_required") {
      await relaunchSession();
      response = await fetch("/api/session", { signal });
    }
  }
  if (!response.ok) throw new Error("本地服务未连接，请启动服务后重试。");
  const session = await response.json();
  signal?.throwIfAborted();
  token = session.token;
  adaptivePreview = session.adaptive_preview === true;
  return session;
}
function checkSession(status: number, code?: string) {
  if (status !== 401 || code !== "desktop_session_required") return;
  token = "";
  // Never replay the original operation. The user decides whether to retry it.
  if (isDesktop())
    void relaunchSession().catch((cause: unknown) =>
      console.warn("会话恢复失败", cause),
    );
  throw new ApiError(
    isDesktop()
      ? "与本地服务的会话已失效，正在恢复连接。请重试刚才的操作。"
      : "与本地服务的会话已失效，请从 ChromaScript App 打开。",
    code,
  );
}
async function sendOperation(
  operation: string,
  args: unknown,
  signal?: AbortSignal,
  accept = "application/json",
): Promise<Response> {
  if (!token) await connect(signal);
  const response = await fetch(
    "/api/operations/" + operation.replace("chromascript.", ""),
    {
      method: "POST",
      headers: {
        Accept: accept,
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify(args),
      signal,
    },
  );
  if (!response.ok) {
    const data = await response.json();
    checkSession(response.status, data.error?.code);
    // A previous daemon lets StaticFiles answer unknown POST routes with 405;
    // newer routers may use 404. Neither means the user's project data is empty.
    const unavailable = response.status === 404 || response.status === 405;
    const detail =
      typeof data.detail === "string" ? data.detail : data.detail?.[0]?.msg;
    throw new ApiError(
      unavailable
        ? "当前本地服务尚未提供此功能，请重启 ChromaScript 服务后重新连接。"
        : data.error?.message || detail || "操作未完成，请检查参数后重试。",
      unavailable ? "operation_unavailable" : data.error?.code,
    );
  }
  return response;
}

export async function call<T>(
  operation: string,
  args: unknown = {},
  signal?: AbortSignal,
): Promise<T> {
  const response = await sendOperation(operation, args, signal);
  return response.json();
}

export async function operationCatalogue(
  signal: AbortSignal,
): Promise<Operation[]> {
  const response = await fetch("/api/operations", { signal });
  if (!response.ok) throw new Error("无法读取本地服务的操作目录。");
  return (await response.json()).operations;
}

export type PreviewQuality = "standard" | "reduced" | "draft";
export async function previewResponse(
  request: object,
  quality: PreviewQuality,
  binary: boolean,
  signal: AbortSignal,
) {
  // Older workspace daemons reject unknown fields. Their JSON representation
  // remains available for single-frame authoring and non-desktop clients.
  return sendOperation(
    "render_live_preview",
    {
      request:
        adaptivePreview && quality !== "standard"
          ? { ...request, quality }
          : request,
    },
    signal,
    binary && adaptivePreview ? "image/png" : "application/json",
  );
}

export function reportPreviewPressure(busy: boolean) {
  if (!token || !adaptivePreview) return;
  // Hints expire at the daemon. They never block rendering or retry a write.
  void call(
    "report_preview_activity",
    { busy },
    AbortSignal.timeout(900),
  ).catch((error: unknown) => console.debug("预览调度提示未送达", error));
}
export function artifactUrl(id: string, download = false): string {
  return "/api/artifacts/" + id + (download ? "?download=1" : "");
}

/** Binary adapter of the same typed HDR operation; avoid Base64/JSON pixel copies. */
export async function encodeHDRPreview(
  header: unknown,
  frames: ArrayBuffer[],
  signal?: AbortSignal,
): Promise<unknown> {
  if (!token) await connect();
  const response = await fetch(
    "/api/operations/encode_motion_hdr_preview/binary",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        Authorization: "Bearer " + token,
        "X-Chroma-HDR": JSON.stringify(header),
      },
      body: new Blob(frames),
      signal,
    },
  );
  const data = await response.json();
  if (!response.ok) {
    checkSession(response.status, data.error?.code);
    throw new ApiError(
      data.error?.message || "HDR 预览编码失败",
      data.error?.code,
    );
  }
  return data;
}
