// The task source the daemon runs on (MET-393). Undefined until the first read lands.
import { useCallback, useEffect, useRef, useState } from "react";
import { readTaskSource, saveTaskSource, type TaskSource } from "../lib/task-source.ts";

/**
 * `onSaved` re-reads the checks and the loop and answers whether both landed. Until they do,
 * `settling` is true: Start stays off, because the old checks describe the old source.
 */
export function useTaskSource(onSaved?: () => Promise<boolean>) {
  const [source, setSource] = useState<TaskSource | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);
  const busy = useRef(false);
  useEffect(() => {
    let live = true;
    readTaskSource().then(
      (v) => live && setSource(v.source),
      (e) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, []);
  const save = useCallback(
    async (next: TaskSource) => {
      const v = await saveTaskSource(next);
      setSource(v.source);
      setError(undefined);
      if (!onSaved) return;
      busy.current = true;
      setRefreshing(true);
      setStale(true);
      try {
        if (await onSaved()) setStale(false);
      } catch {
        // Stays stale: a later successful read of the checks clears it (clearStale).
      } finally {
        busy.current = false;
        setRefreshing(false);
      }
    },
    [onSaved],
  );
  /**
   * A save whose refresh failed stays settling until a full read lands. `verify` reads what
   * is still missing (the loop) and answers whether it landed.
   */
  const settle = useCallback(async (verify: () => Promise<boolean>) => {
    if (busy.current) return;
    busy.current = true;
    try {
      if (await verify()) setStale(false);
    } catch {
      // Still stale.
    } finally {
      busy.current = false;
    }
  }, []);
  return { source, error, save, settling: refreshing || stale, stale, settle };
}
export type TaskSourceState = ReturnType<typeof useTaskSource>;
