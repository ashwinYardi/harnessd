// The Coordinator view (MET-313): the coordinator chat, filling the main pane. The same
// thread component also opens in the Board's detail pane; opening an issue's detail from
// the chat navigates there and replaces the panel.

import { CoordinatorThread } from "../components/coordinator-thread.tsx";
import type { ShellContext } from "../lib/route.ts";

export function Coordinator({ setViewCommands }: ShellContext) {
  return (
    <section aria-label="Coordinator" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <CoordinatorThread setViewCommands={setViewCommands} variant="view" />
    </section>
  );
}
