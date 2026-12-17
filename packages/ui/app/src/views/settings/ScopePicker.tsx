// The Settings scope picker (MET-1037, D-091; MET-1093): two views, Global and Project.
// The Project view has a Project Select beside the segments: each Project in name order, or
// the repo alone and disabled in the legacy loop. The view decides which pages and fields
// show. Keys reach both controls; the pressed segment sits on the raised fill.
import { useId } from "react";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select.tsx";
import { cn } from "../../lib/cn.ts";
import {
  projectChoices,
  type SettingsScope,
  type SettingsView,
  scopeKey,
  scopeName,
  scopeView,
  viewTarget,
} from "./scope.ts";

const VIEWS: ReadonlyArray<{ view: SettingsView; label: string }> = [
  { view: "global", label: "Global" },
  { view: "project", label: "Project" },
];

export function ScopePicker({
  value,
  projects,
  selected,
  repo,
  onChange,
}: {
  value: SettingsScope;
  projects: readonly string[];
  selected: string | undefined;
  repo: string;
  onChange: (scope: SettingsScope) => void;
}) {
  const labelId = useId();
  const triggerId = useId();
  const choices = projectChoices(projects, repo);
  const byKey = new Map(choices.options.map((o) => [scopeKey(o), o]));
  const view = scopeView(value);
  return (
    <div className="flex flex-wrap items-center gap-2" data-slot="settings-scope">
      {/* biome-ignore lint/a11y/useSemanticElements: a styled two-button toggle beside the Project select */}
      <div
        aria-label="Settings view"
        className="inline-flex items-center gap-0.5 rounded-lg border bg-card p-0.5"
        data-slot="settings-view"
        role="group"
      >
        {VIEWS.map(({ view: v, label }) => {
          const pressed = view === v;
          return (
            <button
              aria-pressed={pressed}
              className={cn(
                "inline-flex min-h-7 cursor-pointer items-center rounded-md px-2.5 font-medium text-sm outline-none transition-[color,background-color,box-shadow] duration-(--dur-hover) ease-(--ease-out) focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none pointer-coarse:min-h-11",
                pressed
                  ? "bg-[var(--raised)] text-foreground shadow-[var(--shadow-1)]"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
              data-view={v}
              key={v}
              onClick={() => onChange(viewTarget(v, projects, selected, repo))}
              type="button"
            >
              {label}
            </button>
          );
        })}
      </div>
      {view === "project" && (
        <div className="flex items-center gap-2" data-slot="settings-project">
          <label className="text-muted-foreground text-sm" htmlFor={triggerId} id={labelId}>
            Project
          </label>
          <Select
            disabled={choices.disabled}
            onValueChange={(key) => {
              const next = byKey.get(String(key));
              if (next) onChange(next);
            }}
            value={scopeKey(value)}
          >
            <SelectTrigger
              aria-labelledby={labelId}
              className="w-auto min-w-40 max-w-64"
              id={triggerId}
            >
              <SelectValue>
                {(key: string) => {
                  const scope = byKey.get(key) ?? value;
                  return <span className="truncate font-medium">{scopeName(scope)}</span>;
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {choices.options.map((o) => (
                <SelectItem key={scopeKey(o)} value={scopeKey(o)}>
                  <span className="min-w-0 truncate" data-slot="scope-name">
                    {scopeName(o)}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </div>
  );
}
