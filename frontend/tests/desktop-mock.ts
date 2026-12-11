import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";
import type { DesktopEvents, ServiceStatus } from "../src/desktopTypes";

export const ready: ServiceStatus = {
  state: "ready",
  phase: null,
  owned: true,
  port: 8876,
  workspace: "/tmp/cs-test",
  url: "http://127.0.0.1:8876",
  restarted: false,
  logPath: "/tmp/cs-test-logs/server.log",
  error: null,
};
export const failed: ServiceStatus = {
  ...ready,
  state: "failed",
  error: {
    code: "health_timeout",
    message: "Service did not respond",
    detail: "health check timed out",
  },
};
type Call = { cmd: string; args: Record<string, unknown> };
type Options = {
  status?: Partial<ServiceStatus>;
  responses?: Record<string, unknown>;
};
declare global {
  interface Window {
    __desktopMock: {
      calls: Call[];
      responses: Record<string, unknown>;
      emit(event: string, payload: unknown): void;
    };
  }
}
/** Model the @tauri-apps/api 2.13.0 callback/event transport. Only the native
 * endpoint is substituted: the application always uses its production bridge. */
export async function installDesktopMock(page: Page, options: Options = {}) {
  await page.addInitScript(
    ({ status, overrides }) => {
      let nextId = 1;
      const callbacks = new Map<number, (payload: unknown) => void>();
      const listeners = new Map<number, { event: string; handler: number }>();
      const calls: Call[] = [];
      const responses: Record<string, unknown> = {
        desktop_info: {
          version: "0.1.0",
          platform: "macos",
          arch: "aarch64",
          dev: true,
          port: 8876,
          workspace: status.workspace,
          window: { fullscreen: false, focused: true },
        },
        desktop_service_status: status,
        desktop_relaunch_session: { launchPath: "/launch?code=test-code" },
        ...overrides,
      };
      Object.assign(window, {
        __TAURI_INTERNALS__: {
          metadata: {
            currentWindow: { label: "main" },
            currentWebview: { windowLabel: "main", label: "main" },
          },
          transformCallback(fn: (p: unknown) => void, once: boolean) {
            const id = nextId++;
            callbacks.set(id, (p) => {
              if (once) callbacks.delete(id);
              fn(p);
            });
            return id;
          },
          unregisterCallback(id: number) {
            callbacks.delete(id);
          },
          async invoke(cmd: string, args: Record<string, unknown> = {}) {
            calls.push({ cmd, args: structuredClone(args) });
            if (cmd === "plugin:event|listen") {
              const id = nextId++;
              listeners.set(id, {
                event: String(args.event),
                handler: Number(args.handler),
              });
              return id;
            }
            if (cmd === "plugin:event|unlisten") {
              listeners.delete(Number(args.eventId));
              return;
            }
            const result = responses[cmd];
            if (result && typeof result === "object" && "__error" in result)
              throw Error(String(result.__error));
            return result ?? null;
          },
        },
        __TAURI_EVENT_PLUGIN_INTERNALS__: {
          unregisterListener(_event: string, id: number) {
            listeners.delete(id);
          },
        },
        __desktopMock: {
          responses,
          calls,
          emit(event: string, payload: unknown) {
            for (const [id, item] of listeners)
              if (item.event === event)
                callbacks.get(item.handler)?.({ id, event, payload });
          },
        },
      });
    },
    { status: { ...ready, ...options.status }, overrides: options.responses },
  );
}
export const emitDesktop = <E extends keyof DesktopEvents>(
  page: Page,
  event: E,
  payload: DesktopEvents[E],
) =>
  page.evaluate(
    ({ event, payload }) => window.__desktopMock.emit(event, payload),
    { event, payload },
  );
export const desktopCalls = (page: Page, cmd: string) =>
  page.evaluate(
    (command) =>
      window.__desktopMock.calls.filter((call) => call.cmd === command),
    cmd,
  );
export const setDesktopResponse = (page: Page, cmd: string, value: unknown) =>
  page.evaluate(
    ({ cmd, value }) => {
      window.__desktopMock.responses[cmd] = value;
    },
    { cmd, value },
  );
export async function capture(
  page: Page,
  name: string,
  info: TestInfo,
  clip?: { x: number; y: number; width: number; height: number },
) {
  const dir = process.env.CHROMASCRIPT_SCREENS ?? info.outputDir;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, name + ".png"), clip });
}
