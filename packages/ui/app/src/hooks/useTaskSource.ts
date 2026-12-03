// The task source the daemon runs on (MET-393). Undefined until the first read lands.
import { useCallback, useEffect, useRef, useState } from "react";
import { readTaskSource, saveTaskSource, type TaskSource } from "../lib/task-source.ts";

/**
 * `onSaved` re-reads the checks and the loop and answers whether both landed. Until they do,
 * `settling` is true: Start stays off, because the old checks describe the old source.
 */
export function useTaskSource(onSaved?: () => Promise<boolean>, enabled = true) {
  const [source, setSource] = useState<TaskSource | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);
  const busy = useRef(false);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    readTaskSource().then(
      (v) => live && setSource(v.source),
      (e) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [enabled]);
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
  return { source, error, save, settling: refreshing || stale, stale, settle };
}
export type TaskSourceState = ReturnType<typeof useTaskSource>;
