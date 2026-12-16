// Parent slots: which split parents hold a max_parents slot now (MET-1083, D-108).
// Pure: callers read in-flight parents and save the result. See docs/LOOP.md.
import { overlapEntries } from "./overlap.ts";

/** A set of files a parent holds, or `all` when an old split record has no `files` (D-096). */
export type CountedFiles = string[] | "all";

/** A parent in flight, with the split record time that orders the queue (D-050). */
export interface InFlightParent {
  id: string;
  key: string;
  at: string;
  /** True while Linear shows it in Needs input: it holds no slot and nothing of it starts. */
  needsInput: boolean;
  /**
   * The files this parent still holds: its live parts' planned files plus its shipped parts'
   * changed files, or `all` when an old split record has no `files` (D-096, fail closed).
   */
  files: CountedFiles;
  /** The build-time overlap that keeps it unadmitted, if any (D-096). */
  hold?: { with: string; files: string[] };
}

/** Why a split parent holds no slot now (D-108). */
export type ParentWait =
  | { kind: "needs_input" }
  | { kind: "overlap"; with: string; files: string[] }
  | { kind: "slot"; holders: string[] };

/** One slot decision: holders now, waits by parent id, new holders, and released holders. */
export interface SlotPlan {
  holders: InFlightParent[];
  waits: Map<string, ParentWait>;
  taken: InFlightParent[];
  released: Array<{ parent: InFlightParent; wait: ParentWait }>;
}

/** The files two counted sets share, or undefined when they share none (D-096). */
export function sharedFiles(a: CountedFiles, b: CountedFiles): string[] | undefined {
  if (a === "all" && b === "all") return ["*"];
  if (a === "all") return b.length > 0 ? [...b] : ["*"];
  if (b === "all") return a.length > 0 ? [...a] : ["*"];
  const shared = overlapEntries(a, b);
  return shared.length > 0 ? shared : undefined;
}

/** A file list as one line: the first sorted file, then how many more (D-108). */
export function fileList(files: readonly string[]): string {
  const sorted = [...files].sort();
  const first = sorted[0];
  if (first === undefined) return "";
  return sorted.length > 1 ? `${first} and ${sorted.length - 1} more` : first;
}

/**
 * Plans the parent slots for one tick (D-108): held parents keep their slot only when they can
 * run, and the oldest waiting parent takes a free slot. A holder is never preempted.
 */
export function planParentSlots(
  inFlight: readonly InFlightParent[],
  held: ReadonlySet<string>,
  limit: number,
): SlotPlan {
  const sorted = [...inFlight].sort(
    (a, b) => Date.parse(a.at) - Date.parse(b.at) || a.key.localeCompare(b.key),
  );
  const order = new Map(sorted.map((parent, position) => [parent.id, position]));
  const compare = (a: InFlightParent, b: InFlightParent): number =>
    (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);
  const holders: InFlightParent[] = [];
  const kept = new Set<string>();
  const waits = new Map<string, ParentWait>();
  const taken: InFlightParent[] = [];
  const released: SlotPlan["released"] = [];

  const blockerOf = (
    parent: InFlightParent,
    position: number,
    earlier: boolean,
  ): ParentWait | undefined => {
    if (parent.needsInput) return { kind: "needs_input" };
    if (
      parent.hold !== undefined &&
      sorted.some((other) => other.id !== parent.id && other.key === parent.hold?.with)
    ) {
      return { kind: "overlap", with: parent.hold.with, files: [...parent.hold.files] };
    }
    // A holder already passed the gate when it took its slot. In the keep pass a file overlap
    // can only come from a failed read (files "all"), so it never costs a holder its slot.
    if (!earlier) return undefined;
    const against: InFlightParent[] = [];
    const seen = new Set<string>([parent.id]);
    for (const holder of [...holders].sort(compare)) {
      if (seen.has(holder.id)) continue;
      seen.add(holder.id);
      against.push(holder);
    }
    if (earlier) {
      for (let i = 0; i < position; i++) {
        const previous = sorted[i];
        if (previous === undefined || seen.has(previous.id)) continue;
        seen.add(previous.id);
        against.push(previous);
      }
    }
    for (const other of against) {
      const files = sharedFiles(parent.files, other.files);
      if (files !== undefined) return { kind: "overlap", with: other.key, files };
    }
    return undefined;
  };

  // Keep pass: a held parent keeps its slot while it can run, under the limit. A holder is
  // never preempted by a candidate without a slot.
  for (const [position, parent] of sorted.entries()) {
    if (!held.has(parent.id)) continue;
    const blocker = blockerOf(parent, position, false);
    if (blocker === undefined && holders.length < limit) {
      holders.push(parent);
      kept.add(parent.id);
    } else {
      const wait: ParentWait = blocker ?? { kind: "slot", holders: [] };
      released.push({ parent, wait });
      waits.set(parent.id, wait);
    }
  }

  // Fill pass: each other parent waits for its blocker, takes a free slot, or waits for one.
  for (const [position, parent] of sorted.entries()) {
    if (held.has(parent.id) || kept.has(parent.id)) continue;
    const blocker = blockerOf(parent, position, true);
    if (blocker !== undefined) {
      waits.set(parent.id, blocker);
      continue;
    }
    if (holders.length < limit) {
      holders.push(parent);
      taken.push(parent);
    } else {
      waits.set(parent.id, { kind: "slot", holders: [] });
    }
  }

  holders.sort(compare);
  const keys = holders.map((holder) => holder.key);
  const withKeys = (wait: ParentWait): ParentWait =>
    wait.kind === "slot" ? { kind: "slot", holders: [...keys] } : wait;
  for (const [id, wait] of [...waits]) waits.set(id, withKeys(wait));
  for (let i = 0; i < released.length; i++) {
    const entry = released[i];
    if (entry !== undefined) released[i] = { parent: entry.parent, wait: withKeys(entry.wait) };
  }
  return { holders, waits, taken, released };
}
