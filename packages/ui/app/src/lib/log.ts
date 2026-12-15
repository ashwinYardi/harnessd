// The live log: lines arrive by stream and by refetch, so they are merged by sequence.
import type { AgentRole, LogLine, RoleKind } from "@harnessd/shared";
import { isCoordinator } from "./roles.ts";

/** Lines kept in the pane. */
export const LOG_CAP = 1000;

export function appendLines(
  current: readonly LogLine[],
  incoming: readonly LogLine[],
  cap = LOG_CAP,
): LogLine[] {
  const last = current.at(-1)?.seq ?? 0;
  const seen = new Set(current.map((l) => l.seq));
  const fresh = incoming.filter((l) => !seen.has(l.seq));
  if (fresh.length === 0) return [...current];
  const merged = fresh.every((l) => l.seq > last)
    ? [...current, ...fresh.sort((a, b) => a.seq - b.seq)]
    : [...current, ...fresh].sort((a, b) => a.seq - b.seq);
  return merged.slice(-cap);
}

/** True when the pane is scrolled to its end, within a few pixels. */
export function isAtBottom(el: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 8;
}

/**
 * The log tail: it follows the end, or it keeps the lines it had when the reader scrolled up.
 * Only a scroll freezes it; the pointer and focus do not.
 */
export type Tail = { frozen: null } | { frozen: readonly LogLine[] };

/** The tail follows the end. Jump to latest returns to this state. */
export const FOLLOW: Tail = { frozen: null };

/** The tail after a scroll: at the end it follows; above the end it keeps its lines. */
export function scrollTail(tail: Tail, atBottom: boolean, lines: readonly LogLine[]): Tail {
  if (atBottom) return tail.frozen ? FOLLOW : tail;
  return tail.frozen ? tail : { frozen: lines };
}

/** What the pane renders, and whether it follows the end. */
export function tailView(
  tail: Tail,
  lines: readonly LogLine[],
): { follow: boolean; lines: readonly LogLine[] } {
  return tail.frozen ? { follow: false, lines: tail.frozen } : { follow: true, lines };
}

/** The teammate a log line's source draws (MET-332): its name seeds the character. */
export interface LogCharacter {
  name: string;
  role: AgentRole;
  /** The role's kind (D-101): a role that is not a preset wears its kind's gel. */
  kind?: RoleKind;
}

/**
 * The character before a log line's source. 'loop' is the coordinator's work, so it shows
 * the coordinator; an agent name shows that teammate with its role from the loaded roster;
 * a source the roster does not name shows none, and the line keeps an empty slot.
 */
export function logCharacter(
  source: string,
  agents: ReadonlyArray<{ name: string; role: AgentRole; kind?: RoleKind | undefined }>,
): LogCharacter | undefined {
  if (source === "loop") {
    // The coordinator by kind (D-101); it always wears the coordinator look.
    const coordinator = agents.find((a) => isCoordinator(a));
    return { name: coordinator?.name ?? "coordinator", role: "coordinator" };
  }
  const agent = agents.find((a) => a.name === source);
  if (agent === undefined) return undefined;
  return {
    name: agent.name,
    role: agent.role,
    ...(agent.kind === undefined ? {} : { kind: agent.kind }),
  };
}

/** The Project a log line names with its "<name>: " prefix, or undefined for a global line. */
export function logProject(
  line: Pick<LogLine, "text">,
  names: readonly string[],
): string | undefined {
  // The longest name first, so "web-app: " never reads as a Project named "web".
  return [...names]
    .sort((a, b) => b.length - a.length)
    .find((name) => line.text.startsWith(`${name}: `));
}

/**
 * The lines Logs shows (MET-410). The log is global. With two or more Projects it shows the
 * selected Project's lines and the global lines by default; `all` shows every Project.
 */
export function projectLines<T extends Pick<LogLine, "text">>(
  lines: readonly T[],
  names: readonly string[],
  project: string | undefined,
  all: boolean,
): readonly T[] {
  if (all || project === undefined || names.length < 2) return lines;
  return lines.filter((line) => {
    const owner = logProject(line, names);
    return owner === undefined || owner === project;
  });
}
