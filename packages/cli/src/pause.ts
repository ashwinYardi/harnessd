// `harnessd pause` and `harnessd resume`: the global kill switch (D-014). See docs/LOOP.md.
//
// The flag file is written first, so it applies even with no daemon running. Then the
// running daemon, if daemon.json names one, is told over HTTP so the effect is immediate.
import {
  createFilePauseStore,
  defaultGlobalDir,
  type PauseResult,
  pauseStatePath,
} from "@harnessd/daemon";
import { createDaemonClient, DaemonError } from "./daemon-client.ts";

export const PAUSE_USAGE = "Usage: harnessd pause [--reason <text>]";
export const RESUME_USAGE = "Usage: harnessd resume";

export interface PauseIO {
  out: (line: string) => void;
  err: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
}

/** Parses `pause` arguments; a string is a usage error. */
export function parsePauseArgs(args: readonly string[]): { reason?: string } | string {
  if (args.length === 0) return {};
  if (args[0] !== "--reason") return `unexpected argument "${args[0]}"`;
  const reason = args[1];
  if (reason === undefined || reason.trim() === "") return "--reason: expected text";
  if (args.length > 2) return `unexpected argument "${args[2]}"`;
  return { reason };
}

function runs(n: number): string {
  return n === 1 ? "1 run" : `${n} runs`;
}

/**
 * The warning text each command has always printed (D-014): the base url and how it
 * answered, never the endpoint path. Built from the client's fields, not its message.
 */
function whyText(error: DaemonError): string {
  if (error.status === undefined) {
    return `${error.url} did not answer: ${reasonOf(error.cause)}`;
  }
  return `${error.url} answered ${error.status}`;
}

/** The reason any rejection carries; a test double may throw a string or null. */
function reasonOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  const message = (cause as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" ? message : String(cause);
}

export async function runPause(args: readonly string[], io: PauseIO): Promise<number> {
  const parsed = parsePauseArgs(args);
  if (typeof parsed === "string") {
    io.err(`harnessd pause: ${parsed}`);
    io.err(PAUSE_USAGE);
    return 2;
  }
  const globalDir = defaultGlobalDir(io.env);
  try {
    await createFilePauseStore(globalDir).pause(parsed.reason);
  } catch (error) {
    io.err(
      `harnessd pause: could not write ${pauseStatePath(globalDir)}: ${(error as Error).message}`,
    );
    return 1;
  }
  const client = createDaemonClient(globalDir, { ...(io.fetch ? { fetch: io.fetch } : {}) });
  let body: unknown;
  try {
    body = await client.post("/api/pause", parsed);
  } catch (error) {
    if (!(error instanceof DaemonError)) throw error;
    io.out(`Paused. Could not tell the daemon (${whyText(error)}); it stops its runs within 10 s.`);
    return 0;
  }
  if (body === undefined) {
    io.out("Paused. No daemon running; the flag applies at the next start.");
  } else {
    const cancelled = (body as Partial<PauseResult> | undefined)?.cancelled ?? 0;
    io.out(`Paused. ${runs(cancelled)} cancelled; worktrees kept.`);
  }
  return 0;
}

export async function runResume(args: readonly string[], io: PauseIO): Promise<number> {
  if (args.length > 0) {
    io.err(`harnessd resume: unexpected argument "${args[0]}"`);
    io.err(RESUME_USAGE);
    return 2;
  }
  const globalDir = defaultGlobalDir(io.env);
  try {
    await createFilePauseStore(globalDir).resume();
  } catch (error) {
    io.err(
      `harnessd resume: could not remove ${pauseStatePath(globalDir)}: ${(error as Error).message}`,
    );
    return 1;
  }
  const client = createDaemonClient(globalDir, { ...(io.fetch ? { fetch: io.fetch } : {}) });
  try {
    const body = await client.post("/api/resume", {});
    if (body === undefined) io.out("Resumed. No daemon running.");
    else io.out("Resumed.");
  } catch (error) {
    if (!(error instanceof DaemonError)) throw error;
    io.out(
      `Resumed. Could not tell the daemon (${whyText(error)}); it dispatches at its next tick.`,
    );
  }
  return 0;
}
