// All projects (MET-411, D-075): the Studio home's other view. One Needs you list across
// Projects — Needs input, Blocked issues and open questions, each tagged with its Project —
// and one In flight lane per Project with a Project name header. The data comes from GET
// /api/projects, then GET /api/projects/<name>/studio and /board for each Project, and the
// live updates from the unscoped GET /api/events, which with two or more Projects sends
// every Project event with its `project` field (docs/API.md "Project streams"). There is no
// aggregate route. Opening a row switches to its Project and opens it. Cue red marks only
// Needs you and Blocked, exactly as the single-Project home does.

import type {
  BoardSnapshot,
  CoordinatorItem,
  LogLine,
  LogSnapshot,
  ProjectSummary,
  StudioLane,
  StudioSnapshot,
} from "@harnessd/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Load } from "../../api.ts";
import { request } from "../../api.ts";
import type { ViewCommand } from "../../lib/commands.ts";
import { type Connection, connectEvents } from "../../lib/events.ts";
import {
  buildingLanes,
  carryMotion,
  cleanDaySentence,
  type LaneMotion,
  laneMotion,
  mergeNeedYouRows,
  needYouRows,
  oldestWait,
  openQuestions,
  parseWaitLine,
  type SlotDenial,
  slotDenials,
  slotWait,
  type TaggedNeedYouRow,
  tagNeedYouRows,
} from "../../lib/studio.ts";
import { LAMP_SHAPES } from "../../shell/lamps.ts";
import { FlightBody } from "./InFlight.tsx";
import {
  CleanDay,
  type NeedYouAction,
  NeedYouFault,
  NeedYouPanel,
  NeedYouSkeleton,
} from "./NeedYou.tsx";
import { PanelFault } from "./panel.tsx";

/** The failed board read's own message, for the fault line. */
function boardErrorOf(data: ProjectsData, name: string): string {
  const board = (data.get(name) ?? EMPTY).board;
  return board.status === "error" ? board.error : "the read failed";
}

/** One Project's reads: its board, its running order and its coordinator thread. */
interface ProjectData {
  board: Load<BoardSnapshot>;
  studio: Load<StudioSnapshot>;
  questions: CoordinatorItem[];
}

/**
 * Per-Project state lives in Maps, never in object literals: a Project may be named
 * `constructor` or `__proto__`, which an object would answer from its prototype.
 */
type ProjectsData = ReadonlyMap<string, ProjectData>;

/** A copy of the map with one Project's entry replaced. */
const withEntry = <V,>(
  now: ReadonlyMap<string, V>,
  name: string,
  value: V,
): ReadonlyMap<string, V> => new Map(now).set(name, value);

const EMPTY: ProjectData = {
  board: { status: "loading" },
  studio: { status: "loading" },
  questions: [],
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const NO_MOTION: LaneMotion = {
  grown: new Set(),
  advanced: new Set(),
  landed: new Set(),
  from: new Map(),
};

const withBoard = (now: ProjectsData, name: string, board: ProjectData["board"]): ProjectsData =>
  withEntry(now, name, { ...(now.get(name) ?? EMPTY), board });

const withStudio = (now: ProjectsData, name: string, studio: ProjectData["studio"]): ProjectsData =>
  withEntry(now, name, { ...(now.get(name) ?? EMPTY), studio });

const withQuestions = (
  now: ProjectsData,
  name: string,
  questions: CoordinatorItem[],
): ProjectsData => withEntry(now, name, { ...(now.get(name) ?? EMPTY), questions });

/** The thread's items, read first and kept by the stream, deduped by id. */
const mergeItems = (read: CoordinatorItem[], stream: CoordinatorItem[]): CoordinatorItem[] => {
  const seen = new Set<string>();
  const out: CoordinatorItem[] = [];
  for (const item of [...read, ...stream]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
};

/**
 * The reads and the unscoped stream. With one Project the stream names no Project, and
 * every event belongs to that Project; with two or more each Project event carries its
 * `project` field, and the view applies only the ones it shows.
 */
function useAllProjects(names: readonly string[]): {
  data: ProjectsData;
  motion: ReadonlyMap<string, LaneMotion>;
  /** Each Project's latest slot denial: the holders the scheduler named (D-092). */
  denials: ReadonlyMap<string, SlotDenial>;
  retry: (name: string) => void;
} {
  const [data, setData] = useState<ProjectsData>(() => new Map());
  const [motion, setMotion] = useState<ReadonlyMap<string, LaneMotion>>(() => new Map());
  // The scheduler's denial lines (D-092), from the global log read and its live lines.
  const [waitLines, setWaitLines] = useState<readonly LogLine[]>([]);
  const addWaitLines = (lines: readonly LogLine[]): void => {
    const waits = lines.filter((line) => parseWaitLine(line.text) !== undefined);
    if (waits.length === 0) return;
    setWaitLines((now) => {
      const seqs = new Set(now.map((line) => line.seq));
      return [...now, ...waits.filter((line) => !seqs.has(line.seq))];
    });
  };
  const addWaitLinesRef = useRef(addWaitLines);
  addWaitLinesRef.current = addWaitLines;
  const denials = useMemo(() => slotDenials(waitLines), [waitLines]);
  // The previous lanes and the marks still playing, per Project, as the home keeps them.
  const lanesRef = useRef<ReadonlyMap<string, readonly StudioLane[]>>(new Map());
  const marksRef = useRef<ReadonlyMap<string, LaneMotion>>(new Map());
  // The thread items each stream event has brought, per Project id.
  const streamItemsRef = useRef<ReadonlyMap<string, Map<string, CoordinatorItem>>>(new Map());
  const namesRef = useRef(names);
  namesRef.current = names;
  const retryRef = useRef<(name: string) => void>(() => undefined);

  const read = (name: string): void => {
    void request<BoardSnapshot>(`/api/projects/${encodeURIComponent(name)}/board`).then(
      (board) => {
        if (aliveRef.current)
          setData((now) => withBoard(now, name, { status: "ready", data: board }));
      },
      (e: unknown) => {
        if (aliveRef.current)
          setData((now) => withBoard(now, name, { status: "error", error: message(e) }));
      },
    );
    void request<StudioSnapshot>(`/api/projects/${encodeURIComponent(name)}/studio`).then(
      (studio) => {
        if (!aliveRef.current) return;
        setData((now) => withStudio(now, name, { status: "ready", data: studio }));
        // The first read shows with no motion; a live snapshot diffs against it.
        lanesRef.current = new Map(lanesRef.current).set(name, studio.lanes);
        marksRef.current = new Map(marksRef.current).set(name, NO_MOTION);
      },
      (e: unknown) => {
        if (aliveRef.current)
          setData((now) => withStudio(now, name, { status: "error", error: message(e) }));
      },
    );
    void request<{ items?: CoordinatorItem[] }>(
      `/api/projects/${encodeURIComponent(name)}/coordinator/messages`,
    ).then(
      (thread) => {
        if (!aliveRef.current) return;
        const stream = streamItemsRef.current.get(name);
        setData((now) =>
          withQuestions(now, name, mergeItems(thread.items ?? [], [...(stream?.values() ?? [])])),
        );
      },
      // A thread that will not read leaves the questions the stream has brought so far.
      () => undefined,
    );
  };
  const aliveRef = useRef(true);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the list's identity is its shape
  useEffect(() => {
    aliveRef.current = true;
    setData(new Map());
    setMotion(new Map());
    lanesRef.current = new Map();
    marksRef.current = new Map();
    streamItemsRef.current = new Map();
    for (const name of names) read(name);
    // The global log holds the scheduler's wait lines; a failed read shows no wait line.
    void request<LogSnapshot>("/api/logs").then(
      (logs) => {
        if (aliveRef.current) addWaitLinesRef.current(logs.lines);
      },
      () => undefined,
    );
    return () => {
      aliveRef.current = false;
    };
  }, [names.join("\u0000")]);

  useEffect(() => {
    // The view's own connection: the unscoped stream, beside the shell's Project stream.
    const client = connectEvents({ url: "/api/events" });
    // Each new connection sends its snapshots first: a studio event for a Project this
    // connection has not yet named is a connect snapshot, so it plays no motion
    // (motion.md). The set resets on each new connection.
    let connection: Connection | undefined;
    let seen: ReadonlySet<string> = new Set();
    let fresh = true;
    const offStatus = client.onStatus((status) => {
      fresh = status.fresh;
      if (status.connection !== connection) {
        connection = status.connection;
        if (connection === "live") seen = new Set();
      }
    });
    const which = (candidate: string | undefined): string | undefined =>
      candidate === undefined
        ? // With one Project the unscoped stream names no Project, and it is that Project.
          namesRef.current.length === 1
          ? namesRef.current[0]
          : undefined
        : namesRef.current.includes(candidate)
          ? candidate
          : undefined;
    const applyBoard = (payload: BoardSnapshot & { project?: string }): void => {
      const name = which(payload.project);
      if (name === undefined) return;
      setData((now) => withBoard(now, name, { status: "ready", data: payload }));
    };
    const applyStudio = (payload: StudioSnapshot & { project?: string }): void => {
      const name = which(payload.project);
      if (name === undefined) return;
      const settled = fresh && !seen.has(name);
      seen = new Set(seen).add(name);
      setData((now) => withStudio(now, name, { status: "ready", data: payload }));
      const before = lanesRef.current.get(name);
      lanesRef.current = new Map(lanesRef.current).set(name, payload.lanes);
      if (!settled) {
        marksRef.current = new Map(marksRef.current).set(name, NO_MOTION);
        setMotion((now) => withEntry(now, name, NO_MOTION));
        return;
      }
      // The marks survive a later snapshot while a lane holds its stop, its landing's
      // `from` included (MET-326 review R1).
      const marks = carryMotion(
        marksRef.current.get(name) ?? NO_MOTION,
        before,
        payload.lanes,
        laneMotion(before, payload.lanes),
      );
      marksRef.current = new Map(marksRef.current).set(name, marks);
      setMotion((now) => withEntry(now, name, marks));
    };
    const applyItem = (item: CoordinatorItem & { project?: string }): void => {
      const name = which(item.project);
      if (name === undefined) return;
      const own = new Map(streamItemsRef.current.get(name) ?? []);
      own.set(item.id, item);
      streamItemsRef.current = new Map(streamItemsRef.current).set(name, own);
      setData((now) =>
        withQuestions(now, name, mergeItems(now.get(name)?.questions ?? [], [...own.values()])),
      );
    };
    const off = [
      client.subscribe("board", applyBoard),
      client.subscribe("studio", applyStudio),
      client.subscribe("coordinator.question", applyItem),
      client.subscribe("coordinator.answer", applyItem),
      client.subscribe("log", (line: LogLine) => addWaitLinesRef.current([line])),
      // A replay gap asks for full reads: the same reads the view first made.
      client.subscribe("snapshot-required", () => {
        for (const name of namesRef.current) retryRef.current(name);
      }),
    ];
    return () => {
      for (const unsubscribe of off) unsubscribe();
      offStatus();
      client.close();
    };
  }, []);

  // A Retry reads one Project's board and running order again; the rest keep their data.
  retryRef.current = (name: string) => {
    void request<BoardSnapshot>(`/api/projects/${encodeURIComponent(name)}/board`).then(
      (board) => setData((now) => withBoard(now, name, { status: "ready", data: board })),
      (e: unknown) =>
        setData((now) => withBoard(now, name, { status: "error", error: message(e) })),
    );
    void request<StudioSnapshot>(`/api/projects/${encodeURIComponent(name)}/studio`).then(
      (studio) => {
        setData((now) => withStudio(now, name, { status: "ready", data: studio }));
        // A refill is a read, not a live diff: it shows with no motion, as the first read does.
        lanesRef.current = new Map(lanesRef.current).set(name, studio.lanes);
        marksRef.current = new Map(marksRef.current).set(name, NO_MOTION);
        setMotion((now) => withEntry(now, name, NO_MOTION));
      },
      (e: unknown) =>
        setData((now) => withStudio(now, name, { status: "error", error: message(e) })),
    );
  };

  return { data, motion, denials, retry: (name) => retryRef.current(name) };
}

export function AllProjects({
  projects,
  now,
  onOpenRow,
  setViewCommands,
  onNeedsYou,
}: {
  /** The Projects in name order, from GET /api/projects. */
  projects: readonly ProjectSummary[];
  now: Date;
  /** Opens a row in its own Project: the app switches and opens the issue. */
  onOpenRow: (row: TaggedNeedYouRow) => void;
  setViewCommands: ((commands: readonly ViewCommand[]) => void) | undefined;
  /** Gives the merged count to the header pill; undefined when the view leaves. */
  onNeedsYou?: ((count: number | undefined) => void) | undefined;
}) {
  const names = useMemo(() => projects.map((p) => p.name), [projects]);
  const { data, motion, denials, retry } = useAllProjects(names);

  const perProject = useMemo(
    () =>
      names.map((name) => {
        const one = data.get(name) ?? EMPTY;
        const issues = one.board.status === "ready" ? one.board.data.issues : undefined;
        const lanes = one.studio.status === "ready" ? one.studio.data.lanes : undefined;
        const questions = openQuestions(one.questions);
        const rows = issues === undefined ? undefined : needYouRows(issues, [], questions);
        return { name, one, issues, lanes, rows };
      }),
    [names, data],
  );

  // The one merged list: memoized, so a render that changed nothing else does not
  // re-register the palette's commands.
  const merged: TaggedNeedYouRow[] = useMemo(
    () => mergeNeedYouRows(perProject.map(({ name, rows }) => tagNeedYouRows(name, rows ?? []))),
    [perProject],
  );

  // The clean day's counts: today's merges and the lanes in flight across Projects.
  const day = now.toDateString();
  const mergedToday = perProject.reduce(
    (n, { one }) =>
      n +
      (one.studio.status === "ready"
        ? one.studio.data.merges.filter((m) => new Date(m.mergedAt).toDateString() === day).length
        : 0),
    0,
  );
  const laneCount = perProject.reduce(
    (n, { one }) =>
      n +
      (one.studio.status === "ready"
        ? one.studio.data.lanes.filter((lane) => lane.stop !== "merged").length
        : 0),
    0,
  );

  // The builders: the Projects that hold a slot with an in-flight parent (D-092).
  const builders = names.filter((name) => {
    const one = data.get(name);
    return (
      one !== undefined && one.studio.status === "ready" && buildingLanes(one.studio.data.lanes)
    );
  });
  const waitOf = (name: string, project: ProjectSummary): string | undefined => {
    const one = data.get(name);
    return slotWait({
      name,
      state: project.state,
      lanes: one?.studio.status === "ready" ? one.studio.data.lanes : undefined,
      merges: one?.studio.status === "ready" ? one.studio.data.merges : undefined,
      denial: denials.get(name),
      builders: builders.filter((other) => other !== name),
    });
  };

  // The palette carries each merged row's open action while this view shows (MET-326).
  useEffect(() => {
    setViewCommands?.(
      merged.map(
        (row): ViewCommand => ({
          id: `all-open-${row.project}-${row.issue.key}`,
          title: `Open ${row.issue.key}`,
          group: "Need you",
          keywords: [
            "needs you",
            "blocked",
            "needs input",
            row.issue.key.toLowerCase(),
            row.project,
          ],
          run: () => onOpenRow(row),
        }),
      ),
    );
  }, [merged, onOpenRow, setViewCommands]);

  const open = (row: TaggedNeedYouRow): NeedYouAction => ({
    id: "open-issue",
    label: "Open",
    key: "R",
    run: () => onOpenRow(row),
  });

  const loading = perProject.some(({ one }) => one.board.status === "loading");
  // A Project whose board read failed has no rows: that is an unknown state, not a clean
  // day, so the panel names the failure instead (DESIGN.md "States").
  const faulted = names.filter((name) => (data.get(name) ?? EMPTY).board.status === "error");
  const [firstFaulted] = faulted;
  const retryAllFaulted = () => {
    for (const name of faulted) retry(name);
  };

  // The header pill counts what this view lists, so "3 need you" reads the same in both.
  useEffect(() => {
    if (!loading) onNeedsYou?.(merged.length);
  }, [loading, merged.length, onNeedsYou]);
  useEffect(() => () => onNeedsYou?.(undefined), [onNeedsYou]);

  return (
    <section
      aria-busy={loading}
      aria-label="All projects"
      className="grid min-w-0 items-start gap-6"
      data-slot="all-projects"
    >
      <div className="grid gap-2">
        {loading ? (
          <NeedYouSkeleton />
        ) : merged.length > 0 ? (
          <NeedYouPanel
            actions={(row) => [open(row as TaggedNeedYouRow)]}
            // The merged rows open by button; 'a' stays with the toggle (MET-411).
            keyed={false}
            rows={merged}
            tagRow={(row) => (row as TaggedNeedYouRow).project}
            waited={oldestWait(merged, now)}
          />
        ) : faulted.length > 0 ? (
          <NeedYouFault
            lastGoodAt={undefined}
            text={
              faulted.length === 1 && firstFaulted !== undefined
                ? `The board read failed for ${firstFaulted}: ${boardErrorOf(data, firstFaulted)}`
                : `The board read failed for ${faulted.join(", ")}.`
            }
            onRetry={retryAllFaulted}
          />
        ) : (
          <CleanDay pair={[]} sentence={cleanDaySentence(mergedToday, laneCount)} />
        )}
      </div>
      {perProject.map(({ name, one, issues, lanes }) => {
        const project = projects.find((p) => p.name === name);
        if (project === undefined) return null;
        const wait = waitOf(name, project);
        return (
          <section
            aria-label={`In flight, ${name}`}
            className="grid min-w-0 gap-2"
            data-project={name}
            data-slot="all-project"
            key={name}
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span
                aria-hidden="true"
                className={`inline-block size-2.5 shrink-0 ${LAMP_SHAPES[project.state]}`}
                data-slot="project-lamp"
                data-state={project.state}
              />
              <h2 className="studio-station" id={`all-flight-${name}`}>
                {name}
                {project.state !== "setup" && <span className="sr-only">, running</span>}
              </h2>
              {/* Setup reads as a word, with the switcher's label, so it never reads as a fault. */}
              {project.state === "setup" && (
                <span className="text-meta text-muted-foreground" data-slot="all-setup">
                  Setup
                </span>
              )}
              {wait !== undefined && (
                <span className="text-meta text-muted-foreground" data-slot="all-wait">
                  {wait}
                </span>
              )}
            </div>
            <FlightBody
              agents={[]}
              fault={
                one.studio.status === "error" ? (
                  <PanelFault
                    className="mb-2"
                    lastGoodAt={undefined}
                    text={`The running order read failed: ${one.studio.error}`}
                    onRetry={() => retry(name)}
                  />
                ) : one.board.status === "error" ? (
                  <PanelFault
                    className="mb-2"
                    lastGoodAt={undefined}
                    text={`The board read failed: ${one.board.error}`}
                    onRetry={() => retry(name)}
                  />
                ) : undefined
              }
              issues={issues ?? []}
              lanes={lanes}
              motion={motion.get(name) ?? NO_MOTION}
              now={now}
              readyCount={issues?.filter((issue) => issue.state.toLowerCase() === "ready").length}
            />
          </section>
        );
      })}
    </section>
  );
}
