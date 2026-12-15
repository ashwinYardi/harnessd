// The Add Project dialog (MET-411, D-091): the three steps, the D-091 name rule as the
// user types, one or more absolute repo paths with Add another, the task source choice
// with the write-only Linear key, each server error inline on its field, the saved state,
// the key-failed state that keeps the Project, and Start with its blockers. MET-1038: the
// Choose folder button opens the OS folder dialog through the daemon and fills its field.

import type { ProjectSummary } from "@harnessd/shared";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { expectReducedMotion } from "../../lib/motion-check.ts";
import { AddProjectDialog } from "./AddProjectDialog.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Each POST the dialog sent, in order. */
let posts: Array<{ url: string; body: unknown }>;
/** The answer each POST path returns; the default is 200 with an empty object. */
let answers: Record<string, { status: number; body: unknown }>;
/** The answer each GET path returns; the default is 200 with an empty object. */
let reads: Record<string, { status: number; body: unknown }>;

const fetchStub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (init?.method === "POST") {
    posts.push({
      url,
      body: typeof init.body !== "string" ? undefined : JSON.parse(init.body),
    });
    const hit = answers[url];
    if (hit) return json(hit.body, hit.status);
    // The happy paths, as the daemon answers them (docs/API.md "Add a Project").
    if (url === "/api/projects") return json(ADDED, 201);
    if (url.endsWith("/secrets/linear.api_key"))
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
    return json({ state: "running" });
  }
  const read = reads[url];
  if (read) return json(read.body, read.status);
  return json({});
};

const ADDED: ProjectSummary = {
  name: "web",
  repos: ["/work/web"],
  workingRepo: "/work/web",
  state: "setup",
};

let host: HTMLDivElement;
let root: Root;
let added: ProjectSummary | undefined;
let open: boolean;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  posts = [];
  answers = {};
  reads = {};
  added = undefined;
  open = true;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function Harness() {
  const [shown, setShown] = useState(true);
  open = shown;
  return (
    <AddProjectDialog
      onAdded={(project) => {
        added = project;
      }}
      onOpenChange={setShown}
      open={shown}
    />
  );
}

async function render(): Promise<void> {
  vi.stubGlobal("fetch", fetchStub);
  await act(async () => {
    root.render(<Harness />);
    await tick();
  });
}

const dialog = () => document.querySelector('[data-slot="add-dialog"]');
const step = () => dialog()?.getAttribute("data-step");
const phase = () => dialog()?.getAttribute("data-phase");
const field = <T extends HTMLElement = HTMLElement>(slot: string) =>
  document.querySelector<T>(`[data-slot="${slot}"]`);
const errors = () => [...document.querySelectorAll('[data-slot="add-error"]')];
const click = async (el: HTMLElement | null | undefined) => {
  await act(async () => {
    el?.click();
    await tick();
  });
};
const type = async (el: HTMLElement | null | undefined, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, text);
    el?.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
  });
};

/** Walks to the task source step with one repo. */
async function toStep3(name = "web", repo = "/work/web"): Promise<void> {
  await render();
  await type(field("add-name"), name);
  await click(field("add-next"));
  await type(field("add-repo"), repo);
  await click(field("add-next"));
}

test("step 1 asks for the name, shows the D-091 rule and checks it as the user types", async () => {
  await render();
  expect(step()).toBe("1");
  expect(field("add-name-rule")?.textContent).toContain("Lowercase letters, digits");
  expect(field<HTMLButtonElement>("add-next")?.disabled).toBe(true);
  await type(field("add-name"), "Web");
  expect(errors().map((e) => e.getAttribute("data-field"))).toEqual(["name"]);
  expect(errors()[0]?.textContent).toContain("lowercase");
  expect(field<HTMLButtonElement>("add-next")?.disabled).toBe(true);
  await type(field("add-name"), "web");
  expect(errors()).toHaveLength(0);
  expect(field<HTMLButtonElement>("add-next")?.disabled).toBe(false);
});

test("step 2 asks for the repos, Add another adds a field, and each path must be absolute", async () => {
  await toStep3();
  expect(step()).toBe("3");
  // Back keeps the values.
  await click(field("add-back"));
  expect(step()).toBe("2");
  expect(field<HTMLInputElement>("add-repo")?.value).toBe("/work/web");
  await click(field("add-repo-more"));
  expect(document.querySelectorAll('[data-slot="add-repo"]')).toHaveLength(2);
  // A relative path holds Continue with its own error.
  await type(field<HTMLInputElement>("add-repo") ?? null, "work/web");
  await click(field("add-next"));
  expect(step()).toBe("2");
  expect(errors()[0]?.textContent).toContain("absolute");
  // Step 2's Continue stays clickable: the click is what shows each path's error.
  expect(field<HTMLButtonElement>("add-next")?.disabled).toBe(false);
  await type(field<HTMLInputElement>("add-repo") ?? null, "/work/web");
  // The second field still owes its path; its own rule error holds.
  expect(errors().map((e) => e.getAttribute("data-field"))).toEqual(["repo-1"]);
  await type(
    document.querySelectorAll<HTMLInputElement>('input[data-slot="add-repo"]')[1],
    "/work/docs",
  );
  expect(errors()).toHaveLength(0);
  await click(field("add-next"));
  expect(step()).toBe("3");
});

test("step 3 asks for the task source; Linear asks for the write-only key, the team key and an optional project", async () => {
  await toStep3();
  // Real radio inputs under the two cards, so the arrows and space pick natively.
  const radioOf = (slot: string) => field(slot)?.querySelector<HTMLInputElement>("input");
  expect(radioOf("add-source-linear")?.checked).toBe(true);
  expect(radioOf("add-source-local")?.checked).toBe(false);
  expect(field("add-key")).not.toBeNull();
  expect(field<HTMLInputElement>("add-key")?.getAttribute("type")).toBe("password");
  expect(field("add-team")).not.toBeNull();
  expect(field("add-linear-project")).not.toBeNull();
  // Local tasks explain where tasks live and ask for nothing more.
  await click(field("add-source-local"));
  expect(radioOf("add-source-local")?.checked).toBe(true);
  expect(field("add-local-note")?.textContent).toContain(".harnessd/tasks/");
  expect(field("add-key")).toBeNull();
});

test("submit adds the Project, saves the key after it exists, and Start selects it", async () => {
  await toStep3();
  await type(field("add-key"), "lin_api_abc");
  await type(field("add-team"), "MET");
  await click(field("add-next"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(posts[0]?.url).toBe("/api/projects");
  expect(posts[0]?.body).toEqual({
    name: "web",
    repos: ["/work/web"],
    taskSource: "linear",
    linear: { teamId: "MET" },
  });
  // The key goes in only after the Project exists, and is never shown again.
  expect(posts[1]?.url).toBe("/api/projects/web/secrets/linear.api_key");
  expect(posts[1]?.body).toEqual({ value: "lin_api_abc" });
  // Write-only: once saved, the key field never shows again.
  expect(field("add-key")).toBeNull();
  expect(phase()).toBe("saved");
  expect(field("add-saved")?.textContent).toContain("web");
  answers["/api/projects/web/start"] = { status: 200, body: { state: "running" } };
  await click(field("add-start"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(posts[2]?.url).toBe("/api/projects/web/start");
  expect(added).toEqual(ADDED);
  expect(open).toBe(false);
});

test("each server error lands inline on its field, on the step that owns it", async () => {
  const cases: Array<{
    answer: { status: number; body: unknown };
    step: string;
    field: string;
    text: string;
  }> = [
    {
      answer: {
        status: 409,
        body: { error: "project_exists", message: 'harnessd already runs a Project named "web".' },
      },
      step: "1",
      field: "name",
      text: 'already runs a Project named "web"',
    },
    {
      answer: {
        status: 400,
        body: {
          error: "invalid_body",
          message:
            "name must use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit; send { ... }",
        },
      },
      step: "1",
      field: "name",
      text: "lowercase",
    },
  ];
  for (const one of cases) {
    answers["/api/projects"] = one.answer;
    await toStep3();
    await type(field("add-key"), "lin_api_abc");
    await type(field("add-team"), "MET");
    await click(field("add-next"));
    await act(async () => {
      await tick();
      await tick();
    });
    expect(step()).toBe(one.step);
    expect(errors().map((e) => e.getAttribute("data-field"))).toContain(one.field);
    expect(errors().find((e) => e.getAttribute("data-field") === one.field)?.textContent).toContain(
      one.text,
    );
    expect(phase()).toBe("idle");
    delete answers["/api/projects"];
  }
});

async function toStep3TwoRepos(): Promise<void> {
  await render();
  await type(field("add-name"), "web");
  await click(field("add-next"));
  await type(field("add-repo"), "/work/web");
  await click(field("add-repo-more"));
  const repos = [...document.querySelectorAll<HTMLInputElement>('input[data-slot="add-repo"]')];
  await type(repos[1], "/work/docs");
  await click(field("add-next"));
}

test("a repo error lands on the repo field the message names", async () => {
  await toStep3TwoRepos();
  answers["/api/projects"] = {
    status: 400,
    body: { error: "not_a_repo", message: "/work/docs is not a git work tree" },
  };
  await type(field("add-key"), "lin_api_abc");
  await type(field("add-team"), "MET");
  await click(field("add-next"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(step()).toBe("2");
  const repoErrors = errors().filter((e) => e.getAttribute("data-field")?.startsWith("repo-"));
  expect(repoErrors).toHaveLength(1);
  expect(repoErrors[0]?.getAttribute("data-field")).toBe("repo-1");
  expect(repoErrors[0]?.textContent).toContain("not a git work tree");
});

test("repo_in_project lands on the repo field the message names", async () => {
  await toStep3();
  answers["/api/projects"] = {
    status: 409,
    body: { error: "repo_in_project", message: "/work/web is already in Project api" },
  };
  await type(field("add-key"), "lin_api_abc");
  await type(field("add-team"), "MET");
  await click(field("add-next"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(step()).toBe("2");
  expect(errors()[0]?.getAttribute("data-field")).toBe("repo-0");
  expect(errors()[0]?.textContent).toContain("already in Project api");
});

test("a key save that fails keeps the Project and says so in one plain line", async () => {
  await toStep3();
  answers["/api/projects/web/secrets/linear.api_key"] = {
    status: 500,
    body: { message: "the secret store refused the write" },
  };
  await type(field("add-key"), "lin_api_abc");
  await type(field("add-team"), "MET");
  await click(field("add-next"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(phase()).toBe("key-failed");
  const line = field("add-key-failed");
  expect(line?.textContent).toContain("The Project is added");
  expect(line?.textContent).toContain("stays in setup");
  expect(line?.textContent).toContain("key");
  // The server's words end with a full stop, so the next sentence does not run into them.
  expect(line?.textContent).toContain("refused the write. It stays in setup");
  // The added Project's source and team no longer change: only the key stays editable.
  expect(field<HTMLInputElement>("add-team")?.disabled).toBe(true);
  expect(field<HTMLInputElement>("add-linear-project")?.disabled).toBe(true);
  expect(field<HTMLInputElement>("add-key")?.disabled).toBe(false);
  // Nothing rolled back: the add went through, and Start is still the way in.
  expect(posts[0]?.url).toBe("/api/projects");
  expect(posts).toHaveLength(2);
  expect(field("add-start")).not.toBeNull();
  // The key save is the way forward, so it leads the footer and Start steps back.
  expect(field("add-footer")?.contains(field("add-key-retry"))).toBe(true);
  expect(field("add-key-retry")?.getAttribute("data-variant")).toBe("default");
  expect(field("add-start")?.getAttribute("data-variant")).toBe("outline");
  // Start before the key is in: 409 setup_incomplete lists the key as the blocker.
  answers["/api/projects/web/start"] = {
    status: 409,
    body: { error: "setup_incomplete", message: "Fix these first: linear.key." },
  };
  await click(field("add-start"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(field("add-blockers")?.textContent).toContain("linear.key");
  delete answers["/api/projects/web/start"];
  // Saving the key again retries the same write-only route.
  delete answers["/api/projects/web/secrets/linear.api_key"];
  await click(field("add-key-retry"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(posts).toHaveLength(4);
  expect(posts[3]?.body).toEqual({ value: "lin_api_abc" });
  expect(phase()).toBe("saved");
  // The key is in, so the old blocker line goes.
  expect(field("add-blockers")).toBeNull();
});

test("Start with 409 setup_incomplete shows the blockers and keeps the dialog", async () => {
  await toStep3();
  await type(field("add-key"), "lin_api_abc");
  await type(field("add-team"), "MET");
  await click(field("add-next"));
  await act(async () => {
    await tick();
    await tick();
  });
  answers["/api/projects/web/start"] = {
    status: 409,
    body: { error: "setup_incomplete", message: "Fix these first: linear.key." },
  };
  await click(field("add-start"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(open).toBe(true);
  expect(added).toBeUndefined();
  expect(field("add-blockers")?.textContent).toContain("Fix these first: linear.key.");
});

test("Local tasks adds with no key and no Linear fields", async () => {
  await toStep3();
  await click(field("add-source-local"));
  await click(field("add-next"));
  await act(async () => {
    await tick();
    await tick();
  });
  expect(posts[0]?.body).toEqual({ name: "web", repos: ["/work/web"], taskSource: "markdown" });
  expect(posts).toHaveLength(1);
  expect(phase()).toBe("saved");
});

test("step 3 holds Continue until the Linear fields are whole", async () => {
  await toStep3();
  expect(field<HTMLButtonElement>("add-next")?.disabled).toBe(true);
  await type(field("add-key"), "lin_api_abc");
  expect(field<HTMLButtonElement>("add-next")?.disabled).toBe(true);
  await type(field("add-team"), "MET");
  expect(field<HTMLButtonElement>("add-next")?.disabled).toBe(false);
});

test("the keyboard follows the repo list: Add another focuses the new field", async () => {
  await render();
  await type(field("add-name"), "web");
  await click(field("add-next"));
  await type(field("add-repo"), "/work/web");
  await click(field("add-repo-more"));
  const fields = [...document.querySelectorAll<HTMLInputElement>('input[data-slot="add-repo"]')];
  expect(fields).toHaveLength(2);
  expect(document.activeElement).toBe(fields[1]);
  // Removing a field puts the keyboard on its neighbour, never on the page.
  const remove = document.querySelector<HTMLButtonElement>('button[aria-label="Remove repo 2"]');
  await click(remove);
  const after = [...document.querySelectorAll<HTMLInputElement>('input[data-slot="add-repo"]')];
  expect(after).toHaveLength(1);
  expect(document.activeElement).toBe(after[0]);
});

const FOLDER_DIALOG = "/api/system/folder-dialog";
const chooseButtons = () => [
  ...document.querySelectorAll<HTMLButtonElement>('button[data-slot="add-repo-choose"]'),
];

/** Walks to the repos step with the folder dialog supported or not. */
async function toRepos(supported: boolean): Promise<void> {
  reads[FOLDER_DIALOG] = { status: 200, body: { supported } };
  await render();
  await type(field("add-name"), "web");
  await click(field("add-next"));
}

test("Choose folder fills the field with the chosen folder and puts focus back on it", async () => {
  answers[FOLDER_DIALOG] = { status: 200, body: { path: "/work/web" } };
  await toRepos(true);
  const [choose] = chooseButtons();
  expect(choose?.textContent).toContain("Choose folder");
  // Each row's button has its own name, which starts with the visible text.
  expect(choose?.getAttribute("aria-label")).toBe("Choose folder for repo 1");
  await click(choose);
  expect(posts.at(-1)).toEqual({ url: FOLDER_DIALOG, body: {} });
  const input = field<HTMLInputElement>("add-repo");
  expect(input?.value).toBe("/work/web");
  expect(document.activeElement).toBe(input);
  expect(errors()).toHaveLength(0);
  expect(field("add-repo-note")?.textContent).toBe("Choose a folder or type an absolute path.");
});

test("a Cancel keeps the old value; a failure shows inline and keeps it too", async () => {
  answers[FOLDER_DIALOG] = { status: 200, body: { path: null } };
  await toRepos(true);
  await type(field("add-repo"), "/work/old");
  await click(chooseButtons()[0]);
  expect(field<HTMLInputElement>("add-repo")?.value).toBe("/work/old");
  expect(errors()).toHaveLength(0);
  answers[FOLDER_DIALOG] = {
    status: 502,
    body: { error: "folder_dialog_failed", message: "no user interaction allowed" },
  };
  await click(chooseButtons()[0]);
  expect(field<HTMLInputElement>("add-repo")?.value).toBe("/work/old");
  expect(errors()[0]?.textContent).toContain("no user interaction allowed");
  // Typing again clears the dialog's error.
  await type(field("add-repo"), "/work/new");
  expect(errors()).toHaveLength(0);
});

test("the button is hidden when the machine has no folder dialog, or the read fails", async () => {
  await toRepos(false);
  expect(chooseButtons()).toHaveLength(0);
  expect(field("add-repo")).not.toBeNull();
  act(() => root.unmount());
  root = createRoot(host);
  reads[FOLDER_DIALOG] = { status: 500, body: { error: "internal_error" } };
  await render();
  await type(field("add-name"), "web");
  await click(field("add-next"));
  expect(chooseButtons()).toHaveLength(0);
  expect(field("add-repo")).not.toBeNull();
});

test("the button is reachable by keyboard: Tab from the field lands on it, Enter opens it", async () => {
  answers[FOLDER_DIALOG] = { status: 200, body: { path: "/work/docs" } };
  await toRepos(true);
  const input = field<HTMLInputElement>("add-repo");
  const [choose] = chooseButtons();
  expect(choose?.tabIndex).toBe(0);
  // The button is the next focusable element after its field, in document order.
  const focusable = [
    ...(dialog()?.querySelectorAll<HTMLElement>("input, button:not([disabled])") ?? []),
  ];
  expect(focusable[focusable.indexOf(input as HTMLElement) + 1]).toBe(choose);
  choose?.focus();
  expect(document.activeElement).toBe(choose);
  // A native button turns Enter into a click.
  await click(choose);
  expect(field<HTMLInputElement>("add-repo")?.value).toBe("/work/docs");
  expect(document.activeElement).toBe(field("add-repo"));
});

test("a folder dialog that ends after the dialog closed never fills the next flow", async () => {
  let release: (answer: Response) => void = () => {};
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  reads[FOLDER_DIALOG] = { status: 200, body: { supported: true } };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "POST" && input === FOLDER_DIALOG ? late : fetchStub(input, init),
  );
  const show = async (shown: boolean) =>
    act(async () => {
      root.render(<AddProjectDialog onAdded={() => {}} onOpenChange={() => {}} open={shown} />);
      await tick();
    });
  await show(true);
  await type(field("add-name"), "web");
  await click(field("add-next"));
  await click(chooseButtons()[0]);
  expect(field("add-repo-choosing")?.textContent).toBe("The folder dialog is open.");
  expect(chooseButtons()[0]?.disabled).toBe(true);
  // Close and reopen: a fresh flow, then the old dialog answers.
  await show(false);
  await show(true);
  await type(field("add-name"), "web");
  await click(field("add-next"));
  await act(async () => {
    release(json({ path: "/work/stale" }));
    await tick();
  });
  expect(field<HTMLInputElement>("add-repo")?.value).toBe("");
  expect(chooseButtons()[0]?.disabled).toBe(false);
});

/** Renders the dialog with the folder dialog's POST held until `release` answers it. */
async function withHeldDialog(): Promise<(answer: Response) => Promise<void>> {
  let release: (answer: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  reads[FOLDER_DIALOG] = { status: 200, body: { supported: true } };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
    init?.method === "POST" && input === FOLDER_DIALOG ? held : fetchStub(input, init),
  );
  await act(async () => {
    root.render(<Harness />);
    await tick();
  });
  await type(field("add-name"), "web");
  await click(field("add-next"));
  return async (answer) => {
    await act(async () => {
      release(answer);
      await tick();
    });
  };
}

const repoInputs = () => [
  ...document.querySelectorAll<HTMLInputElement>('input[data-slot="add-repo"]'),
];

test("review R1: a removed row's late folder never fills the row added after it", async () => {
  const release = await withHeldDialog();
  await type(field("add-repo"), "/work/web");
  await click(field("add-repo-more"));
  // Open the dialog on the last extra row, remove that row, then add a new one.
  await click(chooseButtons()[1]);
  expect(
    document.querySelectorAll('[data-slot="add-repo-row"]')[1]?.getAttribute("aria-busy"),
  ).toBe("true");
  await click(document.querySelector<HTMLButtonElement>('button[aria-label="Remove repo 2"]'));
  await click(field("add-repo-more"));
  expect(repoInputs()).toHaveLength(2);
  await release(json({ path: "/work/stale" }));
  expect(repoInputs().map((input) => input.value)).toEqual(["/work/web", ""]);
});

test("review R1: Continue and Enter hold the step while the folder dialog is open", async () => {
  const release = await withHeldDialog();
  await type(field("add-repo"), "/work/web");
  await click(chooseButtons()[0]);
  const next = field<HTMLButtonElement>("add-next");
  expect(next?.disabled).toBe(true);
  // Enter in the form submits it; the open dialog still holds the step.
  await act(async () => {
    field<HTMLFormElement>("add-repo")?.closest("form")?.requestSubmit();
    await tick();
  });
  expect(step()).toBe("2");
  await release(json({ path: "/work/docs" }));
  expect(field<HTMLButtonElement>("add-next")?.disabled).toBe(false);
  expect(field<HTMLInputElement>("add-repo")?.value).toBe("/work/docs");
  await click(field("add-next"));
  expect(step()).toBe("3");
});

test("review R2: a folder dialog failure shows even under a path rule error", async () => {
  answers[FOLDER_DIALOG] = {
    status: 502,
    body: { error: "folder_dialog_failed", message: "no user interaction allowed" },
  };
  await toRepos(true);
  // Continue with an empty field shows the rule error.
  await click(field("add-next"));
  expect(errors().map((e) => e.getAttribute("data-field"))).toEqual(["repo-0"]);
  await click(chooseButtons()[0]);
  expect(errors().map((e) => e.getAttribute("data-field"))).toEqual(["repo-0", "repo-0-dialog"]);
  expect(errors()[1]?.textContent).toContain("no user interaction allowed");
  const input = field<HTMLInputElement>("add-repo");
  expect(input?.getAttribute("aria-describedby")?.split(" ")).toHaveLength(2);
  // An edit clears the dialog's failure.
  await type(input, "/work/web");
  expect(errors()).toHaveLength(0);
});

// --- MET-1069: reduced motion ---

test("reduced motion shows the dialog's end state at once: every motion is a token the rule stops", async () => {
  await render();
  // The popup and its backdrop: their open and close use the motion tokens only.
  const popup = dialog()?.closest('[data-slot="dialog-popup"]') ?? dialog();
  expectReducedMotion(popup, 5);
  const backdrop = document.querySelector('[data-slot="dialog-backdrop"]');
  if (backdrop !== null) expectReducedMotion(backdrop.parentElement, 1);
});
