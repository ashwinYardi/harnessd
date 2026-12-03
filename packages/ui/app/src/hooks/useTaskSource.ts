// The task source the daemon runs on (MET-393), and the selected Project's own (MET-410,
// review R1): with a Project selected the hook reads its scoped route, so the page can show
// the Project's source with its own loading, error and retry states. Undefined until the
// first read lands or fails, with `loading` true until then.
import { useCallback, useEffect, useRef, useState } from "react";
import { selectedProject } from "../lib/projects.ts";
import { readTaskSource, saveTaskSource, type TaskSource } from "../lib/task-source.ts";
import { readProjectTaskSource } from "../setupApi.ts";

/**
 * `onSaved` re-reads the checks and the loop and answers whether both landed. Until they do,
 * `settling` is true: Start stays off, because the old checks describe the old source.
 * `loading` stays true until the first read lands or fails, and `retry` runs the same read
 * again after a failure. The read carries the Project selected when it starts (review R1);
 * the component that switches Projects keys this hook's owner by the Project, which resets
 * the three states.
 */
export function useTaskSource(onSaved?: () => Promise<boolean>, enabled = true) {
  const [source, setSource] = useState<TaskSource | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [loading, setLoading] = useState(enabled);
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);
  const busy = useRef(false);
  const load = useCallback(async () => {
    // The read names the Project selected when it starts, never the mutable one a switch
    // moves while it is in flight.
    const at = selectedProject();
    const read = at === undefined ? readTaskSource() : readProjectTaskSource(at);
    return read.then(
      (v) => {
        setSource(v.source);
        setError(undefined);
        setLoading(false);
      },
      (e) => {
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      },
    );
  }, []);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setLoading(true);
    // The Project selected when the read starts owns its answer: a switch keys this hook's
    // owner, so the stale answer never lands in the new Project's page.
    const at = selectedProject();
    const read = at === undefined ? readTaskSource() : readProjectTaskSource(at);
    read.then(
      (v) => {
        if (!live) return;
        setSource(v.source);
        setError(undefined);
        setLoading(false);
      },
      (e) => {
        if (!live) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [enabled]);
  /** Runs the same read once more after a failure: clears the error and loads again. */
  const retry = useCallback(() => {
    setError(undefined);
    setLoading(true);
    void load();
  }, [load]);
  // Counts saves. A read that started before a newer save describes the old source, so its
  // answer never clears the settling guard or releases the newer save's hold.
  const gen = useRef(0);
  const save = useCallback(
    async (next: TaskSource) => {
      const v = await saveTaskSource(next);
      setSource(v.source);
      setError(undefined);
      if (!onSaved) return;
      const mine = ++gen.current;
      busy.current = true;
      setRefreshing(true);
      setStale(true);
      let landed = false;
      try {
        landed = await onSaved();
      } catch {
        // Stays stale: a later full read settles it (settle).
      }
      if (mine !== gen.current) return;
      if (landed) setStale(false);
      busy.current = false;
      setRefreshing(false);
    },
    [onSaved],
  );
  /**
   * A save whose refresh failed stays settling until a full read lands. `verify` reads what
   * is still missing (the loop) and answers whether it landed.
   */
  const settle = useCallback(async (verify: () => Promise<boolean>) => {
    if (busy.current) return;
    const mine = gen.current;
    busy.current = true;
    let landed = false;
    try {
      landed = await verify();
    } catch {
      // Still stale.
    }
    if (mine !== gen.current) return;
    if (landed) setStale(false);
    busy.current = false;
  }, []);
  return { source, error, loading, retry, save, settling: refreshing || stale, stale, settle };
}
export type TaskSourceState = ReturnType<typeof useTaskSource>;
