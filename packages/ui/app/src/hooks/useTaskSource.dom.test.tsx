// useTaskSource (MET-393): an older recovery never settles a newer save.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type TaskSourceState, useTaskSource } from "./useTaskSource.ts";

let state: TaskSourceState | undefined;
let root: Root | undefined;
let container: HTMLDivElement | undefined;

function Probe({ onSaved }: { onSaved: () => Promise<boolean> }) {
  state = useTaskSource(onSaved);
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    const source = init?.method === "POST" ? JSON.parse(String(init.body)).source : "markdown";
    return new Response(JSON.stringify({ source, configured: source }), {
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  container?.remove();
  vi.unstubAllGlobals();
});

test("a recovery that started before a newer save cannot clear the stale flag", async () => {
  // The first save's refresh fails, the second save's refresh fails too.
  const onSaved = vi.fn(async () => false);
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    root?.render(<Probe onSaved={onSaved} />);
  });
  await act(async () => {
    await state?.save("markdown");
  });
  expect(state?.settling).toBe(true);

  // A recovery for the first save is still reading.
  let landOld: ((ok: boolean) => void) | undefined;
  let recovery: Promise<void> | undefined;
  await act(async () => {
    recovery = state?.settle(
      () =>
        new Promise<boolean>((resolve) => {
          landOld = resolve;
        }),
    );
  });

  // The owner switches source; that refresh fails as well.
  await act(async () => {
    await state?.save("linear");
  });
  expect(state?.settling).toBe(true);

  // The old recovery lands late with the previous source's data.
  await act(async () => {
    landOld?.(true);
    await recovery;
  });
  expect(state?.settling).toBe(true);
  expect(state?.stale).toBe(true);

  // A recovery for the newer save does settle it.
  await act(async () => {
    await state?.settle(async () => true);
  });
  expect(state?.settling).toBe(false);
});
