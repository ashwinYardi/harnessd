// The idle watchdog (D-095). A parent in flight with no run and no Linear state change for
// 30 minutes gets one chat message that names the latest log line's reason. It posts once,
// then again only after a new run or state change resets the marker. In memory only: a
// restart may post once more, like the D-050 wait-line dedup.
import type { Notice } from "./notifier.ts";

/** A parent with no run and no state change for this long is idle (D-095). Not a config key. */
export const IDLE_PARENT_MS = 30 * 60 * 1_000;

const NO_REASON = "no run and no state change for 30 min; no log line names a reason";

/** One parent in flight, with the parts (and QA) that count as its activity. */
export interface IdleParent {
  id: string;
  key: string;
  url?: string;
  /** The parent's Linear state, lower case. */
  state: string;
  /** The states of its parts and QA, lower case, in a stable order. */
  childStates: readonly string[];
  /** The Linear ids of its parts and QA, for run and pending-record activity checks. */
  childIds?: readonly string[];
  /** The keys of its parts and QA, for matching the log ring. */
  childKeys?: readonly string[];
}

export interface IdleWatchdogOptions {
  now: () => Date;
  /** Latest log line keyed to the parent or a part; undefined when none names a reason. */
  reasonFor: (parent: IdleParent) => string | undefined;
  /** True when a run is in flight for the parent or a part, or a pending record owns it. */
  busy: (parent: IdleParent) => boolean;
  /** The loop is running: not paused, not in setup, not waiting on a self-update. */
  running: () => boolean;
  notify: (notice: Notice) => Promise<void>;
  log?: (line: string) => void;
}

/** The per-parent marker: last activity, its state signature, and whether it was posted. */
export interface IdleMarker {
  since: number;
  signature: string;
  notified: boolean;
}

export interface IdleWatchdog {
  /** Runs on each tick with the parents in flight. Never throws. */
  check(parents: readonly IdleParent[]): Promise<void>;
  /** A run started for the parent or a part: reset the idle timer. */
  reset(parentId: string): void;
  /** The marker for tests. */
  marker(parentId: string): IdleMarker | undefined;
}

function signatureOf(parent: IdleParent): string {
  return [parent.state, ...parent.childStates].join("|");
}

/** True for a parent the watchdog never messages: it already got its Needs input message. */
function excluded(state: string): boolean {
  return (
    state === "needs input" || state === "done" || state === "canceled" || state === "cancelled"
  );
}

export function createIdleWatchdog(options: IdleWatchdogOptions): IdleWatchdog {
  const now = options.now;
  const markers = new Map<string, IdleMarker>();

  return {
    async check(parents) {
      if (!options.running()) return;
      const at = now().getTime();
      for (const parent of parents) {
        if (excluded(parent.state)) {
          markers.delete(parent.id);
          continue;
        }
        const signature = signatureOf(parent);
        const previous = markers.get(parent.id);
        // A new run or a Linear state change resets the timer and the one-message marker.
        if (previous === undefined || previous.signature !== signature || options.busy(parent)) {
          markers.set(parent.id, { since: at, signature, notified: false });
          continue;
        }
        if (previous.notified || at - previous.since < IDLE_PARENT_MS) continue;
        previous.notified = true;
        const reason = options.reasonFor(parent) ?? NO_REASON;
        try {
          await options.notify({
            kind: "needs_input",
            issue: {
              key: parent.key,
              ...(parent.url === undefined ? {} : { url: parent.url }),
              id: parent.id,
            },
            prs: [],
            reason,
            detail: `${parent.key} has run nothing and changed state nowhere for 30 min.`,
            nextStep: "Read the log line, then move it to Ready or fix what it names",
            source: "idle",
          });
          options.log?.(`${parent.key}: idle 30 min, one chat message sent`);
        } catch (error) {
          // The sink catches its own errors; this is the last guard for a custom notifier.
          options.log?.(
            `chat notice failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    },

    reset(parentId) {
      markers.delete(parentId);
    },

    marker(parentId) {
      return markers.get(parentId);
    },
  };
}
