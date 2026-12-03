// The status engine's checks (GET /api/status), shared by the sidebar count and Settings.
import type { Check } from "@harnessd/shared";
import { useCallback, useEffect, useState } from "react";
import { type Load, readStatus } from "../api.ts";
import { toast } from "../components/ui/toast.tsx";
import { isBlocking } from "../lib/checks.ts";
import { mergeChecks } from "../lib/secrets.ts";

/**
 * `read` swaps the route the checks come from (MET-410 review R1): Settings under a Project
 * reads its own scoped route, the shell keeps the daemon-wide one. The reader is stable per
 * mount; the callers that bind a Project key the component by it.
 */
export function useStatus(read: () => Promise<{ checks: Check[] }> = readStatus) {
  const [status, setStatus] = useState<Load<Check[]>>({ status: "loading" });
  const [checking, setChecking] = useState(false);
  /** Counts full runs of the checks; a per-card replace does not count (MET-33). */
  const [loads, setLoads] = useState(0);
  const load = useCallback(
    async (announce = false): Promise<boolean> => {
      setChecking(true);
      let ok = false;
      try {
        const { checks } = await read();
        setStatus({ status: "ready", data: checks });
        setLoads((n) => n + 1);
        ok = true;
        if (announce) {
          const bad = checks.filter(isBlocking).length;
          toast.add(
            bad === 0
              ? { type: "success", title: "All required checks pass" }
              : {
                  type: "warning",
                  title: `${bad} ${bad === 1 ? "check fails" : "checks fail"}`,
                  description: "Each card says how to fix it.",
                },
          );
        }
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        setStatus((s) => (s.status === "ready" ? s : { status: "error", error: text }));
        if (announce) toast.add({ type: "error", title: "Check failed", description: text });
      } finally {
        setChecking(false);
      }
      return ok;
    },
    [read],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const recheck = useCallback(() => load(true), [load]);
  const retry = useCallback(() => load(), [load]);
  /** Puts one connection's re-run checks in place, after a secret is saved (MET-33). */
  const replace = useCallback((prefix: string, fresh: Check[]) => {
    setStatus((s) =>
      s.status === "ready" ? { status: "ready", data: mergeChecks(s.data, prefix, fresh) } : s,
    );
  }, []);
  return { status, checking, recheck, retry, replace, loads };
}

export type Status = ReturnType<typeof useStatus>;
