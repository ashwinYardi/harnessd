// The Coordinator view (MET-313): the coordinator chat, filling the main pane. The same
// thread component also opens in the Board's detail pane; opening an issue's detail from
// the chat navigates there and replaces the panel.

import { memo } from "react";
import { CoordinatorThread } from "../components/coordinator-thread.tsx";
import type { ShellContext } from "../lib/route.ts";

/**
 * Memoized on the one shell prop it reads (MET-1025): the shell builds a new context object
 * on each of its renders, and none of those renders should reach a long thread.
 */
export const Coordinator = memo(
  function Coordinator({ setViewCommands }: ShellContext) {
    return (
      <section aria-label="Coordinator" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <CoordinatorThread setViewCommands={setViewCommands} variant="view" />
      </section>
    );
  },
  (before, after) => before.setViewCommands === after.setViewCommands,
);
