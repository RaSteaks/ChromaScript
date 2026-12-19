import { useEffect, useMemo, useRef, useState } from "react";
import { call, supportsCompactReads } from "./api";
import type { MotionSpec, SceneRecord } from "./types";

type Metadata = Pick<MotionSpec, "engine" | "frames">;
type Entry = SceneRecord & Partial<Metadata>;
export type MotionCatalog = {
  items: Entry[];
  error: string;
  loading: boolean;
  refresh: () => void;
};

/** The work table and media pool share the full inventory. The code picker retains its own page. */
export function useMotionCatalog(
  project: string,
  revision?: string,
): MotionCatalog {
  const [epoch, setEpoch] = useState(0);
  const [state, setState] = useState({
    project: "",
    items: [] as Entry[],
    error: "",
    loading: true,
  });
  const cache = useRef(new Map<string, Metadata>());
  useEffect(() => {
    if (!project) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setState((previous) => ({
      project,
      items: previous.project === project ? previous.items : [],
      error: "",
      loading: true,
    }));
    void (async () => {
      const records = new Map<string, Entry>();
      const includeMetadata = supportsCompactReads();
      for (let offset = 0; ; offset += 200) {
        const page = await call<{ items: Entry[]; total: number }>(
          "list_motion_scenes",
          {
            project_id: project,
            limit: 200,
            offset,
            ...(includeMetadata ? { include_metadata: true } : {}),
          },
          signal,
        );
        for (const record of page.items)
          records.set(record.id, {
            ...(!includeMetadata && cache.current.get(record.revision_id)),
            ...record,
          });
        if (!page.items.length || offset + page.items.length >= page.total)
          break;
      }
      if (signal.aborted) return;
      const publish = () =>
        setState({
          project,
          items: [...records.values()],
          error: "",
          loading: false,
        });
      publish();
      if (includeMetadata) return;
      // Older daemons only return pointers. Retain a bounded fallback for
      // those pages without fetching every full source graph on new services.
      const missing = [...records.values()].filter((record) => !record.engine);
      for (
        let first = 0;
        first < missing.length && !signal.aborted;
        first += 8
      ) {
        await Promise.allSettled(
          missing.slice(first, first + 8).map(async (record) => {
            const { scene } = await call<{ scene: MotionSpec }>(
              "get_motion_scene",
              { scene_id: record.id, revision_id: record.revision_id },
              signal,
            );
            if (signal.aborted) return;
            const metadata = { engine: scene.engine, frames: scene.frames };
            cache.current.set(record.revision_id, metadata);
            if (cache.current.size > 1024) {
              const oldest = cache.current.keys().next();
              if (!oldest.done) cache.current.delete(oldest.value);
            }
            records.set(record.id, { ...record, ...metadata });
          }),
        );
        if (!signal.aborted) publish();
      }
    })().catch((cause: unknown) => {
      if (!signal.aborted)
        setState((previous) => ({
          ...previous,
          loading: false,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
    });
    return () => controller.abort();
  }, [project, epoch, revision]);
  // Both the media pool and work picker read this object. Keep its identity
  // until a project switch or a real catalog update invalidates the inventory.
  return useMemo(() => {
    const refresh = () => setEpoch((n) => n + 1);
    return state.project === project
      ? { ...state, refresh }
      : { items: [], loading: true, error: "", refresh };
  }, [project, state]);
}
