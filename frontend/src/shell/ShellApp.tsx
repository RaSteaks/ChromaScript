import { useEffect, useRef, useState } from "react";
import {
  isDesktop,
  onDesktop,
  openLogs,
  quitApp,
  retryService,
  serviceStatus,
  useDesktopEvent,
} from "../desktop";
import type { ServiceStatus } from "../desktopTypes";
import { ServiceDetails } from "../ServiceDetails";
import { errorCopy, phaseCopy } from "../serviceCopy";

export function ShellApp() {
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [slow, setSlow] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [actionError, setActionError] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  const failed = status?.state === "failed";
  const starting = isDesktop() && !failed && status?.state !== "ready";
  const copy = errorCopy(status?.error?.code);
  useDesktopEvent("desktop:notice", (notice) => {
    // The folder picker is available even when the editor could not start.
    if (notice.kind === "error") setActionError(notice.message);
  });
  useEffect(
    () =>
      onDesktop(
        "desktop:service",
        (next) => {
          setStatus(next);
          setRetrying(false);
          setActionError("");
        },
        serviceStatus,
      ),
    [],
  );
  useEffect(() => {
    if (!starting) return;
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), 10000);
    return () => clearTimeout(timer);
  }, [starting]);
  useEffect(() => {
    if (!isDesktop()) return;
    document.title = failed
      ? "启动失败 · ChromaScript"
      : "正在启动 · ChromaScript";
    if (failed) title.current?.focus();
  }, [failed]);
  async function act(action: () => Promise<void>, retry = false) {
    if (retry) setRetrying(true);
    setActionError("");
    try {
      await action();
    } catch (cause) {
      setActionError(
        (retry ? "重试未能开始：" : "") +
          (cause instanceof Error ? cause.message : String(cause)),
      );
      setRetrying(false);
    }
  }
  const titles = {
    starting: "正在启动本地服务",
    restarting: "服务意外退出，正在重新启动",
    ready: "正在打开工作区",
    failed: copy.title,
  };
  return (
    <>
      <header className="shell-titlebar" data-tauri-drag-region="" />
      <main
        className="launch"
        aria-labelledby="shell-title"
        onKeyDown={(event) => {
          // macOS can omit buttons from WKWebView's native Tab cycle. Keep the
          // failure actions reachable in document order, allowing Tab to leave at either end.
          if (
            !failed ||
            event.key !== "Tab" ||
            event.altKey ||
            event.metaKey ||
            event.ctrlKey
          )
            return;
          const controls = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              "summary, button:enabled",
            ),
          );
          const at = controls.indexOf(document.activeElement as HTMLElement);
          const next = controls[at + (event.shiftKey ? -1 : 1)];
          if (next) {
            event.preventDefault();
            next.focus();
          }
        }}
      >
        <div className="wordmark">ChromaScript</div>
        <section
          className="launch-panel"
          data-state={
            failed ? (copy.stopExisting ? "legacy" : "failed") : "starting"
          }
        >
          {!isDesktop() ? (
            <h1 id="shell-title">此页面只在 ChromaScript App 中使用。</h1>
          ) : (
            <>
              <h1 id="shell-title" ref={title} tabIndex={-1}>
                {titles[status?.state ?? "starting"]}
              </h1>
              {failed ? (
                <p role="alert">{copy.body}</p>
              ) : (
                <p role="status" aria-live="polite">
                  {phaseCopy(status?.phase ?? null)}
                </p>
              )}
              {status &&
                (status.workspace || status.port !== null || failed) && (
                  <dl>
                    {status.workspace && (
                      <>
                        <dt>工作区</dt>
                        <dd>{status.workspace}</dd>
                      </>
                    )}
                    {!failed && status.port !== null && (
                      <>
                        <dt>端口</dt>
                        <dd>{status.port}</dd>
                      </>
                    )}
                    {failed && (
                      <>
                        <dt>日志</dt>
                        <dd>{status.logPath}</dd>
                      </>
                    )}
                  </dl>
                )}
              {failed && <ServiceDetails status={status} />}
              {actionError && <p role="alert">{actionError}</p>}
              {failed && (
                <div className="launch-actions">
                  <button
                    className="button primary retry"
                    disabled={retrying}
                    onClick={() =>
                      void act(() => retryService(copy.stopExisting), true)
                    }
                  >
                    <span aria-hidden="true">{copy.retryLabel}</span>
                    <span>{retrying ? "正在重试…" : copy.retryLabel}</span>
                  </button>
                  <button
                    className="button"
                    disabled={retrying}
                    onClick={() => void act(openLogs)}
                  >
                    显示日志
                  </button>
                  <button
                    className="button"
                    disabled={retrying}
                    onClick={() => void act(quitApp)}
                  >
                    退出
                  </button>
                </div>
              )}
            </>
          )}
        </section>
        {starting && slow && (
          <p className="launch-hint">
            首次启动需要准备运行环境，可能需要半分钟。
            <button className="button" onClick={() => void act(openLogs)}>
              显示日志
            </button>
          </p>
        )}
      </main>
    </>
  );
}
