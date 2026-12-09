import { useEffect, useRef, useState } from "react";
import { call } from "./api";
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
      for (let offset = 0; ; offset += 200) {
        const page = await call<{ items: SceneRecord[]; total: number }>(
          "list_motion_scenes",
          { project_id: project, limit: 200, offset },
          signal,
        );
        for (const record of page.items)
          records.set(record.id, {
            ...record,
            ...cache.current.get(record.revision_id),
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
      // Engine and authored duration belong to an immutable revision. A missing
      // metadata read leaves the work selectable and retries on the next refresh.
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
  const refresh = () => setEpoch((n) => n + 1);
  return state.project === project
    ? { ...state, refresh }
    : { items: [], loading: true, error: "", refresh };
}
