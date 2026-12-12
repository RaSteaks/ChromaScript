/** Reuse the Dock's SSE connection through IPC when the shell supports it. */
import { connect } from "./api";
import { isDesktop, listenForJobs } from "./desktop";

type JobChange = { project_id: string; job_id: string; kind: string } | null;
type Listener = {
  change: (event: JobChange) => void;
  error: (cause: Error) => void;
};
const listeners = new Set<Listener>();
let connection: AbortController | null = null;

function broadcast(change: JobChange) {
  for (const entry of listeners) entry.change(change);
}

async function open(signal: AbortSignal) {
  if (isDesktop()) {
    try {
      const stop = await listenForJobs((changes) => {
        if (signal.aborted) return;
        for (const change of changes ?? [null]) broadcast(change);
      });
      if (signal.aborted) return stop?.();
      if (stop) {
        signal.addEventListener("abort", stop, { once: true });
        // Close the gap between the initial read and IPC registration.
        broadcast(null);
        return;
      }
    } catch (error) {
      if (signal.aborted) return;
      console.warn("桌面任务通知不可用，改用本地事件流", error);
    }
  }

  // The first SSE event requests reconciliation. Detach stale callbacks before
  // a replacement service (possibly of another version) can send events.
  const source = new EventSource("/api/job-events");
  signal.addEventListener("abort", () => source.close(), { once: true });
  source.onmessage = (event) => {
    if (!signal.aborted) broadcast(JSON.parse(event.data) as JobChange);
  };
  source.onerror = () => {
    if (signal.aborted) return;
    for (const entry of listeners)
      entry.error(new Error("任务通知连接中断，正在重新连接。"));
    resetJobConnection(true);
  };
}

function resetJobConnection(recoverSession: boolean) {
  connection?.abort();
  connection = null;
  if (!listeners.size) return;
  connection = new AbortController();
  const signal = connection.signal;
  if (!recoverSession) {
    void open(signal);
    return;
  }
  const retry = window.setTimeout(async () => {
    try {
      await connect(AbortSignal.any([signal, AbortSignal.timeout(10000)]));
      if (!signal.aborted) await open(signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Error)
        for (const entry of listeners) entry.error(error);
      resetJobConnection(true);
    }
  }, 1500);
  signal.addEventListener("abort", () => window.clearTimeout(retry), {
    once: true,
  });
}

// Desktop recovery already exchanged credentials in place. Re-read the shell's
// capabilities even if the project, selection and all mounted observers survived.
export function reconnectJobs() {
  resetJobConnection(false);
  broadcast(null);
}

function subscribe(listener: Listener) {
  listeners.add(listener);
  if (!connection) resetJobConnection(false);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) resetJobConnection(false);
  };
}

export function observeJobs(
  filter: { projectId: string; kind?: string; jobId?: string },
  read: (signal: AbortSignal) => Promise<void>,
  onError: (error: Error) => void,
): () => void {
  const controller = new AbortController();
  let timer: number | undefined;
  let reading = false;
  let pending = false;
  const schedule = (delay = 100) => {
    if (controller.signal.aborted) return;
    pending = true;
    if (!reading && timer === undefined)
      timer = window.setTimeout(() => void refresh(), delay);
  };
  const refresh = async () => {
    timer = undefined;
    reading = true;
    pending = false;
    let failed = false;
    try {
      await read(
        AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      );
    } catch (cause) {
      if (!controller.signal.aborted) {
        failed = true;
        onError(cause instanceof Error ? cause : new Error(String(cause)));
      }
    } finally {
      reading = false;
      // Coalesce progress bursts and changes arriving during a read. Timers
      // retry failed reads only; a healthy idle queue issues no repeat requests.
      if (failed) schedule(1500);
      else if (pending) schedule();
    }
  };
  const unsubscribe = subscribe({
    change: (event) => {
      if (
        event === null ||
        (event.project_id === filter.projectId &&
          (!filter.kind || event.kind === filter.kind) &&
          (!filter.jobId || event.job_id === filter.jobId))
      )
        schedule();
    },
    error: onError,
  });
  // Initial/page reads and reconnect reconciliation close the subscription race.
  schedule(0);
  return () => {
    controller.abort();
    window.clearTimeout(timer);
    unsubscribe();
  };
}
