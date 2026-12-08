// One clock for every elapsed time on the page, so they tick together (MET-1025). Only the
// leaves that show a time call useNow: the 1 s tick re-renders them and nothing above them,
// so an idle chat with a long thread does no work. The interval runs only while some
// component listens.
import { useSyncExternalStore } from "react";

const TICK_MS = 1000;

let current = new Date();
let timer: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    current = new Date();
    timer = setInterval(() => {
      current = new Date();
      for (const notify of listeners) notify();
    }, TICK_MS);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

// The snapshot changes only on a tick or a first subscribe, never on a read: a read that
// returned a fresh Date could differ between React's render and its consistency check, and
// a slow render would then loop. useSyncExternalStore checks again after it subscribes, so
// a late first reader still gets the fresh second the subscribe takes.
const snapshot = (): Date => current;
const still = (): (() => void) => () => {};

/**
 * The page's shared clock: a new Date once a second while the caller is mounted. Pass
 * `active` false while nothing on screen depends on the time, and the caller does not tick.
 */
export function useNow(active = true): Date {
  return useSyncExternalStore(active ? subscribe : still, snapshot, snapshot);
}

/** The first of `untils` still ahead of `now`, in ms: when a shell-level fact next changes. */
export function nextExpiry(untils: readonly string[], now: number): number | undefined {
  let next: number | undefined;
  for (const until of untils) {
    const at = Date.parse(until);
    if (Number.isFinite(at) && at > now && (next === undefined || at < next)) next = at;
  }
  return next;
}
