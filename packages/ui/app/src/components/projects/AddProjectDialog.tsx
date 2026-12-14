// The Add Project dialog (MET-411, D-091): one dialog in three steps — Name, Repos, Task
// source — built from the dialog and form primitives. The name follows the D-091 rule,
// checked as the user types with the rule shown. The repos are one or more absolute paths
// in text fields. Choose folder opens the OS folder dialog through the daemon and fills its
// field (MET-1038); it shows only where the daemon supports it, and the daemon checks each path.
// The task source is Linear (this Project's own key, saved write-only after the Project
// exists, D-030) or local tasks, which live in <repo>/.harnessd/tasks/ (D-088). Every
// server error shows inline on its field. Nothing rolls back silently: a key save that
// fails keeps the Project in setup with the key as its blocker, and the dialog says so in
// one plain line. The last step offers Start (D-026); a 409 setup_incomplete shows its
// blockers, and a restart is never offered.

import type { FolderDialogResult, FolderDialogSupport, ProjectSummary } from "@harnessd/shared";
import { FileTextIcon, FolderOpenIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { ApiError, post, request } from "../../api.ts";
import {
  type AddFieldErrors,
  addFieldErrors,
  NAME_RULE,
  nameRuleError,
} from "../../lib/projects.ts";
import { saveProjectKey } from "../../setupApi.ts";
import { ServiceLogo } from "../service-logo.tsx";
import { Button } from "../ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Spinner } from "../ui/spinner.tsx";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Keeps browsers and password managers from offering to store the key. */
const NO_MANAGER = {
  autoComplete: "off",
  "data-1p-ignore": "",
  "data-lpignore": "true",
  "data-bwignore": "",
  "data-form-type": "other",
} as const;

/** The dialog's phases: the brief's every state has its shape. */
type Phase = "idle" | "adding" | "saving-key" | "saved" | "key-failed" | "starting";

const STEP_WORDS = ["Name", "Repos", "Task source"] as const;

/** The daemon's OS folder dialog route (MET-1038, docs/API.md). */
const FOLDER_DIALOG = "/api/system/folder-dialog";

/** The error a repo field shows while typing: empty, or not absolute. */
function repoRuleError(value: string): string | undefined {
  const path = value.trim();
  if (path === "") return "Enter the absolute path of a repo.";
  if (!path.startsWith("/")) return "Use an absolute path, like /work/web.";
  return undefined;
}

/** Ends a server message with a full stop, so the next sentence does not run into it. */
const sentence = (text: string): string =>
  /[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`;

export function AddProjectDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The Project the daemon started, after Start succeeded: the app selects it. */
  onAdded: (project: ProjectSummary) => void;
}) {
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [name, setName] = useState("");
  const [repos, setRepos] = useState<readonly { id: number; value: string }[]>([
    { id: 0, value: "" },
  ]);
  const [source, setSource] = useState<"linear" | "markdown">("linear");
  const [key, setKey] = useState("");
  const [teamId, setTeamId] = useState("");
  const [linearProject, setLinearProject] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [fields, setFields] = useState<AddFieldErrors>({});
  /** The key save's failure: the Project stays, the dialog says so in one plain line. */
  const [keyFailed, setKeyFailed] = useState<string>();
  /** The blockers a refused Start names (D-026). */
  const [blockers, setBlockers] = useState<string>();
  const [added, setAdded] = useState<ProjectSummary>();
  /** The repo field the keyboard lands on after the list changes (keyboard-first). */
  const [focusRepoId, setFocusRepoId] = useState<number>();
  /** True once the daemon says it can open the OS folder dialog; hidden while unknown. */
  const [canChoose, setCanChoose] = useState(false);
  /** The repo row whose folder dialog is open: one at a time, as the daemon allows. */
  const [choosingId, setChoosingId] = useState<number>();
  /** A folder dialog failure, by repo row id; the field keeps its value. */
  const [chooseErrors, setChooseErrors] = useState<Record<number, string>>({});
  /** The rows as last rendered, so a dialog that ends late fills the row it was opened for. */
  const reposNow = useRef(repos);
  reposNow.current = repos;
  /** Counts opens, so a dialog that ends after a close never fills the next flow. */
  const flow = useRef(0);
  /**
   * The next repo row id. It only grows while the wizard is open, so a removed row's id is
   * never reused and a late folder dialog cannot fill a newer row (MET-1038 review R1).
   */
  const rowSeq = useRef(1);
  const repoRefs = useRef(new Map<number, HTMLInputElement>());
  const nameId = useId();
  const firstField = useRef<HTMLInputElement>(null);

  // A reopened dialog starts over: no field keeps what a closed flow held.
  useEffect(() => {
    if (!open) return;
    setStep(1);
    setName("");
    setRepos([{ id: 0, value: "" }]);
    setSource("linear");
    setKey("");
    setTeamId("");
    setLinearProject("");
    setPhase("idle");
    setFields({});
    setKeyFailed(undefined);
    setBlockers(undefined);
    setAdded(undefined);
    setChoosingId(undefined);
    setChooseErrors({});
    flow.current += 1;
    rowSeq.current = 1;
  }, [open]);

  // The folder dialog is an optional aid: read once per open, and while the read loads or
  // fails the button stays hidden and the text field works as before.
  useEffect(() => {
    if (!open) return;
    let live = true;
    setCanChoose(false);
    request<FolderDialogSupport>(FOLDER_DIALOG)
      .then((answer) => {
        if (live) setCanChoose(answer?.supported === true);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open]);

  // The keyboard lands on the step's first field, so every step starts at its input.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the step change is the trigger
  useEffect(() => {
    if (open && added === undefined) firstField.current?.focus({ preventScroll: true });
  }, [open, step, added]);

  useEffect(() => {
    if (focusRepoId === undefined) return;
    repoRefs.current.get(focusRepoId)?.focus({ preventScroll: true });
    setFocusRepoId(undefined);
  }, [focusRepoId]);

  const nameError = nameRuleError(name) ?? fields.name;
  const repoErrors: Record<number, string> = {};
  for (const [index, text] of Object.entries(fields.repos ?? {})) repoErrors[Number(index)] = text;

  // The path's rule error follows the typing, as the name's does (D-091 as you type).
  const setRepoAt = (index: number, value: string) => {
    // The current rows, not this render's: a folder dialog may end renders later.
    const rowId = reposNow.current[index]?.id;
    if (rowId !== undefined) {
      setChooseErrors((now) => {
        if (now[rowId] === undefined) return now;
        const { [rowId]: _gone, ...rest } = now;
        return rest;
      });
    }
    setRepos((now) => now.map((repo, i) => (i === index ? { ...repo, value } : repo)));
    setFields((now) => {
      const repos = { ...now.repos };
      const rule = repoRuleError(value);
      if (rule === undefined) delete repos[index];
      else repos[index] = rule;
      const rest = { ...now };
      delete rest.repos;
      return Object.keys(repos).length === 0 ? rest : { ...rest, repos };
    });
  };

  // Opens the OS folder dialog for one row. A chosen folder fills it through setRepoAt, so
  // its rule error clears; a Cancel keeps the value; a failure shows under that row.
  const chooseFolder = async (rowId: number) => {
    const opened = flow.current;
    setChoosingId(rowId);
    setChooseErrors(({ [rowId]: _gone, ...rest }) => rest);
    try {
      const { path } = await post<FolderDialogResult>(FOLDER_DIALOG, {});
      if (flow.current !== opened) return;
      // The row may have moved, or gone, while the dialog was open.
      const at = reposNow.current.findIndex((repo) => repo.id === rowId);
      if (path !== null && at >= 0) setRepoAt(at, path);
    } catch (e) {
      if (flow.current !== opened) return;
      setChooseErrors((now) => ({ ...now, [rowId]: sentence(message(e)) }));
    } finally {
      if (flow.current === opened) {
        setChoosingId(undefined);
        setFocusRepoId(rowId);
      }
    }
  };

  const step1Valid = name !== "" && nameRuleError(name) === undefined;
  const step2Valid =
    repos.length > 0 && repos.every((repo) => repoRuleError(repo.value) === undefined);
  const step3Valid = source === "markdown" || (key.trim() !== "" && teamId.trim() !== "");

  const next = () => {
    if (step === 1) {
      if (!step1Valid) return;
      setFields({});
      setStep(2);
      return;
    }
    if (step === 2) {
      if (!step2Valid) {
        const reposErrors: Record<number, string> = {};
        for (const [index, repo] of repos.entries()) {
          const error = repoRuleError(repo.value);
          if (error) reposErrors[index] = error;
        }
        setFields({ repos: reposErrors });
        return;
      }
      setFields({});
      setStep(3);
    }
  };

  const saveKey = async (project: ProjectSummary, value: string): Promise<boolean> => {
    setPhase("saving-key");
    try {
      await saveProjectKey(project.name, value);
      // Write-only: once it is in, the field never shows or holds the value again (D-030).
      setKey("");
      setKeyFailed(undefined);
      // The key was the blocker a failed Start named; Start checks again from here.
      setBlockers(undefined);
      setPhase("saved");
      return true;
    } catch (e) {
      setKeyFailed(message(e));
      setPhase("key-failed");
      return false;
    }
  };

  const submit = async () => {
    if (!step3Valid || phase !== "idle") return;
    setFields({});
    setBlockers(undefined);
    setPhase("adding");
    const path = name.trim();
    const paths = repos.map((repo) => repo.value.trim()).filter((repo) => repo !== "");
    const linear =
      source === "linear"
        ? {
            teamId: teamId.trim(),
            ...(linearProject.trim() === "" ? {} : { project: linearProject.trim() }),
          }
        : undefined;
    try {
      const project = await post<ProjectSummary>("/api/projects", {
        name: path,
        repos: paths,
        taskSource: source,
        ...(linear === undefined ? {} : { linear }),
      });
      setAdded(project);
      if (source === "linear") await saveKey(project, key.trim());
      else setPhase("saved");
    } catch (e) {
      setPhase("idle");
      const mapped = addFieldErrors(
        e instanceof ApiError
          ? {
              code: e.code,
              message: e.message,
              ...(e.fields === undefined ? {} : { fields: e.fields }),
            }
          : { message: message(e) },
        repos.map((repo) => repo.value),
      );
      setFields(mapped);
      if (mapped.name !== undefined) setStep(1);
      else if (mapped.repos !== undefined) setStep(2);
    }
  };

  const start = async () => {
    if (added === undefined || phase === "starting") return;
    setBlockers(undefined);
    setPhase("starting");
    try {
      await post(`/api/projects/${encodeURIComponent(added.name)}/start`, {});
      // The loop runs; a restart is never offered. The app selects the new Project.
      onAdded(added);
      onOpenChange(false);
    } catch (e) {
      setPhase(added === undefined ? "idle" : keyFailed === undefined ? "saved" : "key-failed");
      setBlockers(message(e));
    }
  };

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    // A path still on its way from the folder dialog holds the step (review R1).
    if (added !== undefined || choosingId !== undefined) return;
    if (step < 3) next();
    else void submit();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-lg gap-0"
        data-phase={phase}
        data-slot="add-dialog"
        data-step={step}
      >
        <DialogHeader className="pb-1">
          <DialogTitle>Add Project</DialogTitle>
          <DialogDescription>
            {added !== undefined
              ? "Start runs its checks and picks up its tasks."
              : step === 1
                ? `Step 1 of 3 · ${STEP_WORDS[0]}. Nothing runs until you Start.`
                : `Step ${step} of 3 · ${STEP_WORDS[step - 1]}.`}
          </DialogDescription>
        </DialogHeader>
        {/* A key save that failed keeps the step-3 form: the key stays in its field, the
            owner can retype it, and the dialog says what happened in one plain line. */}
        {added === undefined || keyFailed !== undefined ? (
          <form className="grid gap-4 px-5 pt-3 pb-4" id="add-project-form" onSubmit={onSubmit}>
            {step === 1 && (
              <div className="grid gap-2">
                <label className="font-medium text-sm" htmlFor={`name-${nameId}`}>
                  Name
                </label>
                <Input
                  aria-describedby={nameError ? `${nameId}-error` : `${nameId}-rule`}
                  aria-invalid={nameError ? true : undefined}
                  data-slot="add-name"
                  font="mono"
                  id={`name-${nameId}`}
                  onChange={(e) => {
                    setName(e.target.value);
                    // The rule error yields to the rule the typing now satisfies.
                    setFields((now) => {
                      if (now.name === undefined) return now;
                      const rest = { ...now };
                      delete rest.name;
                      return rest;
                    });
                  }}
                  placeholder="web"
                  ref={firstField}
                  spellCheck={false}
                  value={name}
                />
                {nameError ? (
                  <p
                    className="text-destructive-foreground text-xs"
                    data-field="name"
                    data-slot="add-error"
                    id={`${nameId}-error`}
                    role="alert"
                  >
                    {nameError}
                  </p>
                ) : (
                  <p
                    className="text-muted-foreground text-xs"
                    data-slot="add-name-rule"
                    id={`${nameId}-rule`}
                  >
                    {NAME_RULE}
                  </p>
                )}
              </div>
            )}
            {step === 2 && (
              <div className="grid gap-2">
                {repos.map((repo, index) => {
                  const id = `repo-${repo.id}-${nameId}`;
                  // The path rule and a folder dialog failure each keep their own line, so a
                  // rule error never hides the dialog's message (review R2).
                  const error = repoErrors[index];
                  const chooseError = chooseErrors[repo.id];
                  const described =
                    [error && `${id}-error`, chooseError && `${id}-choose-error`]
                      .filter(Boolean)
                      .join(" ") || undefined;
                  const choosing = choosingId === repo.id;
                  return (
                    <div
                      aria-busy={choosing || undefined}
                      className="grid gap-1"
                      data-slot="add-repo-row"
                      key={repo.id}
                    >
                      <label className="font-medium text-sm" htmlFor={id}>
                        {index === 0 ? "Repo path" : "Another repo path"}
                      </label>
                      <div className="flex items-center gap-2">
                        <Input
                          aria-describedby={described}
                          aria-invalid={error || chooseError ? true : undefined}
                          data-index={index}
                          data-slot="add-repo"
                          font="mono"
                          id={id}
                          onChange={(e) => setRepoAt(index, e.target.value)}
                          placeholder="/work/web"
                          ref={(el) => {
                            if (el === null) repoRefs.current.delete(repo.id);
                            else {
                              repoRefs.current.set(repo.id, el);
                              if (index === 0) firstField.current = el;
                            }
                          }}
                          spellCheck={false}
                          value={repo.value}
                        />
                        {canChoose && (
                          <Button
                            aria-busy={choosing || undefined}
                            aria-label={`Choose folder for repo ${index + 1}`}
                            data-slot="add-repo-choose"
                            disabled={choosingId !== undefined}
                            onClick={() => void chooseFolder(repo.id)}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            {choosing ? <Spinner /> : <FolderOpenIcon aria-hidden="true" />}
                            Choose folder
                          </Button>
                        )}
                        {index > 0 && (
                          <Button
                            aria-label={`Remove repo ${index + 1}`}
                            onClick={() => {
                              // The keyboard moves to the neighbour of the removed field.
                              const neighbour = repos[index + 1] ?? repos[index - 1];
                              setFocusRepoId(neighbour?.id);
                              setRepos((now) => now.filter((_, i) => i !== index));
                            }}
                            size="icon-sm"
                            type="button"
                            variant="ghost"
                          >
                            <XIcon aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                      {canChoose && (
                        // The spinner is hidden from screen readers; this line says it.
                        <span className="sr-only" data-slot="add-repo-choosing" role="status">
                          {choosing ? "The folder dialog is open." : ""}
                        </span>
                      )}
                      {error && (
                        <p
                          className="text-destructive-foreground text-xs"
                          data-field={`repo-${index}`}
                          data-slot="add-error"
                          id={`${id}-error`}
                          role="alert"
                        >
                          {error}
                        </p>
                      )}
                      {chooseError && (
                        <p
                          className="text-destructive-foreground text-xs"
                          data-field={`repo-${index}-dialog`}
                          data-slot="add-error"
                          id={`${id}-choose-error`}
                          role="alert"
                        >
                          {chooseError}
                        </p>
                      )}
                    </div>
                  );
                })}
                <div>
                  <Button
                    data-slot="add-repo-more"
                    onClick={() => {
                      const id = rowSeq.current;
                      rowSeq.current += 1;
                      setFocusRepoId(id);
                      setRepos((now) => [...now, { id, value: "" }]);
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <PlusIcon aria-hidden="true" />
                    Add another
                  </Button>
                </div>
                <p className="text-muted-foreground text-xs" data-slot="add-repo-note">
                  Choose a folder or type an absolute path.
                </p>
              </div>
            )}
            {step === 3 && (
              <div className="grid gap-3">
                <fieldset
                  className="grid gap-2"
                  data-slot="add-sources"
                  disabled={added !== undefined}
                >
                  <legend className="font-medium text-sm">Task source</legend>
                  <label
                    className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) has-checked:border-(--line-strong) has-checked:bg-(--raised) hover:bg-(--hover) focus-within:ring-2 focus-within:ring-ring"
                    data-slot="add-source-linear"
                  >
                    <input
                      checked={source === "linear"}
                      className="peer sr-only"
                      name="task-source"
                      onChange={() => setSource("linear")}
                      type="radio"
                      value="linear"
                    />
                    <ServiceLogo className="mt-0.5" service="linear" />
                    <span className="grid gap-0.5">
                      <span className="font-medium text-sm">Linear</span>
                      <span className="text-muted-foreground text-xs">
                        Issues come from a Linear team, with this Project's own key.
                      </span>
                    </span>
                    <span
                      aria-hidden="true"
                      className="mt-0.5 ml-auto grid size-4 shrink-0 place-items-center rounded-full border border-(--line-strong) after:size-2 after:rounded-full after:bg-foreground after:opacity-0 after:transition-opacity after:duration-(--dur-hover) after:ease-(--ease-out) peer-checked:after:opacity-100"
                      data-slot="add-source-mark"
                    />
                  </label>
                  <label
                    className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left outline-none transition-colors duration-(--dur-hover) ease-(--ease-out) has-checked:border-(--line-strong) has-checked:bg-(--raised) hover:bg-(--hover) focus-within:ring-2 focus-within:ring-ring"
                    data-slot="add-source-local"
                  >
                    <input
                      checked={source === "markdown"}
                      className="peer sr-only"
                      name="task-source"
                      onChange={() => setSource("markdown")}
                      type="radio"
                      value="markdown"
                    />
                    <FileTextIcon
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    />
                    <span className="grid gap-0.5">
                      <span className="font-medium text-sm">Local tasks</span>
                      <span className="text-muted-foreground text-xs">
                        Markdown files, no Linear connection.
                      </span>
                    </span>
                    <span
                      aria-hidden="true"
                      className="mt-0.5 ml-auto grid size-4 shrink-0 place-items-center rounded-full border border-(--line-strong) after:size-2 after:rounded-full after:bg-foreground after:opacity-0 after:transition-opacity after:duration-(--dur-hover) after:ease-(--ease-out) peer-checked:after:opacity-100"
                      data-slot="add-source-mark"
                    />
                  </label>
                </fieldset>
                {source === "linear" ? (
                  <div className="grid gap-2 rounded-lg border p-3">
                    <div className="grid gap-1">
                      <label className="font-medium text-sm" htmlFor={`key-${nameId}`}>
                        Linear API key
                      </label>
                      <Input
                        {...NO_MANAGER}
                        aria-describedby={`key-${nameId}-note`}
                        data-slot="add-key"
                        font="mono"
                        id={`key-${nameId}`}
                        onChange={(e) => setKey(e.target.value)}
                        placeholder="lin_api_…"
                        ref={firstField}
                        size="sm"
                        spellCheck={false}
                        type="password"
                        value={key}
                      />
                      <p
                        className="text-muted-foreground text-xs"
                        data-slot="add-key-note"
                        id={`key-${nameId}-note`}
                      >
                        Saved for this Project only, after it exists. It is never shown again.
                      </p>
                    </div>
                    <div className="grid gap-1">
                      <label className="font-medium text-sm" htmlFor={`team-${nameId}`}>
                        Team key
                      </label>
                      <Input
                        data-slot="add-team"
                        disabled={added !== undefined}
                        font="mono"
                        id={`team-${nameId}`}
                        onChange={(e) => setTeamId(e.target.value)}
                        placeholder="MET"
                        spellCheck={false}
                        value={teamId}
                      />
                    </div>
                    <div className="grid gap-1">
                      <label className="font-medium text-sm" htmlFor={`linear-project-${nameId}`}>
                        Linear project{" "}
                        <span className="font-normal text-muted-foreground">Optional</span>
                      </label>
                      <Input
                        data-slot="add-linear-project"
                        disabled={added !== undefined}
                        font="mono"
                        id={`linear-project-${nameId}`}
                        onChange={(e) => setLinearProject(e.target.value)}
                        placeholder="harnessd"
                        spellCheck={false}
                        value={linearProject}
                      />
                    </div>
                    {phase === "saving-key" && (
                      <p
                        className="flex items-center gap-2 text-muted-foreground text-xs"
                        role="status"
                      >
                        <Spinner />
                        Saving the Linear key…
                      </p>
                    )}
                  </div>
                ) : (
                  <p
                    className="rounded-lg border p-3 text-muted-foreground text-xs"
                    data-slot="add-local-note"
                  >
                    Local tasks live in{" "}
                    <span className="font-mono">&lt;repo&gt;/.harnessd/tasks/</span> in each repo.
                    Nothing else to set.
                  </p>
                )}
                {fields.form !== undefined && (
                  <p
                    className="text-destructive-foreground text-xs"
                    data-field="form"
                    data-slot="add-error"
                    role="alert"
                  >
                    {fields.form}
                  </p>
                )}
                {added !== undefined && keyFailed !== undefined && (
                  <div className="grid gap-2" data-slot="add-key-failed" role="alert">
                    <p className="text-destructive-foreground text-xs">
                      The Project is added, but saving its Linear key failed: {sentence(keyFailed)}{" "}
                      It stays in setup with the key as its blocker. Save the key again here, or
                      later in Settings, Connections.
                    </p>
                  </div>
                )}
                {added !== undefined && blockers !== undefined && (
                  <p
                    className="text-destructive-foreground text-xs"
                    data-slot="add-blockers"
                    role="alert"
                  >
                    {blockers}
                  </p>
                )}
              </div>
            )}
          </form>
        ) : (
          <div className="grid gap-3 px-5 pb-4" data-slot="add-saved">
            <p className="font-[550] text-sm">Project {added.name} is added.</p>
            {blockers !== undefined && (
              <p
                className="text-destructive-foreground text-xs"
                data-slot="add-blockers"
                role="alert"
              >
                {blockers}
              </p>
            )}
          </div>
        )}
        <div
          className="flex flex-col-reverse gap-2 rounded-b-[calc(var(--radius-2xl)-1px)] border-t bg-muted/72 px-5 py-3 sm:flex-row sm:justify-end"
          data-slot="add-footer"
        >
          {added === undefined && step > 1 && (
            <Button
              data-slot="add-back"
              onClick={() => {
                setFields({});
                setStep((now) => (now === 3 ? 2 : 1) as 1 | 2);
              }}
              size="sm"
              type="button"
              variant="ghost-muted"
            >
              Back
            </Button>
          )}
          {added === undefined && (
            <Button
              form="add-project-form"
              data-slot="add-next"
              // Step 2 stays clickable, so a click shows each path's inline rule error.
              disabled={
                choosingId !== undefined ||
                (step === 1 && !step1Valid) ||
                (step === 3 && (!step3Valid || phase !== "idle"))
              }
              size="sm"
              type="submit"
            >
              {phase === "adding" && <Spinner />}
              {step < 3 ? "Continue" : "Add Project"}
            </Button>
          )}
          {added !== undefined && (
            <Button
              data-slot="add-start"
              onClick={() => void start()}
              size="sm"
              // While the key save fails, the key is the way forward and Start steps back.
              variant={keyFailed !== undefined ? "outline" : "default"}
            >
              {phase === "starting" && <Spinner />}
              Start
            </Button>
          )}
          {added !== undefined && (
            <Button
              data-slot="add-later"
              onClick={() => onOpenChange(false)}
              size="sm"
              type="button"
              variant="ghost-muted"
            >
              Later
            </Button>
          )}
          {added !== undefined && keyFailed !== undefined && (
            <Button
              data-slot="add-key-retry"
              disabled={phase === "saving-key" || key.trim() === ""}
              onClick={() => {
                if (key.trim() !== "") void saveKey(added, key.trim());
              }}
              size="sm"
              type="button"
            >
              {phase === "saving-key" && <Spinner />}
              Save the key again
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
