// The one harness hold store of the daemon (D-092, D-034). Projects share the harness
// accounts, so a limited run in any Project holds that harness for every Project. The
// file is `<globalDir>/state/holds.json`; each loop, the limit reader's answers and the
// hold end and Recheck routes change the same in-memory record.
import type { Dirent } from "node:fs";
import { readdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { HarnessId } from "@harnessd/shared";
import { writeJsonAtomic } from "../control/files.ts";
import { type HarnessHold, parseHolds } from "./state.ts";

/** The holds by harness id: active ones and ended ones kept for their backoff. */
export type Holds = Partial<Record<HarnessId, HarnessHold>>;

export interface HoldStore {
  /** The shared record, read once. Change it in place, then call `save`. */
  load(): Promise<Holds>;
  save(): Promise<void>;
  /**
   * Moves holds from an old loop.json `limits` key into the store and saves (D-092). Per
   * harness it keeps the latest end and the largest backoff step.
   */
  adopt(legacy: Holds): Promise<void>;
  /** A hold on `harness` ended: every listener hears it, so each loop clears its switches. */
  released(harness: HarnessId): void;
  /** Returns the unsubscribe. */
  onRelease(listener: (harness: HarnessId) => void): () => void;
}

export function holdsPath(globalDir: string): string {
  return join(globalDir, "state", "holds.json");
}

/** Two holds on one harness as one: the latest end, and the largest backoff step. */
export function mergeHold(a: HarnessHold | undefined, b: HarnessHold | undefined): HarnessHold {
  if (a === undefined) return b as HarnessHold;
  if (b === undefined) return a;
  const later = Date.parse(b.until) > Date.parse(a.until) ? b : a;
  const step = Math.max(a.backoffMs ?? 0, b.backoffMs ?? 0);
  const { backoffMs: _drop, ...rest } = later;
  return step > 0 ? { ...rest, backoffMs: step } : rest;
}

function createStore(io: {
  read(): Promise<Holds>;
  write(holds: Holds): Promise<void>;
}): HoldStore {
  let loaded: Promise<Holds> | undefined;
  let writing: Promise<void> = Promise.resolve();
  const listeners = new Set<(harness: HarnessId) => void>();
  const load = (): Promise<Holds> => {
    if (loaded === undefined) {
      const reading = io.read();
      loaded = reading;
      // Cache only a pending or a finished read. A failed read (EACCES, EIO) is forgotten, so
      // the next load reads holds.json again instead of failing for the life of the daemon.
      reading.catch(() => {
        if (loaded === reading) loaded = undefined;
      });
    }
    return loaded;
  };
  const save = async (): Promise<void> => {
    const holds = await load();
    // One write at a time, in call order, so an older write never lands last.
    writing = writing.catch(() => undefined).then(() => io.write(holds));
    return writing;
  };
  return {
    load,
    save,
    async adopt(legacy) {
      const entries = Object.entries(legacy) as Array<[HarnessId, HarnessHold]>;
      if (entries.length === 0) return;
      const holds = await load();
      for (const [harness, hold] of entries) holds[harness] = mergeHold(holds[harness], hold);
      await save();
    },
    released(harness) {
      for (const listener of listeners) listener(harness);
    },
    onRelease(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * The file store. A missing file is no holds. An unreadable one is moved aside to
 * `holds.json.corrupt-<ts>` and the store starts empty: the next limited run holds again.
 */
export function createFileHoldStore(globalDir: string): HoldStore {
  const file = holdsPath(globalDir);
  return createStore({
    async read() {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
      }
      try {
        const raw = JSON.parse(text) as { holds?: unknown } | null;
        if (typeof raw !== "object" || raw === null) throw new Error("not an object");
        return parseHolds(raw.holds);
      } catch {
        await rename(file, `${file}.corrupt-${Date.now()}`);
        return {};
      }
    },
    write: (holds) => writeJsonAtomic(file, { version: 1, holds }),
  });
}

/**
 * Every loop.json that may hold legacy holds (D-092): `<project>/state/loop.json` of each
 * folder under `<globalDir>/projects`, read from the folder list, not from the Project
 * configs, so a broken config.toml hides no hold. `repoDir` adds the repo-layer
 * `<repo>/.harnessd/state/loop.json` of a repo no Project lists.
 */
export async function legacyHoldFiles(globalDir: string, repoDir?: string): Promise<string[]> {
  const root = join(globalDir, "projects");
  let entries: Dirent[] = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  const files = entries
    .filter((ent) => ent.isDirectory() && !ent.name.startsWith("."))
    .map((ent) => join(root, ent.name, "state", "loop.json"))
    .sort();
  if (repoDir !== undefined) files.push(join(repoDir, ".harnessd", "state", "loop.json"));
  return files;
}

/**
 * The first-start import (D-092): moves the legacy `limits` holds of every given loop.json
 * into the store. It reads every file first and merges them all, with the holds the store
 * already has, per harness: the latest end and the largest backoff step. It saves the store
 * once, and only after that save empties the key in each file, so a failed save loses no
 * hold and throws: the caller must not dispatch until a retry succeeds. It is idempotent: a
 * second run finds empty keys and changes nothing. A missing or unparsable file is skipped;
 * the loop's own load handles it. Any other read error throws.
 */
export async function importLegacyHolds(store: HoldStore, files: readonly string[]): Promise<void> {
  const found: Array<{ file: string; raw: Record<string, unknown>; holds: Holds }> = [];
  for (const file of new Set(files)) {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const holds = parseHolds(record.limits);
    if (Object.keys(holds).length === 0) continue;
    found.push({ file, raw: record, holds });
  }
  if (found.length === 0) return;
  const merged: Holds = {};
  for (const { holds } of found) {
    for (const [harness, hold] of Object.entries(holds) as Array<[HarnessId, HarnessHold]>) {
      merged[harness] = mergeHold(merged[harness], hold);
    }
  }
  await store.adopt(merged);
  for (const { file, raw } of found) {
    await writeJsonAtomic(file, { ...raw, limits: {} });
  }
}

/** An in-memory store, for tests and a loop run with no global folder. */
export function createMemoryHoldStore(initial: Holds = {}): HoldStore {
  return createStore({ read: async () => initial, write: async () => undefined });
}
