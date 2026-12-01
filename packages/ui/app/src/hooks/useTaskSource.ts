// The task source the daemon runs on (MET-393). Undefined until the first read lands.
import { useCallback, useEffect, useState } from "react";
import { readTaskSource, saveTaskSource, type TaskSource } from "../lib/task-source.ts";

export function useTaskSource(onSaved?: () => void) {
  const [source, setSource] = useState<TaskSource | undefined>();
  const [error, setError] = useState<string | undefined>();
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
      onSaved?.();
    },
    [onSaved],
  );
  return { source, error, save };
}
export type TaskSourceState = ReturnType<typeof useTaskSource>;
