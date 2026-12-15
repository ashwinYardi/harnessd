// The member sheet (MET-396, D-075): the shell's detail pane for one teammate on the Team view.
// It shows the instruction layers in merge order (global AGENTS.md, repo AGENTS.md, the member's
// own block from all repos and from this repo), each with its file, and edits the own block of
// the chosen save layer. It also holds the member's skills, harness, model and effort, the run
// chain with its fallbacks (D-090), and the workspace token budget the whole team shares
// (D-043, D-089). Every save goes through the team
// route (POST /api/team) or the budget route (POST /api/limits/token-budget) with the revision
// the sheet read; a 409 shows a stale line that offers a reload and keeps the owner's edit.
//
// The sheet reads and saves for itself: the pane keeps the render function it was opened with,
// so it cannot rely on the Team view's state. `onChanged` tells the Team view to read again.
import {
  type HarnessCard,
  type HarnessId,
  type TeamAgent,
  type TeamLayer as TeamLayerRow,
  type TeamLimits,
  type TeamSkill,
  validateTeam,
} from "@harnessd/shared";
import { RotateCwIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError } from "../api.ts";
import { AgentAvatar, RoleChip } from "../components/agent-avatar.tsx";
import { listsModels, type ModelList, modelListFrom } from "../components/model-menus.tsx";
import { HarnessName } from "../components/service-logo.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { Kbd } from "../components/ui/kbd.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { Spinner } from "../components/ui/spinner.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { cn } from "../lib/cn.ts";
import { tokens } from "../lib/format.ts";
import { selectedProject } from "../lib/projects.ts";
import { agentKind, isCoordinator, type RoleRow, roleMap, roleOptions } from "../lib/roles.ts";
import type { ShellContext } from "../lib/route.ts";
import {
  readHarnesses,
  readHarnessModels,
  readRoles,
  readTeam,
  saveTeam,
  saveTokenBudget,
  type TeamLayer,
} from "../setupApi.ts";
import { CardPicks, type Draft, modelsReasonId } from "./CardPicks.tsx";
import { ReadFault, StateNote } from "./common.tsx";
import type { FallbackStep } from "./settings/team.ts";
import { type ChainOverride, chainKey, TeamChain } from "./TeamChain.tsx";

/** The modifier the platform shows for Cmd+S or Ctrl+S. */
const MOD_KEY =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export const LAYERS: ReadonlyArray<{ id: TeamLayer; label: string; file: string }> = [
  { id: "repo", label: "This repo", file: ".harnessd/config.toml" },
  { id: "global", label: "All repos", file: "~/.harnessd/config.toml" },
];

/**
 * Which config file a save writes (MET-387, D-086). Two native radios, so the arrow keys move
 * the pick and a screen reader hears one group. The file path shows below. The toolbar and
 * the sheet each have one, so each takes its own radio group `name` and `slot`.
 */
export function LayerPick({
  layer,
  onLayer,
  disabled,
  name = "team-layer",
  slot = "team-layer",
  inline = false,
  showFile = true,
}: {
  layer: TeamLayer;
  onLayer: (layer: TeamLayer) => void;
  disabled: boolean;
  name?: string;
  slot?: string;
  /** The file path sits beside the pick, not under it (the sheet's slim bar). */
  inline?: boolean;
  /**
   * False on the Team toolbar (MET-1068): no raw path under the toggle. Each choice names
   * its file in its tooltip instead, and the member sheet keeps the path on screen.
   */
  showFile?: boolean;
}) {
  const file = LAYERS.find((l) => l.id === layer)?.file;
  return (
    <fieldset
      className={cn(
        "m-0 flex min-w-0 border-0 p-0",
        inline || !showFile ? "flex-row items-center gap-2" : "shrink-0 flex-col gap-0.5",
      )}
      data-slot={slot}
      disabled={disabled}
    >
      <legend className="sr-only">Save changes to</legend>
      {/* The Team toolbar (MET-1068): a visible label, so the pick never reads as a filter. */}
      {!showFile && (
        <span
          aria-hidden="true"
          className="shrink-0 text-muted-foreground text-xs"
          data-slot={`${slot}-label`}
        >
          Save to
        </span>
      )}
      <div className="inline-flex rounded-md bg-muted p-0.5 text-xs">
        {LAYERS.map((l) => (
          <label
            className={cn(
              "flex h-7 cursor-pointer items-center rounded-sm px-2.5 transition-[color,background-color,box-shadow] duration-(--dur-hover) ease-(--ease-out) has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring motion-reduce:transition-none pointer-coarse:min-h-11",
              layer === l.id
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground",
            )}
            key={l.id}
            title={`Save changes to ${l.file}`}
          >
            <input
              checked={layer === l.id}
              className="sr-only"
              name={name}
              onChange={() => onLayer(l.id)}
              type="radio"
              value={l.id}
            />
            {l.label}
          </label>
        ))}
      </div>
      {showFile && (
        <span
          className="truncate font-mono text-meta text-muted-foreground"
          data-slot={`${slot}-file`}
        >
          {file}
        </span>
      )}
    </fieldset>
  );
}

/** One member's change in a team save; the other rows go out as the sheet read them. */
interface MemberChange {
  /** A role from the Project's roles (D-101). */
  role?: string;
  harness?: HarnessId;
  model?: string;
  effort?: string;
  skills?: string[] | null;
  /** An explicit empty selection: no skill at all (an empty `skills` list means all). */
  noSkills?: boolean;
  instructions?: string;
  /** The new fallback list, or null for the role default (D-085). */
  fallbacks?: FallbackStep[] | null;
}

/** What the sheet read: the member's row, the revision and the shared lists. */
interface Loaded {
  /** The whole roster, for a save: a save sends every row. */
  agents: TeamAgent[];
  member: TeamAgent | undefined;
  revision: string | undefined;
  limits: TeamLimits | undefined;
  skills: TeamSkill[] | undefined;
  /** The Project's roles from GET /api/roles; undefined from an older daemon: the presets. */
  roles: RoleRow[] | undefined;
  /** The Project the roster came from (review R1): every save below stays bound to it. */
  project: string | undefined;
}

type Read =
  | { status: "loading" }
  | { status: "error"; error: string }
  | ({ status: "ready" } & Loaded);

/** The status line under a save: what happened, as the route reported it. */
type Notice =
  | { kind: "saving"; what: string }
  | { kind: "saved"; what: string; file?: string | undefined; syncError?: string }
  | { kind: "error"; text: string }
  | { kind: "stale"; of: "team" | "limits" };

/** The own layer a save layer writes. */
const OWN_SOURCE: Record<TeamLayer, TeamLayerRow["source"]> = {
  repo: "own_repo",
  global: "own_global",
};

const LAYER_LABEL: Record<TeamLayerRow["source"], string> = {
  global_agents_md: "Global AGENTS.md",
  repo_agents_md: "Repo AGENTS.md",
  own_global: "Own block, all repos",
  own_repo: "Own block, this repo",
};

/** A budget value is a positive integer, as the route checks it. */
const POSITIVE_INT = /^[1-9]\d*$/;

/** A positive integer the budget route accepts, or undefined. */
function budgetValue(text: string): number | undefined {
  const t = text.trim();
  if (!POSITIVE_INT.test(t)) return undefined;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : undefined;
}

function Section({
  title,
  hint,
  children,
  className,
}: {
  title: string;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-2", className)}>
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="font-semibold text-sm" id={id}>
          {title}
        </h3>
        {hint && <span className="text-meta text-muted-foreground">{hint}</span>}
      </div>
      {children}
    </section>
  );
}

/** One read-only instruction layer: its file, and its text or the word "empty". */
function LayerBlock({ layer, index }: { layer: TeamLayerRow; index: number }) {
  const empty = layer.text.trim() === "";
  return (
    <li
      className={cn(
        "flex min-w-0 flex-col gap-1.5 rounded-lg border bg-card p-3",
        empty && "bg-transparent py-2",
      )}
      data-layer-source={layer.source}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span aria-hidden="true" className="font-mono text-meta text-muted-foreground tabular-nums">
          {index + 1}
        </span>
        <span className="font-medium text-xs">{LAYER_LABEL[layer.source]}</span>
        <span
          className="order-last w-full min-w-0 truncate pl-4 font-mono text-meta text-muted-foreground sm:order-none sm:w-auto sm:pl-0"
          title={layer.file}
        >
          {layer.file}
        </span>
        {empty ? (
          <span
            className="ml-auto shrink-0 font-mono text-meta text-muted-foreground"
            data-slot="layer-empty"
          >
            empty
          </span>
        ) : (
          <span className="ml-auto shrink-0 text-meta text-muted-foreground">read-only</span>
        )}
      </div>
      {!empty && (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-muted-foreground text-xs leading-relaxed">
          {layer.text}
        </pre>
      )}
    </li>
  );
}

/** The own block of the save layer: a text area the owner edits. */
function EditableBlock({
  layer,
  index,
  value,
  onChange,
  disabled,
  id,
}: {
  layer: TeamLayerRow;
  index: number;
  value: string;
  onChange: (text: string) => void;
  disabled: boolean;
  id: string;
}) {
  return (
    <li
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-ring/60 bg-card p-3 shadow-(--shadow-1)"
      data-layer-source={layer.source}
      data-slot="layer-editable"
    >
      <label className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5" htmlFor={id}>
        <span aria-hidden="true" className="font-mono text-meta text-muted-foreground tabular-nums">
          {index + 1}
        </span>
        <span className="font-medium text-xs">{LAYER_LABEL[layer.source]}</span>
        <span
          className="order-last w-full min-w-0 truncate pl-4 font-mono text-meta text-muted-foreground sm:order-none sm:w-auto sm:pl-0"
          title={layer.file}
        >
          {layer.file}
        </span>
        <span className="ml-auto shrink-0 text-meta text-foreground">editing</span>
      </label>
      <textarea
        aria-label={`Instructions of this member, ${LAYER_LABEL[layer.source].toLowerCase()}`}
        className="min-h-32 w-full resize-y rounded-md border border-input bg-background p-2 font-mono text-xs leading-relaxed outline-none transition-[border-color,box-shadow] duration-(--dur-hover) ease-(--ease-out) placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/24 disabled:cursor-not-allowed disabled:opacity-64"
        disabled={disabled}
        id={id}
        maxLength={20_000}
        onChange={(e) => onChange(e.target.value)}
        placeholder="empty"
        spellCheck={false}
        value={value}
      />
    </li>
  );
}

/** The skill rows: on or off for this member, or not available for the role. */
function SkillRows({
  member,
  skills,
  disabled,
  onToggle,
}: {
  member: TeamAgent;
  skills: TeamSkill[];
  disabled: boolean;
  onToggle: (skill: string, on: boolean) => void;
}) {
  const isOn = (name: string) => member.skills === undefined || member.skills.includes(name);
  return (
    <ul className="m-0 flex list-none flex-col divide-y rounded-lg border bg-card p-0">
      {skills.map((skill) => {
        const available = skill.roles.includes(member.role);
        const on = available && isOn(skill.name);
        return (
          <li
            className="flex min-h-9 items-center gap-3 px-3 py-1.5 pointer-coarse:min-h-11"
            data-skill={skill.name}
            key={skill.name}
          >
            <span
              className={cn(
                "min-w-0 flex-1 truncate font-mono text-xs",
                !available && "text-muted-foreground",
              )}
            >
              {skill.name}
            </span>
            {available ? (
              <Switch
                aria-label={`${skill.name} for ${member.name}`}
                checked={on}
                disabled={disabled}
                onCheckedChange={(next) => onToggle(skill.name, next)}
              />
            ) : (
              <span className="text-meta text-muted-foreground" data-slot="skill-unavailable">
                not available for {member.role}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function MemberSheet({
  agentName,
  shell,
  activity,
  dirtyRef,
  onChanged,
}: {
  agentName: string;
  shell: ShellContext;
  /** The member's runs, shown last (MET-303). */
  activity: ReactNode;
  /** Set while an edit is unsaved, so the pane asks before it closes. */
  dirtyRef: MutableRefObject<boolean>;
  /** Called after a save, so the Team view reads the roster again. */
  onChanged: () => void;
}) {
  const snapshot = shell.api.agents.status === "ready" ? shell.api.agents.data : undefined;
  const agentView = snapshot?.agents.find((a) => a.name === agentName);

  const [read, setRead] = useState<Read>({ status: "loading" });
  // `at` binds the read to one Project (review R1); a later save of these rows stays there.
  const load = useCallback(
    async (at = selectedProject()): Promise<Loaded | undefined> => {
      try {
        const [res, roles] = await Promise.all([
          readTeam(at),
          readRoles(at).then(
            (r) => (Array.isArray(r.roles) ? r.roles : undefined),
            () => undefined,
          ),
        ]);
        const agents = res.agents ?? [];
        const loaded: Loaded = {
          agents,
          member: agents.find((a) => a.name === agentName),
          revision: res.revision,
          limits: res.limits,
          skills: res.skills,
          roles,
          project: at,
        };
        setRead({ status: "ready", ...loaded });
        return loaded;
      } catch (e) {
        setRead({ status: "error", error: message(e) });
        return undefined;
      }
    },
    [agentName],
  );
  useEffect(() => {
    void load();
  }, [load]);

  // The harness cards and each harness's model list, for the pickers.
  const [cards, setCards] = useState<Map<string, HarnessCard>>(new Map());
  useEffect(() => {
    let live = true;
    void readHarnesses().then(
      ({ harnesses }) => {
        if (live) setCards(new Map(harnesses.map((h) => [h.id, h])));
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  const [models, setModels] = useState<Record<string, ModelList>>({});
  const asked = useRef(new Set<string>());
  // The fallback edit the sheet shows before the route answers (D-090), over the live chain.
  const [chainEdit, setChainEdit] = useState<ChainOverride>();
  const harness = read.status === "ready" ? read.member?.harness : undefined;
  // The main harness and each chain step have a model menu, so each list is read once.
  const wanted = useMemo(() => {
    const set = new Set<string>();
    if (harness !== undefined) set.add(harness);
    for (const step of agentView?.chain ?? []) set.add(step.harness);
    for (const step of chainEdit?.steps ?? []) set.add(step.harness);
    return [...set].sort().join(",");
  }, [harness, agentView?.chain, chainEdit]);
  useEffect(() => {
    for (const id of wanted.split(",")) {
      if (id === "" || !listsModels(cards.get(id)?.capabilities) || asked.current.has(id)) continue;
      asked.current.add(id);
      setModels((m) => ({ ...m, [id]: { state: "loading" } }));
      readHarnessModels(id).then(
        (res) => setModels((m) => ({ ...m, [id]: modelListFrom(res) })),
        (e: unknown) => {
          asked.current.delete(id);
          setModels((m) => ({
            ...m,
            [id]: { state: "failed", reason: message(e), effort: [] },
          }));
        },
      );
    }
  }, [wanted, cards]);

  // The save layer: "This repo" by default, never remembered across loads (D-086).
  const [layer, setLayer] = useState<TeamLayer>("repo");
  // A save sends a layer only after the owner picks one. Until then the daemon's default
  // applies: the Project when one lists the repo, else the repo (MET-403, D-091).
  const [layerPicked, setLayerPicked] = useState(false);
  const sentLayer = layerPicked ? layer : undefined;
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  // A pick shows at once and is dropped when the route answers.
  const [pick, setPick] = useState<Draft>();
  const [rolePick, setRolePick] = useState<string>();

  // The instruction edits, one per save layer, so a layer switch never loses a draft.
  const [drafts, setDrafts] = useState<Partial<Record<TeamLayer, string>>>({});
  const textId = useId();

  const member = read.status === "ready" ? read.member : undefined;
  const layers = member?.layers;
  const ownText = useCallback(
    (which: TeamLayer): string => {
      if (!member) return "";
      if (layers === undefined) return member.instructions ?? "";
      return layers.find((l) => l.source === OWN_SOURCE[which])?.text ?? "";
    },
    [member, layers],
  );
  const draftOf = (which: TeamLayer): string => drafts[which] ?? ownText(which);
  const instructionsDirty = (Object.keys(drafts) as TeamLayer[]).some(
    (which) => drafts[which] !== undefined && drafts[which] !== ownText(which),
  );

  const [budgetDraft, setBudgetDraft] = useState<{ S?: string; M?: string }>({});
  const limits = read.status === "ready" ? read.limits : undefined;
  const budgetChanged = useMemo(() => {
    if (!limits) return {};
    const out: { S?: number; M?: number } = {};
    for (const size of ["S", "M"] as const) {
      const text = budgetDraft[size];
      if (text === undefined) continue;
      const n = budgetValue(text);
      if (n !== undefined && n !== limits.token_budget[size]) out[size] = n;
    }
    return out;
  }, [budgetDraft, limits]);
  const budgetInvalid = (["S", "M"] as const).some(
    (size) => budgetDraft[size] !== undefined && budgetValue(budgetDraft[size] ?? "") === undefined,
  );
  const budgetDirty = Object.keys(budgetChanged).length > 0 || budgetInvalid;

  // The pane asks before it closes while an edit is unsaved.
  const dirty = instructionsDirty || budgetDirty;
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty, dirtyRef]);
  useEffect(
    () => () => {
      dirtyRef.current = false;
    },
    [dirtyRef],
  );

  /** One save through the team route, as the sheet read the roster (the revision it holds). */
  const saveMember = useCallback(
    async (
      what: string,
      change: MemberChange,
      done?: () => void,
      failed?: () => void,
    ): Promise<boolean> => {
      // False when the save failed or did not run (MET-1040): a typed id stays open.
      if (read.status !== "ready" || busyRef.current) return false;
      busyRef.current = true;
      setBusy(true);
      setNotice({ kind: "saving", what });
      const rowsFor = (base: Loaded, change: MemberChange) =>
        base.agents.map((row) =>
          row.name === agentName
            ? {
                name: row.name,
                role: change.role ?? row.role,
                harness: change.harness ?? row.harness,
                model: change.model ?? row.model,
                ...(change.effort !== undefined ? { effort: change.effort } : {}),
                ...(change.skills !== undefined ? { skills: change.skills } : {}),
                ...(change.noSkills ? { noSkills: true } : {}),
                ...(change.instructions !== undefined ? { instructions: change.instructions } : {}),
                ...(change.fallbacks !== undefined ? { fallbacks: change.fallbacks } : {}),
              }
            : { name: row.name, role: row.role, harness: row.harness, model: row.model },
        );
      const rows = rowsFor(read, change);
      // A role change meets the team check first, against the Project's roles (D-101).
      if (change.role !== undefined) {
        const map = roleMap(read.roles);
        const errors = validateTeam(rows, map === undefined ? {} : { roles: map });
        const at = rows.findIndex((row) => row.name === agentName);
        const problem = errors[`${at}.role`] ?? errors.team;
        if (problem !== undefined) {
          setNotice({ kind: "error", text: problem });
          busyRef.current = false;
          setBusy(false);
          return false;
        }
      }
      try {
        // The save stays in the Project the sheet read (review R1), not the selection now.
        const res = await saveTeam(rows, read.revision, sentLayer, read.project);
        done?.();
        await load(read.project);
        // The file is named at save time (MET-1068): a later layer pick never renames it.
        setNotice({
          kind: "saved",
          what,
          file: LAYERS.find((l) => l.id === layer)?.file,
          ...(res.syncError ? { syncError: res.syncError } : {}),
        });
        onChanged();
        return true;
      } catch (e) {
        failed?.();
        if (e instanceof ApiError && e.status === 409 && e.code === "stale_team") {
          setNotice({ kind: "stale", of: "team" });
        } else if (e instanceof ApiError && e.status === 400) {
          setNotice({ kind: "error", text: Object.values(e.fields)[0] ?? e.message });
        } else {
          setNotice({ kind: "error", text: message(e) });
        }
        return false;
      } finally {
        busyRef.current = false;
        setBusy(false);
        setPick(undefined);
        setRolePick(undefined);
      }
    },
    [agentName, layer, sentLayer, load, onChanged, read],
  );

  const saveInstructions = useCallback(() => {
    const text = drafts[layer] ?? ownText(layer);
    if (text === ownText(layer)) return;
    // Only the edited layer's text goes out, so a repo save never copies the global block.
    void saveMember("instructions", { instructions: text }, () =>
      setDrafts((d) => {
        const { [layer]: _drop, ...rest } = d;
        return rest;
      }),
    );
  }, [drafts, layer, ownText, saveMember]);

  // A fallback edit shows at once, then saves the whole list; a failure drops the shown edit.
  const saveFallbacks = useCallback(
    (next: FallbackStep[] | null): Promise<boolean> => {
      if (busyRef.current || !agentView) return Promise.resolve(false);
      setChainEdit(next === null ? undefined : { steps: next, base: chainKey(agentView) });
      return saveMember("fallbacks", { fallbacks: next }, undefined, () => setChainEdit(undefined));
    },
    [agentView, saveMember],
  );

  const saveBudget = useCallback(async () => {
    if (!limits || busyRef.current || Object.keys(budgetChanged).length === 0 || budgetInvalid) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setNotice({ kind: "saving", what: "token budget" });
    // The save stays in the Project the sheet read (review R1), not the selection now.
    const at = read.status === "ready" ? read.project : undefined;
    try {
      await saveTokenBudget(
        {
          ...budgetChanged,
          ...(sentLayer === undefined ? {} : { layer: sentLayer }),
          revision: limits.revision,
        },
        at,
      );
      setBudgetDraft({});
      setNotice({
        kind: "saved",
        what: "token budget",
        file: LAYERS.find((l) => l.id === layer)?.file,
      });
      await load(at);
      onChanged();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code === "stale_limits") {
        setNotice({ kind: "stale", of: "limits" });
      } else if (e instanceof ApiError && e.status === 400) {
        setNotice({ kind: "error", text: Object.values(e.fields)[0] ?? e.message });
      } else {
        setNotice({ kind: "error", text: message(e) });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [budgetChanged, budgetInvalid, layer, limits, load, onChanged, read, sentLayer]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveInstructions();
    }
  };

  const reload = () => {
    setNotice(undefined);
    setRead({ status: "loading" });
    void load();
  };

  // The sheet's header: the character, the role and where the harness stands.
  const header = (
    <div className="flex items-center gap-3">
      {agentView && (
        <AgentAvatar
          agentRole={agentView.role}
          kind={agentView.kind}
          character={agentView.character}
          name={agentView.name}
          size={56}
          state="idle"
        />
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <span className="team-name block truncate" data-slot="sheet-name">
          {agentName}
        </span>
        {agentView && <RoleChip agentRole={agentView.role} kind={agentView.kind} />}
        {agentView && (
          <span className="flex items-center gap-1 text-muted-foreground text-xs">
            <HarnessName harness={agentView.harness} />
          </span>
        )}
      </div>
    </div>
  );

  if (read.status === "loading") {
    return (
      <div aria-busy="true" className="flex flex-col gap-4" data-slot="sheet-loading">
        {header}
        <Skeleton className="h-24" shape="card" />
        <Skeleton className="h-32" shape="card" />
        <Skeleton className="h-16" shape="card" />
        <span className="sr-only">Loading the member sheet</span>
      </div>
    );
  }
  if (read.status === "error") {
    return (
      <div className="flex flex-col gap-4">
        {header}
        {/* A failed read is not needs you: the neutral read fault, never cue red (MET-1068). */}
        <ReadFault
          compact
          onRetry={reload}
          text={`Could not read the team. ${read.error}`}
          word="Not read"
        />
        {activity}
      </div>
    );
  }
  if (!member) {
    return (
      <div className="flex flex-col gap-4">
        {header}
        <div className="rounded-lg border bg-card p-4" data-slot="sheet-empty">
          <StateNote word="Not in the team">
            {agentName} is not in the team list. The daemon sent no row for this member.
          </StateNote>
        </div>
        {activity}
      </div>
    );
  }

  const value: Draft = pick ?? {
    harness: member.harness,
    model: member.model,
    effort: member.effort ?? "",
  };
  const list = models[value.harness];
  const editable = layers?.find((l) => l.source === OWN_SOURCE[layer]);
  // An older daemon sends no layers: the joined text is one own block the owner can edit.
  const joined: TeamLayerRow = {
    source: OWN_SOURCE[layer],
    file: "config.toml",
    text: member.instructions ?? "",
  };
  const skills = read.skills;

  const saveSkills = (name: string, on: boolean) => {
    const role = skills?.filter((s) => s.roles.includes(member.role)).map((s) => s.name) ?? [];
    const current = member.skills ?? role;
    const next = role.filter((n) => (n === name ? on : current.includes(n)));
    if (next.length === 0) {
      void saveMember("skills", { noSkills: true });
      return;
    }
    if (next.length < role.length) {
      void saveMember("skills", { skills: next });
      return;
    }
    // Every skill on is one save with the revision the sheet read (D-086). It clears the
    // picked layer's list (step 5), unless this repo is picked and the global layer narrows
    // the role set: then the repo writes the whole set, which wins over it (review R2). A
    // global save never writes the list for a repo's sake: a repo list still wins there.
    const global = member.skillsByLayer?.global;
    const globalNarrows = global !== undefined && role.some((n) => !global.includes(n));
    void saveMember("skills", { skills: layer === "repo" && globalNarrows ? role : null });
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Cmd+S and Ctrl+S save from anywhere in the sheet
    <div className="flex flex-col gap-5" data-slot="member-sheet" onKeyDown={onKeyDown}>
      {header}

      <div
        className="sticky top-0 z-10 -mx-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b bg-background px-4 py-2"
        data-slot="sheet-save-bar"
      >
        <LayerPick
          disabled={busy}
          layer={layer}
          name="member-sheet-layer"
          onLayer={(next) => {
            setLayer(next);
            setLayerPicked(true);
          }}
          inline
          slot="sheet-layer"
        />
        <span aria-live="polite" className="min-w-0 text-xs" role="status">
          {notice?.kind === "saving" && (
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <Spinner className="size-3" />
              Saving {notice.what}…
            </span>
          )}
          {notice?.kind === "saved" && (
            <span
              className={notice.syncError ? "text-warning-foreground" : "text-success-foreground"}
            >
              {notice.syncError
                ? `Saved ${notice.what}. Sync warning: ${notice.syncError}`
                : `Saved ${notice.what} to ${notice.file}`}
            </span>
          )}
        </span>
      </div>

      {notice?.kind === "error" && (
        <p className="wrap-anywhere text-destructive-foreground text-xs" role="alert">
          {notice.text}
        </p>
      )}
      {notice?.kind === "stale" && (
        <div
          className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/32 bg-warning-surface p-3 text-warning-foreground text-xs"
          data-slot="sheet-stale"
          role="alert"
        >
          <p className="min-w-0 flex-1">
            {notice.of === "team"
              ? "The team changed elsewhere since the sheet read it. Reload, then save again. Your edit stays."
              : "The token budget changed elsewhere since the sheet read it. Reload, then save again."}
          </p>
          <Button onClick={reload} size="sm" variant="warning-outline">
            <RotateCwIcon aria-hidden="true" />
            Reload
          </Button>
        </div>
      )}

      <Section
        hint={
          <span className="inline-flex items-center gap-1">
            Save <Kbd className="pointer-coarse:hidden">{MOD_KEY}S</Kbd>
          </span>
        }
        title="Instructions"
      >
        <ol
          aria-label="Instruction layers in merge order"
          className="m-0 flex list-none flex-col gap-2 p-0"
        >
          {layers === undefined ? (
            <EditableBlock
              disabled={busy}
              id={textId}
              index={0}
              layer={joined}
              onChange={(text) => setDrafts((d) => ({ ...d, [layer]: text }))}
              value={draftOf(layer)}
            />
          ) : (
            layers.map((l, i) =>
              editable && l.source === editable.source ? (
                <EditableBlock
                  disabled={busy}
                  id={textId}
                  index={i}
                  key={l.source}
                  layer={l}
                  onChange={(text) => setDrafts((d) => ({ ...d, [layer]: text }))}
                  value={draftOf(layer)}
                />
              ) : (
                <LayerBlock index={i} key={l.source} layer={l} />
              ),
            )
          )}
        </ol>
        {layers === undefined && (
          <p className="text-meta text-muted-foreground">
            This daemon sends the instructions as one block.
          </p>
        )}
        <div className="flex items-center gap-2">
          <Button
            disabled={busy || !instructionsDirty || draftOf(layer) === ownText(layer)}
            onClick={saveInstructions}
            size="sm"
          >
            Save instructions
          </Button>
          {instructionsDirty && (
            <span className="text-meta text-muted-foreground">Unsaved edit</span>
          )}
        </div>
      </Section>

      <Section hint="from the installed pack" title="Skills">
        {skills === undefined || skills.length === 0 ? (
          <p
            className="rounded-lg border border-dashed p-3 text-muted-foreground text-xs"
            data-slot="skills-empty"
          >
            {skills === undefined
              ? "This daemon does not list skills."
              : "No skills are installed. Run harnessd init to install the pack."}
          </p>
        ) : (
          <SkillRows disabled={busy} member={member} onToggle={saveSkills} skills={skills} />
        )}
        {layer === "global" && member.skillsByLayer?.repo !== undefined && (
          <p className="text-meta text-warning-foreground" data-slot="skills-shadowed">
            This repo's config.toml sets its own skill list for {member.name}, so it wins here.
          </p>
        )}
      </Section>

      <Section hint="from the Project's roles" title="Role">
        <Select
          disabled={busy}
          onValueChange={(next) => {
            const role = String(next);
            if (role === member.role) return;
            setRolePick(role);
            void saveMember("role", { role }, undefined, () => setRolePick(undefined));
          }}
          value={rolePick ?? member.role}
        >
          <SelectTrigger aria-label={`Role of ${member.name}`} className="w-fit min-w-40" size="sm">
            <SelectValue>
              {(role: string) => (
                <RoleChip agentRole={role} kind={agentKind({ role }, read.roles)} />
              )}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {roleOptions(read.roles, member.role).map((role) => (
              <SelectItem key={role} value={role}>
                <RoleChip agentRole={role} kind={agentKind({ role }, read.roles)} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Section>

      <Section title="Harness, model and effort">
        <CardPicks
          agent={member}
          cards={cards}
          models={models}
          onEffort={(effort) => {
            setPick({ ...value, effort });
            void saveMember("effort", { harness: value.harness, model: value.model, effort });
          }}
          onHarness={(next) => {
            setPick({ harness: next, model: "", effort: "" });
            void saveMember("harness", { harness: next, model: "" });
          }}
          onModel={(model, clearEffort) => {
            setPick({ ...value, model, ...(clearEffort ? { effort: "" } : {}) });
            return saveMember("model", {
              harness: value.harness,
              model,
              ...(clearEffort ? { effort: "" } : {}),
            });
          }}
          readOnlyOnly={isCoordinator(member)}
          teamReady={!busy}
          value={value}
        />
        {list?.state === "failed" && (
          <p
            className="wrap-anywhere text-muted-foreground text-xs"
            id={modelsReasonId(member.name)}
          >
            {list.reason}
          </p>
        )}
        <p className="text-meta text-muted-foreground">
          An empty model or effort is the harness default.
        </p>
      </Section>

      <Section
        hint={agentView?.chain ? "Alt+Arrow moves, Delete removes" : undefined}
        title="Run chain"
      >
        {agentView?.chain === undefined || agentView.chain.length === 0 ? (
          <p
            className="rounded-lg border border-dashed p-3 text-muted-foreground text-xs"
            data-slot="chain-empty"
          >
            This daemon does not send the run chain.
          </p>
        ) : (
          <TeamChain
            agent={agentView}
            cards={cards}
            disabled={busy}
            models={models}
            onSave={saveFallbacks}
            override={chainEdit?.base === chainKey(agentView) ? chainEdit : undefined}
            sourceIsRole={(member.fallbacksSource ?? "role") === "role"}
          />
        )}
      </Section>

      <Section hint="shared by the whole team" title="Token budget">
        {limits === undefined ? (
          <StateNote compact word="Not sent">
            This daemon does not send the token budget.
          </StateNote>
        ) : (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void saveBudget();
            }}
          >
            <div className="grid grid-cols-2 gap-3">
              {(["S", "M"] as const).map((size) => {
                const text = budgetDraft[size] ?? String(limits.token_budget[size]);
                const bad = budgetValue(text) === undefined;
                return (
                  <div className="flex min-w-0 flex-col gap-1 text-xs" key={size}>
                    <label className="text-muted-foreground" htmlFor={`${textId}-budget-${size}`}>
                      Size {size}, weighted tokens
                    </label>
                    <Input
                      aria-describedby={`${textId}-budget-${size}-hint`}
                      aria-invalid={bad}
                      id={`${textId}-budget-${size}`}
                      disabled={busy}
                      font="mono"
                      inputMode="numeric"
                      onChange={(e) => setBudgetDraft((d) => ({ ...d, [size]: e.target.value }))}
                      value={text}
                    />
                    <span
                      className={cn(
                        "text-meta",
                        bad ? "text-destructive-foreground" : "text-muted-foreground",
                      )}
                      id={`${textId}-budget-${size}-hint`}
                    >
                      {bad
                        ? "Use a whole number above 0"
                        : `${tokens(budgetValue(text) ?? 0)} per parent`}
                    </span>
                  </div>
                );
              })}
            </div>
            <p className="text-meta text-muted-foreground" data-slot="budget-weight">
              A cached token counts {limits.cached_token_weight} of a fresh token. Saves to the file
              picked above.
            </p>
            <div>
              <Button
                disabled={busy || budgetInvalid || Object.keys(budgetChanged).length === 0}
                size="sm"
                type="submit"
              >
                Save token budget
              </Button>
            </div>
          </form>
        )}
      </Section>

      <Section title="Activity">{activity}</Section>
    </div>
  );
}
