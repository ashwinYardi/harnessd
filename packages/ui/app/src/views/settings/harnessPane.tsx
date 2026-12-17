// The bridge from the Harnesses page to the shell's detail pane (MET-1093, D-090). The pane
// renders a slot by harness id; the page publishes each ready card's details after every
// render, so the open pane stays fresh with the page's state.
import type { SetupHarnessId } from "@harnessd/shared";
import { type ReactNode, useSyncExternalStore } from "react";
import { StateNote } from "../common.tsx";

const panes = new Map<SetupHarnessId, ReactNode>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Sets or clears the details for one harness. The page clears them when it unmounts. */
export function publishHarnessPane(id: SetupHarnessId, node: ReactNode | undefined): void {
  if (node === undefined) panes.delete(id);
  else panes.set(id, node);
  notify();
}

/** The published details for one harness, or undefined when the page has not loaded it. */
export function useHarnessPane(id: SetupHarnessId): ReactNode | undefined {
  return useSyncExternalStore(
    subscribe,
    () => panes.get(id),
    () => panes.get(id),
  );
}

/** The detail pane's slot for one harness: its details, or a quiet note before they load. */
export function HarnessPaneSlot({ id }: { id: SetupHarnessId }) {
  const node = useHarnessPane(id);
  if (node === undefined) {
    return <StateNote word="Not loaded">Open Settings → Harnesses to load this harness.</StateNote>;
  }
  return <>{node}</>;
}
