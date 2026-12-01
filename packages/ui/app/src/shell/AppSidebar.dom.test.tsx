import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { pauseView } from "../lib/pause.ts";
import { AppSidebar } from "./AppSidebar.tsx";

test("the rail names harnessd and its repo and marks the current board with its go keys", () => {
  const host = document.createElement("div");
  const repo = "a-repo-with-a-long-name";
  host.innerHTML = renderToStaticMarkup(
    <AppSidebar
      view="board"
      needsYou={0}
      running={0}
      failingChecks={0}
      onOpenPalette={() => {}}
      modKey="⌘"
      repo={repo}
      loopState="running"
      blockers={0}
      pause={pauseView(undefined)}
      onTogglePause={() => {}}
      connection="live"
      fresh
      coordinator={undefined}
    />,
  );

  const brand = host.querySelector(`[aria-label="harnessd · ${repo}"]`);
  expect(brand?.querySelector("svg")?.classList.contains("size-7")).toBe(true);
  expect(brand?.textContent).toContain("harnessd");
  expect(brand?.querySelector(`[title="${repo}"]`)?.textContent).toBe(repo);
  const active = host.querySelector('nav [aria-current="page"]');
  expect(active?.textContent).toContain("Board");
  expect(
    Array.from(active?.querySelectorAll('[data-slot="kbd"]') ?? [], (key) => key.textContent),
  ).toEqual(["G", "B"]);
});
