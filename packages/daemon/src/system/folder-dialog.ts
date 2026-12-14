// The OS folder dialog for Add Project (MET-1038, D-100). The daemon runs osascript's own
// Standard Additions `choose folder` with a fixed argv and no shell; it drives no other app.
// Only the chosen absolute path goes back: no listing and no other data. See docs/API.md.
import { spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { FolderDialogResult, FolderDialogSupport } from "@harnessd/shared";
import { killProcessTree, stopTrackingProcess, trackProcess } from "../adapters/process.ts";
import { HttpError, type Route } from "../server/router.ts";
import { emptyBody } from "../setup/routes.ts";
import { maskEnvSecrets } from "../status/status.ts";

export const OSASCRIPT_BIN = "/usr/bin/osascript";

/**
 * The fixed argv (D-026). Never add `tell application` or any other app target: that would
 * raise a macOS Automation prompt, which D-031 bans (D-100).
 */
export const FOLDER_DIALOG_ARGV: readonly string[] = [
  "-e",
  'POSIX path of (choose folder with prompt "Choose a repo folder")',
];

/** How long one dialog may stay open before the daemon closes it as a Cancel. */
export const FOLDER_DIALOG_LIMIT_MS = 10 * 60 * 1000;

/** Grace between SIGTERM and SIGKILL when the limit stops the dialog (D-048). */
const KILL_GRACE_MS = 2_000;

/** One dialog run's end. `code` is null when a signal stopped it. */
export interface FolderDialogRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs the dialog with this argv and limit. Tests inject a fake. */
export type FolderDialogRunner = (
  argv: readonly string[],
  limitMs: number,
) => Promise<FolderDialogRun>;

export interface FolderDialogOptions {
  /** Default: `spawnFolderDialog`, the real osascript. */
  runner?: FolderDialogRunner;
  /** Default: darwin with /usr/bin/osascript present (D-007). */
  supported?: () => Promise<boolean>;
  /** Env whose secret values are masked out of an error line. Default: process.env. */
  env?: NodeJS.ProcessEnv;
}

/** True on macOS when /usr/bin/osascript exists. Linux and Windows answer false. */
export async function folderDialogSupported(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    await access(OSASCRIPT_BIN, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawns `bin` with `argv`: no shell, stdin closed. At `limitMs` it stops the process tree
 * with `kill` (default killProcessTree) and reports `timedOut`.
 */
export function spawnFolderDialog(
  argv: readonly string[],
  limitMs: number,
  seams: { bin?: string; kill?: (pid: number) => Promise<void> } = {},
): Promise<FolderDialogRun> {
  const kill = seams.kill ?? ((pid: number) => killProcessTree(pid, KILL_GRACE_MS));
  return new Promise((resolve, reject) => {
    const child = spawn(seams.bin ?? OSASCRIPT_BIN, [...argv], {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    trackProcess(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) void kill(child.pid).catch(() => {});
    }, limitMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      stopTrackingProcess(child.pid);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      stopTrackingProcess(child.pid);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** The chosen path from osascript's stdout: newline trimmed, trailing `/` dropped except root. */
export function chosenPath(stdout: string): string | undefined {
  let path = stdout.replace(/\r?\n$/, "");
  while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  return path.length > 0 && isAbsolute(path) && !path.includes("\n") ? path : undefined;
}

function failed(message: string): HttpError {
  return new HttpError(502, "folder_dialog_failed", message);
}

/** GET and POST /api/system/folder-dialog. Daemon-wide; one dialog at a time. */
export function folderDialogRoutes(options: FolderDialogOptions = {}): Route[] {
  const runner = options.runner ?? ((argv, limitMs) => spawnFolderDialog(argv, limitMs));
  const supported = options.supported ?? folderDialogSupported;
  const env = options.env ?? process.env;
  let open = false;

  async function choose(body: unknown): Promise<FolderDialogResult> {
    emptyBody(body);
    if (!(await supported())) {
      throw new HttpError(409, "unsupported", "This machine has no folder dialog. Type the path.");
    }
    if (open) throw new HttpError(409, "busy", "A folder dialog is already open.");
    open = true;
    let run: FolderDialogRun;
    try {
      run = await runner(FOLDER_DIALOG_ARGV, FOLDER_DIALOG_LIMIT_MS);
    } catch {
      throw failed("The folder dialog could not start.");
    } finally {
      open = false;
    }
    if (run.timedOut) return { path: null };
    if (run.code === 0) {
      const path = chosenPath(run.stdout);
      if (path === undefined) throw failed("The folder dialog gave no absolute path.");
      return { path };
    }
    if (/-128\b/.test(run.stderr)) return { path: null };
    const line = run.stderr.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
    const masked = maskEnvSecrets(line.trim(), env).slice(0, 300);
    throw failed(masked.length > 0 ? masked : "The folder dialog failed.");
  }

  return [
    {
      method: "GET",
      path: "/api/system/folder-dialog",
      handler: async (): Promise<FolderDialogSupport> => ({ supported: await supported() }),
    },
    {
      method: "POST",
      path: "/api/system/folder-dialog",
      handler: ({ body }) => choose(body),
    },
  ];
}
