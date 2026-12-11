import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { connect } from "./api";
import {
  isDesktop,
  onDesktop,
  openLogs,
  quitApp,
  retryService,
  serviceStatus,
} from "./desktop";
import type { ServiceStatus } from "./desktopTypes";
import { Button, Notice } from "./components";
import { errorCopy } from "./serviceCopy";
import { ServiceDetails } from "./ServiceDetails";

type Phase =
  "ready" | "restarting" | "failed" | "recovering" | "recover_failed";
/** Reconnect the mounted editors in place. A new outage supersedes an older
 * session request; neither event may navigate, reset a draft or replay a save. */
export function useServiceRecovery(onRecovered: () => void) {
  const [phase, setPhase] = useState<Phase>("ready");
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [error, setError] = useState("");
  const recovered = useRef(onRecovered);
  useLayoutEffect(() => {
    recovered.current = onRecovered;
  });
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    if (!isDesktop()) return;
    let outage = false;
    let request: AbortController | undefined;
    const recover = () => {
      if (request) return;
      const controller = new AbortController();
      request = controller;
      setPhase("recovering");
      setError("");
      void connect(controller.signal)
        .then(() => {
          if (controller.signal.aborted) return;
          outage = false;
          setPhase("ready");
          recovered.current();
        })
        .catch((cause: unknown) => {
          if (controller.signal.aborted) return;
          setError(cause instanceof Error ? cause.message : String(cause));
          setPhase("recover_failed");
        })
        .finally(() => {
          if (request === controller) request = undefined;
        });
    };
    retry.current = recover;
    const off = onDesktop(
      "desktop:service",
      (next) => {
        setStatus(next);
        if (next.state !== "ready") {
          request?.abort();
          request = undefined;
          outage = true;
          setPhase(next.state === "failed" ? "failed" : "restarting");
        } else if (outage || next.restarted) {
          // A hidden/restored window may see only the shell's final ready event.
          recover();
        }
      },
      // The shell never clears `restarted`; a snapshot read at mount describes
      // history before this page existed, so only a live event may trigger
      // in-place session recovery (a fresh window already holds a new cookie).
      async () => {
        const snapshot = await serviceStatus();
        // On the first mount, our menu registration is the handshake the
        // shell is waiting for. This snapshot is part of launch, not an outage.
        if (snapshot?.phase === "session" && snapshot.state !== "failed") return null;
        return snapshot && { ...snapshot, restarted: false };
      },
    );
    return () => {
      off();
      request?.abort();
    };
  }, []);
  return { phase, status, error, retryRecovery: () => retry.current() };
}
export function ServiceStrip({
  phase,
  status,
  error,
  retryRecovery,
}: ReturnType<typeof useServiceRecovery>) {
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setActionError("");
    setBusy(false);
  }, [status]);
  if (phase === "ready") return null;
  const failed = phase === "failed" || phase === "recover_failed";
  const copy = errorCopy(status?.error?.code);
  const [title, body] = {
    restarting: [
      "本地服务重启中",
      "服务意外停止，正在自动重启。未保存的修改仍保留在此窗口中。",
    ],
    recovering: ["正在恢复会话", "服务已重新启动，正在重新连接…"],
    failed: [
      copy.title,
      copy.body + " 未保存的修改仍保留在此窗口中，服务恢复后可以继续保存。",
    ],
    recover_failed: ["会话恢复失败", error],
  }[phase];
  async function act(action: () => Promise<void>, retry = false) {
    if (retry) setBusy(true);
    setActionError("");
    try {
      await action();
    } catch (cause) {
      setBusy(false);
      setActionError(String(cause instanceof Error ? cause.message : cause));
    }
  }
  return (
    <section
      className="service-strip"
      aria-label="本地服务状态"
      data-phase={phase}
    >
      <p
        className="service-strip-message"
        role={failed ? "alert" : "status"}
        aria-live={failed ? "assertive" : "polite"}
      >
        <strong>{title}</strong>
        <span>{body}</span>
      </p>
      <div className="service-strip-actions">
        {phase === "failed" && (
          <Button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act(() => retryService(copy.stopExisting), true)
            }
          >
            {copy.retryLabel}
          </Button>
        )}
        {phase === "recover_failed" && (
          <Button className="primary" onClick={retryRecovery}>
            重新连接
          </Button>
        )}
        {phase !== "recovering" && (
          <Button onClick={() => void act(openLogs)}>显示日志</Button>
        )}
        {phase === "failed" && (
          <Button onClick={() => void act(quitApp)}>退出 ChromaScript</Button>
        )}
      </div>
      {phase === "failed" && status && (
        <ServiceDetails status={status} showLog />
      )}
      <Notice error text={actionError} />
    </section>
  );
}
