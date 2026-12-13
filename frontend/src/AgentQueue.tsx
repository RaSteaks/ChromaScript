import { useEffect, useRef, useState } from "react";
import { MessageSquare } from "lucide-react";
import { call, supportsCompactReads } from "./api";
import { Button } from "./components";
import type { ClipFeedback } from "./ClipInspector";

const labels = {
  pending: "等待",
  claimed: "处理中",
  resolved: "已修改",
  dismissed: "未采纳",
};

export function useProjectFeedback(projectId: string, refresh: number) {
  const [snapshot, setSnapshot] = useState<{
    projectId: string;
    items: ClipFeedback[];
    error: boolean;
  }>();
  useEffect(() => {
    if (!projectId) return;
    let reader: AbortController | undefined;
    let timer: number;
    let version = "";
    async function read() {
      reader?.abort();
      const controller = new AbortController();
      reader = controller;
      window.clearTimeout(timer);
      if (document.hidden) return;
      try {
        const items = new Map<string, ClipFeedback>();
        let nextVersion = "";
        // Completed feedback can outnumber the active queue. Read all bounded
        // pages before publishing counts, deduplicating writes across boundaries.
        for (let offset = 0; ; offset += 200) {
          const page = await call<
            | { items: ClipFeedback[]; total: number; version?: string }
            | { unchanged: true; version: string }
          >(
            "list_clip_feedback",
            {
              project_id: projectId,
              offset,
              limit: 200,
              ...(offset === 0 && supportsCompactReads() && { if_version: version }),
            },
            AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
          );
          if (controller.signal.aborted || "unchanged" in page) return;
          if (offset === 0) nextVersion = page.version ?? "";
          for (const item of page.items)
            if (!items.has(item.id)) items.set(item.id, item);
          if (offset + page.items.length >= page.total || !page.items.length)
            break;
        }
        // Advance the token only once every page belongs to a completed read.
        if (!controller.signal.aborted) {
          version = nextVersion;
          setSnapshot({ projectId, items: [...items.values()], error: false });
        }
      } catch {
        if (!controller.signal.aborted) {
          version = "";
          setSnapshot((previous) => ({
            projectId,
            items: previous?.projectId === projectId ? previous.items : [],
            error: true,
          }));
        }
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(read, 4000);
      }
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      reader?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [projectId, refresh]);
  return snapshot?.projectId === projectId ? snapshot : undefined;
}

export function AgentQueue({
  queue,
  names,
  onSelect,
  onSetup,
}: {
  queue: ReturnType<typeof useProjectFeedback>;
  names: Record<string, { name: string; engine: string }>;
  onSetup: () => void;
  onSelect: (item: ClipFeedback) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const items = queue?.items ?? [];
  const pending = items.filter((item) => item.status === "pending").length;
  const claimed = items.filter((item) => item.status === "claimed").length;
  return (
    <div
      className="agent-queue"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !panel.current?.matches(":popover-open"))
          return;
        event.preventDefault();
        event.stopPropagation();
        panel.current?.hidePopover();
        trigger.current?.focus();
      }}
    >
      <Button
        type="button"
        ref={trigger}
        popoverTarget="project-feedback"
        className="agent-trigger"
      >
        <MessageSquare size={13} /> Agent ·{" "}
        {queue?.error
          ? "读取失败"
          : !queue
            ? "—"
            : `${pending} 等待 · ${claimed} 处理中`}
        {items.some((item) => item.status === "pending" && item.delivered_at) &&
          " · 已送达"}
      </Button>
      <div
        id="project-feedback"
        ref={panel}
        popover="auto"
        className="agent-popover"
        aria-label="项目反馈"
      >
        <h2>项目反馈</h2>
        {queue?.error && <p role="status">队列读取失败，正在重试。</p>}
        {!items.length && !queue?.error && (
          <p>{queue ? "暂无反馈" : "暂无队列数据。"}</p>
        )}
        {(["处理中", "等待", "最近完成"] as const).map((group) => {
          const rows = items.filter(
            (item) =>
              (item.status === "claimed"
                ? "处理中"
                : item.status === "pending"
                  ? "等待"
                  : "最近完成") === group,
          );
          if (!rows.length) return null;
          return (
            <section key={group}>
              <h3>
                {group} <small>{rows.length}</small>
              </h3>
              <ol>
                {(group === "最近完成" ? rows.slice(0, 20) : rows).map(
                  (item) => {
                    const clip = names[item.clip_id];
                    return (
                      <li key={item.id}>
                        <Button
                          onClick={() => {
                            panel.current?.hidePopover();
                            onSelect(item);
                          }}
                        >
                          <strong
                            className={
                              "engine-chip engine-" +
                              (clip?.engine ?? "unknown")
                            }
                          >
                            {clip?.name ?? "作品 " + item.work.id.slice(0, 8)}
                          </strong>
                          <span className={"state-chip status-" + item.status}>
                            {labels[item.status]}
                            {item.delivered_at && " · 已送达"}
                          </span>
                          <span className="feedback-excerpt">
                            {item.message}
                          </span>
                          {item.note && <small>Agent · {item.note}</small>}
                          <time dateTime={item.updated_at}>
                            {relativeTime(item.updated_at)}
                          </time>
                        </Button>
                      </li>
                    );
                  },
                )}
              </ol>
            </section>
          );
        })}
        <Button
          className="queue-setup"
          onClick={() => {
            panel.current?.hidePopover();
            onSetup();
          }}
        >
          MCP 接口与连接设置
        </Button>
      </div>
    </div>
  );
}

/** Chinese relative label shared by the queue and clip inspector history. */
export function relativeTime(timestamp: string) {
  const minutes = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(timestamp)) / 60000),
  );
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + " 分钟前";
  if (minutes < 1440) return Math.floor(minutes / 60) + " 小时前";
  return Math.floor(minutes / 1440) + " 天前";
}
