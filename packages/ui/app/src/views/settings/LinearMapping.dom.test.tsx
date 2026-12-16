// Settings → Connections under a Project shows the adopted Linear mapping read-only (MET-461):
// the team, project, milestone, each harnessd state with its Linear state, the area labels
// and the adopted time; a not-adopted mapping points to the coordinator chat; a failed read
// offers Retry; Propose again calls the route by button or key R (never G then P or R, nor
// with a dialog open, review R1), a saved key reads the mapping again (review R2), and a 409 says the
// coordinator is busy. The daemon is stubbed with fixed JSON.

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { toast } from "../../components/ui/toast.tsx";
import type { Status } from "../../hooks/useStatus.ts";
import type { TaskSourceState } from "../../hooks/useTaskSource.ts";
import { selectProject } from "../../lib/projects.ts";
import type { LinearAdoption } from "../../setupApi.ts";
import { Connections } from "./Connections.tsx";
import { isProposeShortcut, LinearMapping, linearStateFor } from "./LinearMapping.tsx";

const ADOPTED: LinearAdoption = {
  team_id: "ENG",
  project: "Website",
  states: { ready: "Todo", needs_input: "Blocked" },
  area_labels: ["frontend", "backend"],
  adopted_at: "2026-12-01T09:30:00Z",
  adopted: true,
};

let adoption: LinearAdoption | "fail" | "none";
let propose: number;
let calls: string[];
let toasts: Array<{ title?: unknown; type?: string }>;
let offToast: () => void = () => undefined;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function fetchStub(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const path = url.replace(/^https?:\/\/[^/]+/, "");
  calls.push(`${init?.method ?? "GET"} ${path}`);
  if (path === "/api/projects/web/linear/adoption") {
    if (adoption === "fail") return json({ error: "internal", message: "daemon away" }, 502);
    if (adoption === "none") return json({ error: "not_found", message: "no mapping" }, 404);
    return json(adoption);
  }
  if (path === "/api/projects/web/linear/propose") {
    if (propose === 409) {
      return json({ error: "busy", message: "a chat turn runs" }, 409);
    }
    return json({ accepted: true }, 202);
  }
  if (path === "/api/projects/web/status") return json({ checks: [] });
  if (path === "/api/projects/web/task-source") {
    return json({ source: "linear", configured: "linear" });
  }
  if (path === "/api/secrets") return json({ secrets: [] });
  if (path === "/api/projects/web/secrets/linear.api_key") {
    adoption = { team_id: "ENG", adopted: false };
    return json({
      secret: {
        project: "web",
        id: "linear.api_key",
        set: true,
        source: "saved (Project)",
        stored: true,
      },
      checks: [],
    });
  }
  return json({});
}

let container: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  adoption = ADOPTED;
  propose = 202;
  calls = [];
  toasts = [];
  // The manager's listener hook is private (Base UI names it " subscribe").
  offToast = toast[" subscribe"]((event) => {
    if (event.action !== "add") return;
    const { title, type } = event.options as { title?: unknown; type?: string };
    toasts.push({ title, ...(type === undefined ? {} : { type }) });
  });
  vi.stubGlobal("fetch", vi.fn(fetchStub));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  offToast();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await act(async () => await Promise.resolve());
};

async function render() {
  await act(async () => root?.render(<LinearMapping project="web" />));
  await flush();
}

const text = () => container?.textContent ?? "";
const proposeButton = () =>
  [...(container?.querySelectorAll("button") ?? [])].find((b) =>
    b.textContent?.includes("Propose again"),
  );

test("an adopted mapping shows the team, project, states, labels and the adopted time", async () => {
  await render();
  expect(text()).toContain("ENG");
  expect(text()).toContain("Website");
  expect(text()).toMatch(/Milestone\s*None/);
  const rows = [...(container?.querySelectorAll("[data-state]") ?? [])].map((r) => [
    r.getAttribute("data-state"),
    r.querySelector("[data-slot=linear-state]")?.textContent,
  ]);
  expect(rows).toContainEqual(["ready", "Todo"]);
  expect(rows).toContainEqual(["needs_input", "Blocked"]);
  // A state the map does not set keeps harnessd's name.
  expect(rows).toContainEqual(["in_progress", "In Progress"]);
  expect(text()).toContain("frontend");
  expect(text()).toContain("backend");
  expect(container?.querySelector("time")?.getAttribute("datetime")).toBe(ADOPTED.adopted_at);
  expect(container?.querySelector("input, select, textarea")).toBeNull();
});

test("a mapping not yet adopted points to the coordinator chat", async () => {
  adoption = { team_id: "ENG", adopted: false };
  await render();
  expect(text()).toContain("Waiting for your confirmation in the coordinator chat");
  const link = container?.querySelector<HTMLAnchorElement>("a[href*='coordinator']");
  expect(link).not.toBeNull();
  expect(link?.getAttribute("href")).toContain("/p/web");
});

test("a failed read shows the error and Retry reads it again", async () => {
  adoption = "fail";
  await render();
  expect(text()).toContain("daemon away");
  adoption = ADOPTED;
  const retry = [...(container?.querySelectorAll("button") ?? [])].find((b) =>
    b.textContent?.includes("Retry"),
  );
  await act(async () => retry?.click());
  await flush();
  expect(text()).toContain("Website");
});

test("Propose again calls the route and shows a toast", async () => {
  await render();
  await act(async () => proposeButton()?.click());
  await flush();
  expect(calls).toContain("POST /api/projects/web/linear/propose");
  expect(toasts.some((t) => t.type === "success")).toBe(true);
});

test("the R key runs Propose again, but not while typing", async () => {
  await render();
  const input = document.createElement("input");
  document.body.append(input);
  input.focus();
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
  });
  expect(calls).not.toContain("POST /api/projects/web/linear/propose");
  input.remove();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
  });
  await flush();
  expect(calls).toContain("POST /api/projects/web/linear/propose");
});

test("a 409 says the coordinator is busy", async () => {
  propose = 409;
  await render();
  await act(async () => proposeButton()?.click());
  await flush();
  expect(text()).toContain("The coordinator is busy; try again when its turn ends");
});

test("linearStateFor gives the mapped name only when it differs from harnessd's", () => {
  expect(linearStateFor({ ready: "Todo" }, "ready")).toBe("Todo");
  expect(linearStateFor({ ready: "Ready" }, "ready")).toBeUndefined();
  expect(linearStateFor({}, "done")).toBeUndefined();
  expect(linearStateFor(undefined, "done")).toBeUndefined();
});

test("loading shows no Propose again; no mapping yet says what fills the card", async () => {
  let release: (r: Response) => void = () => undefined;
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>((resolve) => (release = resolve))),
  );
  await act(async () => root?.render(<LinearMapping project="web" />));
  expect(container?.querySelector('[data-slot="mapping-loading"]')).not.toBeNull();
  expect(proposeButton()).toBeUndefined();
  await act(async () => release(json({ error: "not_found", message: "no mapping" }, 404)));
  await flush();
  expect(text()).toContain("No Linear mapping yet");
  expect(proposeButton()).toBeUndefined();
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
  });
  expect(calls).not.toContain("POST /api/projects/web/linear/propose");
});

/** One keydown on the document, as a person types it; it bubbles to the window. */
async function press(key: string) {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await flush();
}
const proposals = () => calls.filter((c) => c === "POST /api/projects/web/linear/propose");

test("G then P (the Project switcher) and G then R send no proposal", async () => {
  await render();
  await press("g");
  await press("p");
  await press("g");
  await press("r");
  expect(proposals()).toEqual([]);
});

test("the key does nothing while a dialog is open", async () => {
  await render();
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  await press("r");
  dialog.remove();
  expect(proposals()).toEqual([]);
  await press("r");
  expect(proposals()).toHaveLength(1);
});

test("isProposeShortcut follows the shell's rules", () => {
  const key = (k: string, extra: Partial<KeyboardEvent> = {}) => ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...extra,
  });
  const free = { prevKey: undefined, typing: false, overlayOpen: false };
  expect(isProposeShortcut(key("r"), free)).toBe(true);
  expect(isProposeShortcut(key("p"), free)).toBe(false);
  expect(isProposeShortcut(key("r"), { ...free, prevKey: "g" })).toBe(false);
  expect(isProposeShortcut(key("r"), { ...free, typing: true })).toBe(false);
  expect(isProposeShortcut(key("r"), { ...free, overlayOpen: true })).toBe(false);
  expect(isProposeShortcut(key("r", { metaKey: true }), free)).toBe(false);
  expect(isProposeShortcut(key("r", { defaultPrevented: true }), free)).toBe(false);
  expect(isProposeShortcut(key("r", { repeat: true }), free)).toBe(false);
});

test("saving the Project's key reads the mapping again and the card leaves its no-key state", async () => {
  adoption = "none";
  selectProject("web");
  // Settings reads the Project's checks and task source and hands them to the page (MET-1037).
  const status = {
    status: { status: "ready", data: [] },
    checking: false,
    loads: 1,
    recheck: async () => true,
    retry: async () => true,
    replace: () => {},
  } as unknown as Status;
  const taskSource = {
    source: "linear",
    loading: false,
    error: undefined,
    settling: false,
  } as unknown as TaskSourceState;
  await act(async () =>
    root?.render(
      <Connections
        scope={{ kind: "project", name: "web" }}
        status={status}
        taskSource={taskSource}
      />,
    ),
  );
  await flush();
  expect(text()).toContain("No Linear mapping yet");
  const reads = () => calls.filter((c) => c === "GET /api/projects/web/linear/adoption").length;
  const before = reads();
  const form = container?.querySelector<HTMLFormElement>("form");
  const input = form?.querySelector<HTMLInputElement>("input");
  expect(input).toBeTruthy();
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    set?.call(input, "lin_api_test");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => form?.requestSubmit());
  await flush();
  expect(calls).toContain("POST /api/projects/web/secrets/linear.api_key");
  expect(reads()).toBeGreaterThan(before);
  expect(text()).not.toContain("No Linear mapping yet");
  expect(text()).toContain("Waiting for your confirmation in the coordinator chat");
  expect(proposeButton()).toBeDefined();
  selectProject(undefined);
});

const NO_KEY = "no key is saved and LINEAR_API_KEY is not set";
const chatLink = () => container?.querySelector<HTMLAnchorElement>("a[href*='coordinator']");

test("with no key the card shows the daemon's reason and the fix, and Propose is disabled (MET-1085)", async () => {
  adoption = { team_id: "ENG", adopted: false, reason: NO_KEY, keyMissing: true };
  await render();
  expect(text()).toContain(NO_KEY);
  expect(text()).toContain("Save the Linear key on this page");
  expect(text()).not.toContain("Waiting for your confirmation");
  expect(chatLink()).toBeNull();
  expect(text()).toContain("No key");
  expect(proposeButton()).toBeDefined();
  expect(proposeButton()?.hasAttribute("aria-keyshortcuts")).toBe(false);
  expect(proposeButton()?.disabled).toBe(true);
  await act(async () => proposeButton()?.click());
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
  });
  await flush();
  expect(calls).not.toContain("POST /api/projects/web/linear/propose");
});

test("the ordinary not-adopted reason keeps the waiting line, the chat link and Propose (MET-1085)", async () => {
  adoption = { team_id: "ENG", adopted: false, reason: "Linear workspace not adopted yet" };
  await render();
  expect(text()).toContain("Waiting for your confirmation in the coordinator chat");
  expect(chatLink()).not.toBeNull();
  expect(proposeButton()?.disabled).toBe(false);
});

test("a rate-limit reason shows as the line and keeps the chat link (MET-1085)", async () => {
  const limited = "Linear limited until 2026-12-16T10:00:00.000Z";
  adoption = { team_id: "ENG", adopted: false, reason: limited };
  await render();
  expect(text()).toContain(limited);
  expect(text()).not.toContain("Waiting for your confirmation");
  expect(text()).not.toContain("Save the Linear key");
  expect(text()).toContain("Not checked");
  expect(chatLink()).not.toBeNull();
  expect(proposeButton()?.disabled).toBe(false);
});

test.each([
  ["an empty", ""],
  ["a whitespace-only", "   "],
])("%s project and milestone show None (MET-1085)", async (_, value) => {
  adoption = { ...ADOPTED, project: value, milestone: value };
  await render();
  expect(text()).toMatch(/Project\s*None/);
  expect(text()).toMatch(/Milestone\s*None/);
});
