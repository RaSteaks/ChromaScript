import { useEffect, useLayoutEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  DesktopEvents,
  DesktopInfo,
  FileFilter,
  MenuCommandState,
  ServiceStatus,
  WebCommandId,
} from "./desktopTypes";

export function isDesktop() {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const desktopInfo = () =>
  isDesktop() ? invoke<DesktopInfo>("desktop_info") : Promise.resolve(null);
export async function listenForJobs(
  handler: (changes: DesktopEvents["desktop:jobs"]) => void,
) {
  const info = await desktopInfo();
  if (!info?.nativeJobEvents) return null;
  return listen<DesktopEvents["desktop:jobs"]>("desktop:jobs", (event) =>
    handler(event.payload),
  );
}
export const serviceStatus = () =>
  isDesktop()
    ? invoke<ServiceStatus>("desktop_service_status")
    : Promise.resolve(null);
export const retryService = (stopExisting = false) =>
  isDesktop()
    ? invoke<void>("desktop_retry_service", { stopExisting })
    : Promise.resolve();
export const openLogs = () =>
  isDesktop() ? invoke<void>("desktop_open_logs") : Promise.resolve();
export const quitApp = () =>
  isDesktop() ? invoke<void>("desktop_quit") : Promise.resolve();
export const setMenuState = (
  commands: Record<WebCommandId, MenuCommandState>,
  dirty: boolean,
) =>
  isDesktop()
    ? invoke<void>("desktop_set_menu_state", { commands, dirty })
    : Promise.resolve();
export const pickDirectory = (options: {
  title: string;
  defaultPath?: string;
  buttonLabel?: string;
}) =>
  isDesktop()
    ? invoke<string | null>("desktop_pick_directory", options)
    : Promise.resolve(null);
export const pickFiles = (options: {
  title: string;
  filters: FileFilter[];
  multiple: boolean;
  defaultPath?: string;
}) =>
  isDesktop()
    ? invoke<string[] | null>("desktop_pick_files", options)
    : Promise.resolve(null);

/** Start listening before reading a snapshot. A newer event wins over a late
 * snapshot, including when StrictMode disposes the first listener during IPC. */
export function onDesktop<E extends keyof DesktopEvents>(
  event: E,
  handler: (payload: DesktopEvents[E]) => void,
  initial?: () => Promise<DesktopEvents[E] | null>,
) {
  let disposed = false;
  let received = false;
  let unlisten: (() => void) | undefined;
  if (isDesktop()) {
    void listen<DesktopEvents[E]>(event, ({ payload }) => {
      received = true;
      if (!disposed) handler(payload);
    })
      .then(async (stop) => {
        if (disposed) return stop();
        unlisten = stop;
        if (!initial || received) return;
        const snapshot = await initial();
        if (snapshot && !disposed && !received) handler(snapshot);
      })
      .catch((error: unknown) => console.warn(event, error));
  }
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function useDesktopEvent<E extends keyof DesktopEvents>(
  event: E,
  handler: (p: DesktopEvents[E]) => void,
) {
  const current = useRef(handler);
  useLayoutEffect(() => {
    current.current = handler;
  });
  useEffect(
    () => onDesktop(event, (payload) => current.current(payload)),
    [event],
  );
}

export function initDesktopDocument() {
  if (!isDesktop()) return;
  const data = document.documentElement.dataset;
  data.desktop = "macos";
  // Reserve the inset on first paint. The restored NSWindow state is authoritative.
  const estimate = () => {
    data.fullscreen = String(
      Math.abs(innerWidth - screen.width) <= 1 &&
        Math.abs(innerHeight - screen.height) <= 1,
    );
  };
  estimate();
  window.addEventListener("resize", estimate);
  onDesktop(
    "desktop:window",
    (state) => {
      window.removeEventListener("resize", estimate);
      data.fullscreen = String(state.fullscreen);
      data.windowFocused = String(state.focused);
    },
    async () => (await desktopInfo())?.window ?? null,
  );
}

let exchange: Promise<void> | undefined;
/** Fetch consumes the one-time launch code and stores its HttpOnly cookie even
 * with a manual redirect. Navigating to /launch would destroy in-memory drafts. */
export function relaunchSession(): Promise<void> {
  if (!isDesktop()) return Promise.resolve();
  exchange ??= invoke<{ launchPath: string }>("desktop_relaunch_session")
    .then(async ({ launchPath }) => {
      if (!/^\/launch\?code=[A-Za-z0-9_-]+$/.test(launchPath))
        throw new Error("会话恢复失败：启动链接格式无效。");
      const response = await fetch(launchPath, {
        credentials: "same-origin",
        redirect: "manual",
        cache: "no-store",
      });
      if (
        response.type !== "opaqueredirect" &&
        response.status !== 303 &&
        !response.ok
      )
        throw new Error("会话恢复失败：启动链接已失效。");
    })
    .finally(() => {
      exchange = undefined;
    });
  return exchange;
}
