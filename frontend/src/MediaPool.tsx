import { useMemo, useState } from "react";
import { AudioLines, Clapperboard, RefreshCw } from "lucide-react";
import type { MotionCatalog } from "./motionCatalog";
import { Button, Notice } from "./components";
import { MEDIA_MIME, type MediaPayload } from "./SequenceTimeline";
import type { AudioAsset, WorkSummary } from "./sequence";
import type { SceneRecord } from "./types";

export type PoolItem = {
  key: string;
  media: MediaPayload;
  name: string;
  detail: string;
  length: string;
};

/**
 * Media pool: saved works (video sources) and project audio assets. Items drag
 * onto the timeline, or the selected item is edited in with "," (insert) and
 * "." (overwrite) at the playhead, mirroring Premiere/Resolve source patching.
 */
export function MediaPool({
  catalog,
  scenes,
  assets,
  works,
  selected,
  onSelect,
  onInsert,
  onOpen,
  onCreate,
  onRefresh,
}: {
  catalog: MotionCatalog;
  onRefresh: () => void;
  scenes: SceneRecord[];
  assets: AudioAsset[];
  works: Record<string, WorkSummary>;
  selected: PoolItem | null;
  onSelect: (item: PoolItem | null) => void;
  onInsert: (item: PoolItem, mode: "insert" | "overwrite") => void;
  onOpen: (item: PoolItem) => void;
  onCreate: () => void;
}) {
  const [filter, setFilter] = useState<"all" | "work" | "audio">("all");
  const [query, setQuery] = useState("");
  const items = useMemo<PoolItem[]>(() => {
    const all: PoolItem[] = [
      ...scenes.map((s) => ({
        key: `scene:${s.id}`,
        media: { type: "work", kind: "scene", id: s.id } as MediaPayload,
        name: s.name,
        detail: "WGSL",
        length: "默认 5 秒",
      })),
      ...catalog.items.map((s) => ({
        key: `motion_scene:${s.id}`,
        media: { type: "work", kind: "motion_scene", id: s.id } as MediaPayload,
        name: s.name,
        length: s.frames ? s.frames + " 帧" : "— 帧",
        detail:
          (
            {
              "remotion-sdr-v1": "React SDR",
              "three-float-v1": "Three.js",
              "python-float-v1": "Python",
            } as Record<string, string>
          )[s.engine ?? works["motion_scene:" + s.id]?.engine ?? "unknown"] ??
          "动画",
      })),
      ...assets.map((a) => ({
        key: `audio:${a.id}`,
        media: { type: "audio", asset_id: a.id } as MediaPayload,
        name: a.name ?? a.id,
        detail: "音频",
        length: `${a.duration_seconds.toFixed(2)} 秒`,
      })),
    ];
    const q = query.trim().toLowerCase();
    return all.filter(
      (i) =>
        (filter === "all" || i.media.type === filter) &&
        i.name.toLowerCase().includes(q),
    );
  }, [scenes, catalog.items, assets, query, filter, works]);

  return (
    <section className="media-pool" aria-label="媒体池">
      <div className="panel-bar">
        <h3>媒体池</h3>
        <Button aria-label="刷新媒体池" onClick={onRefresh}>
          <RefreshCw size={14} />
        </Button>
      </div>
      <input
        className="pool-search"
        type="search"
        placeholder="搜索作品与音频"
        aria-label="搜索媒体"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          if (
            selected &&
            !selected.name
              .toLowerCase()
              .includes(e.target.value.trim().toLowerCase())
          )
            onSelect(null);
        }}
      />
      <div className="pool-filters" role="group" aria-label="素材类型">
        {(
          [
            ["all", "全部"],
            ["work", "作品"],
            ["audio", "音频"],
          ] as const
        ).map(([type, label]) => (
          <Button
            key={type}
            aria-pressed={filter === type}
            aria-label={label + "素材"}
            onClick={() => {
              setFilter(type);
              if (type !== "all" && selected?.media.type !== type)
                onSelect(null);
            }}
          >
            {label}
          </Button>
        ))}
      </div>
      <Notice error text={catalog.error} />
      <ul className="pool-list" role="listbox" aria-label="素材">
        {items.map((item) => (
          <li
            key={item.key}
            role="option"
            tabIndex={0}
            aria-selected={selected?.key === item.key}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.setData(MEDIA_MIME, JSON.stringify(item.media));
              e.dataTransfer.effectAllowed = "copy";
              onSelect(item);
            }}
            onClick={() => onSelect(item)}
            onDoubleClick={() => item.media.type === "work" && onOpen(item)}
            // "," / "." are handled once by the editor's page-level shortcuts,
            // which act on the selected pool item; handling them here too would
            // edit the clip in twice.
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(item);
              }
            }}
          >
            {item.media.type === "work" ? (
              <Clapperboard size={14} />
            ) : (
              <AudioLines size={14} />
            )}
            <span className="pool-name">{item.name}</span>
            <span
              className={
                "pool-detail engine-chip engine-" +
                (item.media.type === "audio"
                  ? "audio"
                  : ((
                      {
                        WGSL: "wgsl",
                        "React SDR": "react",
                        "Three.js": "three",
                        Python: "python",
                      } as Record<string, string>
                    )[item.detail] ?? "unknown"))
              }
            >
              {item.detail}
            </span>
            <small className="pool-length mono">{item.length}</small>
          </li>
        ))}
      </ul>
      {!items.length && !catalog.error && !catalog.loading && (
        <p className="pool-empty">
          {query || filter !== "all"
            ? "没有匹配的素材。"
            : "媒体池为空。新建作品，或在声音页添加音频。"}
        </p>
      )}
      <div className="pool-actions">
        <Button
          disabled={!selected}
          onClick={() => selected && onInsert(selected, "insert")}
          title="插入到播放头（,）"
        >
          插入 <kbd>,</kbd>
        </Button>
        <Button
          disabled={!selected}
          onClick={() => selected && onInsert(selected, "overwrite")}
          title="覆盖到播放头（.）"
        >
          覆盖 <kbd>.</kbd>
        </Button>
        <Button onClick={onCreate}>新建作品</Button>
      </div>
    </section>
  );
}
