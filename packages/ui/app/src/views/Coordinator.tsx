// The coordinator's view (MET-303): an empty state until the chat ships. Plain, on purpose —
// no illustration, no filler; the Board and the Logs are where the loop shows today.

import type { ShellContext } from "../lib/route.ts";
import { hrefFor } from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";

const link =
  "text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground";

export function Coordinator(_props: ShellContext) {
  return (
    <section aria-label="Coordinator" className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center">
        <p className="max-w-md text-pretty px-4 text-center text-muted-foreground text-sm">
          The coordinator chat is not built yet. Use the{" "}
          <a className={link} href={hrefFor({ view: "board" }, ROUTES)}>
            Board
          </a>{" "}
          and{" "}
          <a className={link} href={hrefFor({ view: "logs" }, ROUTES)}>
            Logs
          </a>{" "}
          to follow the loop.
        </p>
      </div>
    </section>
  );
}
