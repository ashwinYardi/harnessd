// The daemon-wide scheduler (D-092): Project slots capped by `limits.max_projects`, and one
// run-slot counter capped by `limits.max_runs`. Each Project loop also keeps its own
// `max_parents` and `max_concurrent`; a start needs a slot in all of them.
//
// Pure and in memory: the loops report what they hold, and a restart starts from zero.

/** The two global caps, read at each call so a config reload applies at once. */
export interface SchedulerLimits {
  maxProjects: number;
  maxRuns: number;
}

/** One counted agent run. `release` is safe to call more than once. */
export interface RunLease {
  release(): void;
}

/** What a Project may do now. `line` is the wait line, once per change of the holder set. */
export type ProjectGate = { ok: true } | { ok: false; line: string | undefined };

/** One Project's view of the scheduler. */
export interface ProjectSlots {
  readonly name: string;
  /**
   * The earliest split record time of the Project's admitted in-flight parents, or undefined
   * when it has none (D-050, D-057). Building Projects hold the Project slots, oldest first.
   */
  setBuilding(since: string | undefined): void;
  /**
   * May the Project start work now? A Project that holds a slot may. `grill` is the start of
   * building: it takes a free Project slot when the Project holds none.
   */
  gate(grill: boolean): ProjectGate;
  /** Starts the Project's tick: drops its turn claim, so a Project with no work blocks no one. */
  beginTick(): void;
  /** A run slot when one is free and it is this Project's turn; else undefined. */
  acquire(): RunLease | undefined;
  /** Counts a run that started with no gate. It may go over the cap. */
  force(): RunLease;
}

export interface Scheduler {
  /** The handle of one Project; the same name gives the same handle. */
  project(name: string): ProjectSlots;
  /** Agent runs counted now, in every Project. */
  running(): number;
  /** The Projects that hold a Project slot, oldest first. */
  holders(): string[];
}

/**
 * The Projects in turn order: name order, starting after `last`, the Project that took the
 * last slot. `last` need not be in the list.
 */
export function turnOrder(names: readonly string[], last: string | undefined): string[] {
  const sorted = [...new Set(names)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (last === undefined) return sorted;
  const after = sorted.findIndex((name) => name > last);
  if (after === -1) return sorted;
  return [...sorted.slice(after), ...sorted.slice(0, after)];
}

export function createScheduler(options: {
  limits: () => SchedulerLimits;
  /** Default: the system clock. A grill's claim is stamped with it. */
  now?: () => Date;
}): Scheduler {
  const now = options.now ?? (() => new Date());
  const handles = new Map<string, ProjectSlots>();
  /** Building Projects and the time they started building. */
  const building = new Map<string, string>();
  /** The holder set each waiting Project last logged. */
  const waitKeys = new Map<string, string>();
  /** Projects that asked for a run slot and did not get one. */
  const wanting = new Set<string>();
  /** The grant number of each Project's last run slot. */
  const lastGrant = new Map<string, number>();
  let grants = 0;
  let lastTaker: string | undefined;
  let running = 0;

  function holders(): string[] {
    const max = options.limits().maxProjects;
    return [...building.entries()]
      .sort(([an, at], [bn, bt]) => Date.parse(at) - Date.parse(bt) || (an < bn ? -1 : 1))
      .slice(0, max)
      .map(([name]) => name);
  }

  function lease(): RunLease {
    running++;
    let done = false;
    return {
      release() {
        if (done) return;
        done = true;
        running--;
      },
    };
  }

  /**
   * The waiting Projects whose turn comes before `name`'s. A Project that took a slot less
   * recently goes first; among equals, name order after the last taker decides.
   */
  function ahead(name: string): string[] {
    const order = turnOrder([...wanting, name], lastTaker);
    const rank = (n: string) => lastGrant.get(n) ?? -1;
    const pos = (n: string) => order.indexOf(n);
    return order.filter(
      (other) =>
        other !== name &&
        (rank(other) < rank(name) || (rank(other) === rank(name) && pos(other) < pos(name))),
    );
  }

  function project(name: string): ProjectSlots {
    const known = handles.get(name);
    if (known !== undefined) return known;
    const handle: ProjectSlots = {
      name,
      setBuilding(since) {
        if (since === undefined) building.delete(name);
        else building.set(name, since);
      },
      gate(grill) {
        let held = holders();
        if (!held.includes(name) && grill && held.length < options.limits().maxProjects) {
          building.set(name, now().toISOString());
          held = holders();
        }
        if (held.includes(name)) {
          waitKeys.delete(name);
          return { ok: true };
        }
        // A Project with nothing in flight and no grill to start is idle, not waiting.
        if (!grill && !building.has(name)) return { ok: false, line: undefined };
        const key = held.join(",");
        if (waitKeys.get(name) === key) return { ok: false, line: undefined };
        waitKeys.set(name, key);
        const verb = held.length === 1 ? "is" : "are";
        return { ok: false, line: `${name} waits, ${held.join(", ")} ${verb} building` };
      },
      beginTick() {
        wanting.delete(name);
      },
      acquire() {
        const free = options.limits().maxRuns - running;
        if (free <= 0 || ahead(name).length >= free) {
          wanting.add(name);
          return undefined;
        }
        wanting.delete(name);
        lastTaker = name;
        lastGrant.set(name, ++grants);
        return lease();
      },
      force: lease,
    };
    handles.set(name, handle);
    return handle;
  }

  return { project, running: () => running, holders };
}
