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
      needsYou={2}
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
  expect(brand?.querySelector(".tracking-tight")).toBeNull();
  expect(brand?.querySelector(`[title="${repo}"]`)?.textContent).toBe(repo);
  const active = host.querySelector('nav [aria-current="page"]');
  expect(active?.textContent).toContain("Board");
  // The current row (D-082): the raised fill and a 2 px lamp bar, no rail-only hairline.
  const row = active?.getAttribute("class") ?? "";
  expect(row).toContain("aria-[current=page]:bg-sidebar-row-active");
  expect(row).not.toMatch(/rail-(current|fg)/);
  const bars = host.querySelectorAll('nav [data-slot="sidebar-current-bar"]');
  expect(bars).toHaveLength(1);
  const bar = bars[0];
  expect(bar?.closest('[data-slot="sidebar-menu-item"]')?.contains(active)).toBe(true);
  expect(bar?.getAttribute("aria-hidden")).toBe("true");
  expect(bar?.getAttribute("class")).toContain("w-0.5");
  expect(bar?.getAttribute("class")).toContain("bg-(--lamp)");
  const compactCount = active?.querySelector(".max-md\\:absolute");
  expect(compactCount?.textContent).toBe("2 need you");
  expect(compactCount?.closest("[aria-hidden=true]")).toBeNull();
  expect(
    Array.from(active?.querySelectorAll('[data-slot="kbd"]') ?? [], (key) => key.textContent),
  ).toEqual(["G", "B"]);
});
