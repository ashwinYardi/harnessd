// Settings → Team (MET-28): one row per agent with its role, harness and model. Save writes
// the Project's config.toml, or the repo's .harnessd/config.toml in the legacy loop, through
// the config validator, then runs harnessd sync.
// An opencode row's model field suggests the ids `opencode models` lists (MET-93).
// Each saved row's role, harness and model carry their value source (MET-1037). In a
// Project's scope, a repo value that overrides the Project's says so in one line; the field
// stays editable.
import type { TeamAgent } from "@harnessd/shared";
import { HARNESSES, validateTeam } from "@harnessd/shared";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiError, type Load } from "../../api.ts";
import { AgentAvatar, RoleChip } from "../../components/agent-avatar.tsx";
import { HarnessName } from "../../components/service-logo.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Card, CardFooter } from "../../components/ui/card.tsx";
import { Input } from "../../components/ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { Spinner } from "../../components/ui/spinner.tsx";
import { toast } from "../../components/ui/toast.tsx";
import { cn } from "../../lib/cn.ts";
import { modelField } from "../../lib/opencode.ts";
import { selectedProject } from "../../lib/projects.ts";
import { type OpencodeModels, readOpencodeModels, readTeam, saveTeam } from "../../setupApi.ts";
import { StudioErrorState } from "../common.tsx";
import { byRoleOrder, ROLE_OPTIONS } from "./team.ts";
import { sourcePath, useValueSources, ValueSource } from "./ValueSource.tsx";

interface Row extends TeamAgent {
  key: string;
  isNew: boolean;
}

const toRows = (agents: TeamAgent[]): Row[] =>
  byRoleOrder(agents).map((a) => ({ ...a, key: a.name, isNew: false }));
const strip = (rows: Row[]) =>
  rows.map(({ name, role, harness, model }) => ({ name, role, harness, model }));

function Field({
  error,
  id,
  help,
  helpId,
  children,
}: {
  error: string | undefined;
  id: string;
  /** One muted line under the field, shown when there is no error. */
  help?: string | undefined;
  helpId?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-1">
      {children}
      {error ? (
        <p className="text-destructive-foreground text-xs" id={id}>
          {error}
        </p>
      ) : (
        help && (
          <p className="text-pretty text-muted-foreground text-xs" id={helpId}>
            {help}
          </p>
        )
      )}
    </div>
  );
}

function Choice({
  label,
  value,
  options,
  onChange,
  invalid,
  describedBy,
  renderOption = (o) => o,
}: {
  label: string;
  value: string;
  options: readonly string[];
  onChange: (v: string) => void;
  invalid: boolean;
  describedBy: string | undefined;
  /** How an option reads in the list and the trigger. */
  renderOption?: (option: string) => React.ReactNode;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(String(v))}>
      <SelectTrigger
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        aria-label={label}
        size="sm"
        className="min-w-0"
      >
        <SelectValue>{(v: string) => renderOption(v)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem key={o} value={o}>
            {renderOption(o)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const FIELDS = ["role", "harness", "model"] as const;

/** A saved field's source label (MET-1037). A new row has no source yet. */
function FieldSource({ row, field }: { row: Row; field: (typeof FIELDS)[number] }) {
  if (row.isNew) return null;
  return <ValueSource className="justify-self-start" field={`agents.${row.name}.${field}`} />;
}

/**
 * In a Project's scope, one line under a row whose repo .harnessd/config.toml overrides the
 * Project's value (MET-1037). The fields stay editable at the Project layer.
 */
function RepoOverride({ row }: { row: Row }) {
  const sources = useValueSources();
  if (row.isNew || sources?.project === undefined) return null;
  const fields = FIELDS.filter((f) => sources.sources[`agents.${row.name}.${f}`] === "repo");
  if (fields.length === 0) return null;
  const named =
    fields.length === 1 ? fields[0] : `${fields.slice(0, -1).join(", ")} and ${fields.at(-1)}`;
  return (
    <tr data-slot="repo-override">
      <td className="px-4 pb-2" colSpan={5}>
        {/* Pinned to the visible width, so the line reads on a phone while the table scrolls. */}
        <p className="sticky left-4 max-w-[calc(100vw-5rem)] text-pretty text-muted-foreground text-xs">
          This repo’s .harnessd/config.toml overrides the Project value for {named}.
        </p>
      </td>
    </tr>
  );
}

export function Team() {
  const base = useId();
  const [saved, setSaved] = useState<Load<TeamAgent[]>>({ status: "loading" });
  const [rows, setRows] = useState<Row[]>([]);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<Load<OpencodeModels>>({ status: "loading" });
  // The Project the roster was read from (review R1): the save stays bound to it, even when
  // the selection moves while the page is open.
  const projectRef = useRef<string | undefined>(undefined);
  const usesOpencode = rows.some((r) => r.harness === "opencode");
  const valueSources = useValueSources();
  const reloadSources = valueSources?.reload;
  // A Project's save writes its own config.toml (D-091); the legacy loop writes the repo's.
  const sourcesProject = valueSources?.project;

  const load = useCallback(async () => {
    // The read and the save that follows stay in the Project the rows came from (review R1).
    const at = selectedProject();
    try {
      const { agents } = await readTeam(at);
      projectRef.current = at;
      setSaved({ status: "ready", data: agents });
      setRows(toRows(agents));
    } catch (e) {
      setSaved({ status: "error", error: e instanceof Error ? e.message : String(e) });
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // The model list loads when a row first picks opencode. A failure leaves free text, and the
  // next pick of opencode asks again.
  const modelsAsked = useRef(false);
  useEffect(() => {
    if (!usesOpencode || modelsAsked.current) return;
    modelsAsked.current = true;
    readOpencodeModels().then(
      (data) => setModels({ status: "ready", data }),
      (e: unknown) => {
        modelsAsked.current = false;
        setModels({ status: "error", error: e instanceof Error ? e.message : String(e) });
      },
    );
  }, [usesOpencode]);

  const errors = useMemo(
    () => ({ ...(tried ? validateTeam(strip(rows)) : {}), ...serverErrors }),
    [rows, tried, serverErrors],
  );
  const dirty =
    saved.status === "ready" &&
    JSON.stringify(strip(rows)) !== JSON.stringify(strip(toRows(saved.data)));

  function update(i: number, patch: Partial<Row>) {
    setServerErrors({});
    setRows((r) => r.map((row, j) => (j === i ? { ...row, ...patch } : row)));
  }

  function add() {
    setRows((r) => [
      ...r,
      {
        key: `new-${Date.now()}`,
        name: "",
        role: "backend",
        harness: "claude-code",
        model: "",
        removable: true,
        isNew: true,
      },
    ]);
    requestAnimationFrame(() => document.getElementById(`${base}-${rows.length}-name`)?.focus());
  }

  async function save() {
    setTried(true);
    const local = validateTeam(strip(rows));
    if (Object.keys(local).length > 0) {
      toast.add({
        type: "error",
        title: "Not saved",
        description: "Fix the fields marked in red.",
      });
      return;
    }
    setSaving(true);
    try {
      const res = await saveTeam(strip(rows), undefined, undefined, projectRef.current);
      setSaved({ status: "ready", data: res.agents });
      setRows(toRows(res.agents));
      setTried(false);
      // A save can move a value to another layer: the labels read the map again.
      reloadSources?.();
      if (res.syncError) {
        toast.add({ type: "warning", title: "Saved; sync failed", description: res.syncError });
      } else {
        toast.add({
          type: "success",
          title: "Team saved",
          description: `harnessd sync wrote ${res.synced.length} ${res.synced.length === 1 ? "file" : "files"}.`,
        });
      }
    } catch (e) {
      if (e instanceof ApiError) setServerErrors(e.fields);
      toast.add({
        type: "error",
        title: "Not saved",
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setSaving(false);
    }
  }

  if (saved.status === "loading") {
    return <Skeleton aria-hidden="true" className="h-72" shape="card" />;
  }
  if (saved.status === "error") {
    return (
      <StudioErrorState
        onRetry={() => void load()}
        text={`Could not read the team. ${saved.error}`}
      />
    );
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Card className="shadow-[var(--shadow-1)]">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] table-fixed border-collapse text-sm">
            <colgroup>
              <col className="w-[32%]" />
              <col className="w-[18%]" />
              <col className="w-[22%]" />
              <col />
              <col className="w-12" />
            </colgroup>
            <thead className="text-left text-muted-foreground text-xs">
              <tr>
                <th className="px-4 pt-3 pb-1.5 font-medium" scope="col">
                  Agent
                </th>
                <th className="px-2 pt-3 pb-1.5 font-medium" scope="col">
                  Role
                </th>
                <th className="px-2 pt-3 pb-1.5 font-medium" scope="col">
                  Harness
                </th>
                <th className="px-2 pt-3 pb-1.5 font-medium" scope="col">
                  Model
                </th>
                <th className="pt-3 pb-1.5" scope="col">
                  <span className="sr-only">Remove</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr className="border-t">
                  <td className="px-4 py-6 text-center text-muted-foreground text-sm" colSpan={5}>
                    No agents yet. Add one, then save.
                  </td>
                </tr>
              )}
              {rows.map((row, i) => {
                const err = (f: string) => errors[`${i}.${f}`];
                const eid = (f: string) => (err(f) ? `${base}-${i}-${f}-error` : undefined);
                const model = modelField(row.harness, models);
                const modelHelpId = `${base}-${i}-model-help`;
                return (
                  <Fragment key={row.key}>
                    <tr className="border-t align-top">
                      <td className="px-4 py-2">
                        <div className="flex min-w-0 items-start gap-3">
                          {/* A new row previews a name-seeded face until the daemon saves its pick. */}
                          <span className="inline-flex size-7 shrink-0" data-slot="team-row-avatar">
                            {row.name.trim() !== "" && (
                              <AgentAvatar
                                agentRole={row.role}
                                character={row.character}
                                name={row.name}
                                ringEnter={false}
                                size={28}
                                state="idle"
                              />
                            )}
                          </span>
                          <div className="grid min-w-0 flex-1 gap-1">
                            {row.isNew ? (
                              <Field error={err("name")} id={`${base}-${i}-name-error`}>
                                <Input
                                  aria-describedby={eid("name")}
                                  aria-invalid={err("name") ? true : undefined}
                                  aria-label="Agent name"
                                  id={`${base}-${i}-name`}
                                  onChange={(e) => update(i, { name: e.target.value })}
                                  placeholder="docs-writer"
                                  size="sm"
                                  spellCheck={false}
                                  value={row.name}
                                />
                              </Field>
                            ) : (
                              <span className="block truncate pt-0.5 font-semibold">
                                {row.name}
                              </span>
                            )}
                            <RoleChip agentRole={row.role} className="justify-self-start" />
                          </div>
                        </div>
                      </td>
                      <td className="px-2 py-2">
                        <Field error={err("role")} id={`${base}-${i}-role-error`}>
                          <Choice
                            describedBy={eid("role")}
                            invalid={!!err("role")}
                            label={`Role of ${row.name || "the new agent"}`}
                            onChange={(v) => update(i, { role: v as TeamAgent["role"] })}
                            options={ROLE_OPTIONS}
                            value={row.role}
                          />
                          <FieldSource field="role" row={row} />
                        </Field>
                      </td>
                      <td className="px-2 py-2">
                        <Field error={err("harness")} id={`${base}-${i}-harness-error`}>
                          <Choice
                            describedBy={eid("harness")}
                            invalid={!!err("harness")}
                            label={`Harness of ${row.name || "the new agent"}`}
                            onChange={(v) => update(i, { harness: v as TeamAgent["harness"] })}
                            options={HARNESSES}
                            renderOption={(h) => <HarnessName harness={h} />}
                            value={row.harness}
                          />
                          <FieldSource field="harness" row={row} />
                        </Field>
                      </td>
                      <td className="px-2 py-2">
                        <Field
                          error={err("model")}
                          help={model.help}
                          helpId={modelHelpId}
                          id={`${base}-${i}-model-error`}
                        >
                          <Input
                            aria-describedby={
                              eid("model") ?? (model.help ? modelHelpId : undefined)
                            }
                            aria-invalid={err("model") ? true : undefined}
                            aria-label={`Model of ${row.name || "the new agent"}`}
                            autoComplete="off"
                            list={
                              model.suggestions.length > 0 ? `${base}-opencode-models` : undefined
                            }
                            onChange={(e) => update(i, { model: e.target.value })}
                            placeholder="Harness default"
                            size="sm"
                            spellCheck={false}
                            value={row.model}
                          />
                          <FieldSource field="model" row={row} />
                        </Field>
                      </td>
                      <td className="py-2 pe-2">
                        {row.removable && (
                          <Button
                            aria-label={`Remove ${row.name || "the new agent"}`}
                            onClick={() => setRows((r) => r.filter((_, j) => j !== i))}
                            size="icon-sm"
                            variant="ghost-muted"
                          >
                            <Trash2Icon />
                          </Button>
                        )}
                      </td>
                    </tr>
                    <RepoOverride row={row} />
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          {models.status === "ready" && models.data.models.length > 0 && (
            <datalist id={`${base}-opencode-models`}>
              {models.data.models.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          )}
        </div>
        <p className="border-t px-4 py-2 text-muted-foreground text-xs">
          The five default agents always stay. Change their harness or model here.
        </p>
        {errors.team && (
          <p className="border-t px-4 py-2 text-destructive-foreground text-xs" role="alert">
            {errors.team}
          </p>
        )}
        <CardFooter className="flex-wrap">
          <Button onClick={add} size="sm" variant="outline">
            <PlusIcon aria-hidden="true" />
            Add agent
          </Button>
          <span className={cn("ms-auto text-muted-foreground text-xs", dirty && "text-foreground")}>
            {dirty
              ? "Unsaved changes"
              : `Saved in ${sourcesProject === undefined ? ".harnessd/config.toml" : sourcePath("project", "", sourcesProject)}`}
          </span>
          <Button
            disabled={!dirty || saving}
            onClick={() => {
              setRows(toRows(saved.data));
              setTried(false);
              setServerErrors({});
            }}
            size="sm"
            variant="ghost-muted"
          >
            Discard
          </Button>
          <Button disabled={!dirty || saving} size="sm" type="submit">
            {saving && <Spinner />}
            Save and sync
          </Button>
        </CardFooter>
      </Card>
    </form>
  );
}
