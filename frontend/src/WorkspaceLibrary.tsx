import { WorkThumbnails } from "./WorkThumbnails";
import type { MotionCatalog } from "./motionCatalog";
import { createPortal } from "react-dom";
import { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Code2, Copy, Plus, RefreshCw } from "lucide-react";
import { call } from "./api";
import { Button, Field, Notice } from "./components";
import type { MotionSpec, SceneRecord, Template } from "./types";

export type AuthoringEngine = "wgsl" | MotionSpec["engine"];
export type MotionTemplate = { id: string; name: string; spec: MotionSpec };

/** One library selects existing records without converting either revision format. */
export function WorkspaceLibrary({
  mode,
  body,
  onDuplicate,
  catalog,
  hidden,
  projectId,
  scenes,
  motionRecord,
  selected,
  busy,
  templates,
  motionTemplates,
  onRefresh,
  onSelect,
  onCreate,
}: {
  catalog: MotionCatalog;
  body: HTMLElement | null;
  onDuplicate: (
    record: SceneRecord,
    kind: "scene" | "motion_scene",
  ) => Promise<boolean>;
  mode: "library" | "picker";
  hidden: boolean;
  projectId: string;
  scenes: SceneRecord[];
  motionRecord: SceneRecord | null;
  selected: string;
  busy: boolean;
  templates: Template[];
  motionTemplates: MotionTemplate[];
  onRefresh: () => void;
  onSelect: (value: string) => void;
  onCreate: (engine: AuthoringEngine, template?: string) => void;
}) {
  const [engine, setEngine] = useState<AuthoringEngine>("wgsl");
  const [page, setPage] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [library, setLibrary] = useState<{
    project: string;
    items: SceneRecord[];
    total: number;
  }>({ project: "", items: [], total: 0 });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const revision = motionRecord?.revision_id;
  useEffect(() => {
    setPage(0);
  }, [projectId]);
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    // Selected off-page records stay pinned; late reads cannot relabel another project.
    void call<{ items: SceneRecord[]; total: number }>(
      "list_motion_scenes",
      {
        project_id: projectId,
        limit: 20,
        offset: page * 20,
      },
      controller.signal,
    )
      .then((reply) => {
        if (controller.signal.aborted) return;
        setLibrary({ ...reply, project: projectId });
        if (page > 0 && page * 20 >= reply.total)
          setPage(Math.max(0, Math.ceil(reply.total / 20) - 1));
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, page, refresh, revision]);
  const motions = library.project === projectId ? library.items : [];
  const pinned =
    motionRecord?.project_id === projectId &&
    !motions.some((s) => s.id === motionRecord.id)
      ? motionRecord
      : null;
  const [sort, setSort] = useState<{
    field: "name" | "updated_at";
    ascending: boolean;
  }>({ field: "updated_at", ascending: false });
  // The code picker shares this component with the work table. Playback
  // ticks need neither the table's full inventory nor its locale-aware sort.
  const rows = useMemo(() => {
    if (mode !== "library") return [];
    const names = sort.field === "name"
      ? new Intl.Collator("zh-CN", { numeric: true })
      : null;
    return [
      ...scenes.map((record) => ({
        record,
        value: "wgsl:" + record.id,
        engine: "wgsl",
      })),
      ...catalog.items.map((record) => ({
        record,
        value: "motion:" + record.id,
        engine: record.engine ?? "unknown",
      })),
    ].sort((a, b) => {
      const order = names
        ? names.compare(a.record.name, b.record.name)
        : Date.parse(a.record.updated_at) - Date.parse(b.record.updated_at);
      return sort.ascending ? order : -order;
    });
  }, [mode, scenes, catalog.items, sort]);
  const sortHeader = (field: typeof sort.field, label: string) => (
    <th
      scope="col"
      aria-sort={
        sort.field === field
          ? sort.ascending
            ? "ascending"
            : "descending"
          : undefined
      }
    >
      <Button
        onClick={() =>
          setSort({
            field,
            ascending:
              sort.field === field ? !sort.ascending : field === "name",
          })
        }
      >
        {label}
        {sort.field === field &&
          (sort.ascending ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
      </Button>
    </th>
  );
  const examples =
    engine === "wgsl"
      ? templates
      : motionTemplates.filter((t) => t.spec.engine === engine);
  return (
    <section
      className={"workspace-library " + mode}
      hidden={hidden}
      aria-label="项目与作品"
    >
      <div className="workspace-library-controls">
        <Field label="当前作品" id="workspace-scene">
          <select
            id="workspace-scene"
            value={selected}
            disabled={busy || !projectId}
            onChange={(e) => onSelect(e.target.value)}
          >
            <option value="" disabled>
              选择已有作品
            </option>
            <optgroup label="WGSL 场景">
              {scenes.map((s) => (
                <option key={s.id} value={`wgsl:${s.id}`}>
                  {s.name}
                </option>
              ))}
            </optgroup>
            <optgroup label="动画作品">
              {[...(pinned ? [pinned] : []), ...motions].map((s) => (
                <option key={s.id} value={`motion:${s.id}`}>
                  {s.name}
                </option>
              ))}
            </optgroup>
          </select>
        </Field>
        <Button
          disabled={busy || !projectId}
          aria-label="刷新作品列表"
          onClick={() => {
            setRefresh((n) => n + 1);
            onRefresh();
          }}
        >
          <RefreshCw size={15} />
        </Button>
        {mode === "library" && (
          <>
            <Field label="新建类型" id="workspace-engine">
              <select
                id="workspace-engine"
                value={engine}
                disabled={busy}
                onChange={(e) => setEngine(e.target.value as AuthoringEngine)}
              >
                <option value="wgsl">WGSL 着色器</option>
                <option value="three-float-v1">
                  Three.js · 浮点 HDR / SDR
                </option>
                <option value="remotion-sdr-v1">React · SDR 网页动画</option>
                <option value="python-float-v1">Python · numpy 浮点</option>
              </select>
            </Field>
            <Button
              className="primary"
              disabled={busy || !projectId}
              onClick={() => onCreate(engine)}
            >
              <Plus size={15} />
              新建作品
            </Button>
          </>
        )}
      </div>
      <div className="library-status" role="status">
        {loading
          ? "正在读取作品…"
          : projectId
            ? ""
            : "创建项目后，选择创作类型开始。"}
      </div>
      <Notice text={error} error />
      {library.project === projectId && library.total > 20 && (
        <div className="pagination">
          <Button
            disabled={busy || loading || page === 0}
            onClick={() => setPage((n) => n - 1)}
          >
            上一页动画
          </Button>
          <span>
            {page + 1} / {Math.ceil(library.total / 20)}
          </span>
          <Button
            disabled={busy || loading || (page + 1) * 20 >= library.total}
            onClick={() => setPage((n) => n + 1)}
          >
            下一页动画
          </Button>
        </div>
      )}
      {mode === "library" &&
        body &&
        createPortal(
          <div className="workspace-library table-content">
            <Notice text={catalog.error} error />
            <table className="work-browser" aria-label="作品列表">
              <thead>
                <tr>
                  <th scope="col">首帧</th>
                  {sortHeader("name", "名称")}
                  <th>引擎</th>
                  <th>修订</th>
                  {sortHeader("updated_at", "更新时间")}
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ record, value, engine }) => (
                  <tr
                    key={value}
                    data-current={selected === value}
                    tabIndex={0}
                    onDoubleClick={(e) => {
                      if (!busy && !(e.target as HTMLElement).closest("button"))
                        onSelect(value);
                    }}
                    onKeyDown={(e) => {
                      if (
                        !busy &&
                        e.key === "Enter" &&
                        e.target === e.currentTarget
                      ) {
                        e.preventDefault();
                        onSelect(value);
                      }
                    }}
                  >
                    <td>
                      <WorkThumbnails
                        work={{
                          kind: value.startsWith("wgsl:")
                            ? "scene"
                            : "motion_scene",
                          id: record.id,
                        }}
                        revision={record.revision_id}
                      />
                    </td>
                    <td>
                      <Button disabled={busy} onClick={() => onSelect(value)}>
                        {record.name}
                      </Button>
                    </td>
                    <td>
                      <span
                        className={
                          "engine-chip engine-" + (engine ?? "unknown")
                        }
                      >
                        {(
                          {
                            wgsl: "WGSL",
                            "remotion-sdr-v1": "React SDR",
                            "three-float-v1": "Three.js",
                            "python-float-v1": "Python",
                          } as Record<string, string>
                        )[engine] ?? "动画"}
                      </span>
                    </td>
                    <td className="mono">{record.revision_id.slice(0, 8)}</td>
                    <td>
                      <time dateTime={record.updated_at}>
                        {new Date(record.updated_at).toLocaleString("zh-CN", {
                          timeZone: "Asia/Taipei",
                          hour12: false,
                        })}
                      </time>
                    </td>
                    <td className="row-actions">
                      <Button
                        aria-label="打开代码"
                        disabled={busy}
                        onClick={() => onSelect(value)}
                      >
                        <Code2 size={15} />
                      </Button>
                      <Button
                        aria-label="复制为独立作品"
                        disabled={busy}
                        onClick={async () => {
                          if (
                            await onDuplicate(
                              record,
                              value.startsWith("wgsl:")
                                ? "scene"
                                : "motion_scene",
                            )
                          )
                            setRefresh((n) => n + 1);
                        }}
                      >
                        <Copy size={14} /> 复制为独立作品
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!rows.length &&
              projectId &&
              !catalog.loading &&
              !catalog.error && (
                <div className="library-empty">
                  项目中暂无作品。
                  <Button disabled={busy} onClick={() => onCreate(engine)}>
                    创建第一个作品
                  </Button>
                </div>
              )}
            <details className="technical-note">
              <summary>示例模板（可选）</summary>
              <div className="motion-template-actions">
                {examples.map((t) => (
                  <Button
                    key={t.id}
                    disabled={busy || !projectId}
                    onClick={() => onCreate(engine, t.id)}
                  >
                    新建{t.name}
                  </Button>
                ))}
                {!examples.length && <span>可以直接新建空白作品。</span>}
              </div>
            </details>
          </div>,
          body,
        )}
    </section>
  );
}
