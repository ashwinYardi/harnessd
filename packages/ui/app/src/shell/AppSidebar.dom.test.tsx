import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { linearLimitText } from "../lib/limits.ts";
import { pauseView } from "../lib/pause.ts";
import { AppSidebar } from "./AppSidebar.tsx";
import type { ProjectSwitcherProps } from "./ProjectSwitcher.tsx";

const switcher = (over: Partial<ProjectSwitcherProps> = {}): ProjectSwitcherProps => ({
  projects: { status: "ready", data: [] },
  selected: undefined,
  repo: "a-repo-with-a-long-name",
  onSelect: () => {},
  onRetry: () => {},
  onAddProject: () => {},
  open: false,
  onOpenChange: () => {},
  ...over,
});

test("the rail names harnessd, the switcher holds the repo, and the current board has its go keys", () => {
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
      switcher={switcher({ repo })}
      loopState="running"
      blockers={0}
      pause={pauseView(undefined)}
      onTogglePause={() => {}}
      connection="live"
      fresh
      coordinator={undefined}
    />,
  );

  const brand = host.querySelector('[aria-label="harnessd"]');
  expect(brand?.querySelector("svg")?.classList.contains("size-7")).toBe(true);
  expect(brand?.querySelector(".tracking-tight")).toBeNull();
  // The switcher takes the repo name's place, at the top of the rail, above the views.
  const trigger = host.querySelector('[data-slot="project-switcher"]');
  expect(trigger?.getAttribute("title")).toBe(`${repo} (G then P)`);
  expect(trigger?.textContent).toContain(repo);
  const position = trigger?.compareDocumentPosition(host.querySelector("nav") as Node) ?? 0;
  expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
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
  expect(compactCount?.textContent).toBe("2 issues need you");
  expect(compactCount?.querySelector("[title]")?.getAttribute("title")).toBe("2 issues need you");
  expect(compactCount?.closest("[aria-hidden=true]")).toBeNull();
  expect(
    Array.from(active?.querySelectorAll('[data-slot="kbd"]') ?? [], (key) => key.textContent),
  ).toEqual(["G", "B"]);
});

test("each view link carries the selected Project's prefix (MET-410)", () => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <AppSidebar
      view="team"
      needsYou={0}
      running={0}
      failingChecks={0}
      onOpenPalette={() => {}}
      modKey="⌘"
      switcher={switcher({
        projects: {
          status: "ready",
          data: [{ name: "web", repos: ["/r/web"], workingRepo: "/r/web", state: "running" }],
        },
        selected: "web",
      })}
      loopState="running"
      blockers={0}
      pause={pauseView(undefined)}
      onTogglePause={() => {}}
      connection="live"
      fresh
      coordinator={undefined}
    />,
  );
  const links = Array.from(host.querySelectorAll("nav a"), (a) => a.getAttribute("href"));
  expect(links).toContain("#/p/web/board");
  expect(links).toContain("#/p/web/settings/connections");
  expect(links.every((href) => href?.startsWith("#/p/web/"))).toBe(true);
  // On the icon rail the switcher is the brand tile with the Project's first letter.
  expect(host.querySelector('[data-slot="project-tile"]')?.textContent).toBe("W");
});

const render = (over: Partial<Parameters<typeof AppSidebar>[0]> = {}) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <AppSidebar
      view="board"
      needsYou={0}
      running={0}
      failingChecks={0}
      onOpenPalette={() => {}}
      modKey="⌘"
      switcher={switcher()}
      loopState="running"
      blockers={0}
      pause={pauseView(undefined)}
      onTogglePause={() => {}}
      connection="live"
      fresh
      coordinator={undefined}
      {...over}
    />,
  );
  return host;
};

test("the loop panel shows the Linear limit as plain text, with no lamp of its own (MET-424)", () => {
  // The rail formats the gate itself on the page clock (MET-1025).
  const linear = { limitedUntil: new Date(Date.now() + 30 * 60_000).toISOString() };
  const text = linearLimitText(linear, new Date()) as string;
  const host = render({ linear });
  const line = host.querySelector('[data-slot="linear-limit"]');
  expect(line?.textContent).toBe(text);
  expect(line?.getAttribute("role")).toBe("status");
  // In the loop panel, after the loop lamp and its word.
  const lampWord = host.querySelector('[title^="Running"] > [aria-hidden="true"]')?.parentElement;
  expect(lampWord?.textContent).toBe("Running");
  const panel = line?.parentElement;
  expect(panel?.contains(lampWord as Node)).toBe(true);
  expect(
    (lampWord?.compareDocumentPosition(line as Node) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  // D-082: no second lamp, no shape, no cue red; the loop lamp stays the only state signal.
  expect(line?.children).toHaveLength(0);
  expect(line?.outerHTML).not.toMatch(/border-warning|rounded-full|\b(bg|text)-error/);
  expect(host.querySelectorAll('[data-slot="agent-state-lamp"]')).toHaveLength(0);
  // The icon rail hides the line visually and folds it into the loop lamp's title.
  const cls = line?.getAttribute("class") ?? "";
  expect(cls).toContain("sr-only");
  expect(cls).toContain("md:not-sr-only");
  expect(lampWord?.getAttribute("title")).toBe(`Running. ${text}`);
});

test("the loop panel says nothing of Linear while it is not limited (MET-424)", () => {
  const host = render();
  expect(host.querySelector('[data-slot="linear-limit"]')).toBeNull();
  expect(host.textContent).not.toContain("Linear limited");
});
