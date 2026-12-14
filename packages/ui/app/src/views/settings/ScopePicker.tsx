// The Settings scope picker (MET-1037, D-091): Global first, then each Project in name
// order, or the repo in the legacy loop. A Base UI select at the top of Settings: it opens
// by keyboard and shows the focus ring. The scope decides which pages and fields show.
import { useId } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select.tsx";
import { type SettingsScope, scopeKey, scopeName } from "./scope.ts";

/** One muted word after a scope's name, so the list reads as layers. */
const KIND: Record<SettingsScope["kind"], string> = {
  global: "Shared",
  project: "Project",
  repo: "Repo",
};

export function ScopePicker({
  options,
  value,
  onChange,
}: {
  options: readonly SettingsScope[];
  value: SettingsScope;
  onChange: (scope: SettingsScope) => void;
}) {
  const labelId = useId();
  const byKey = new Map(options.map((o) => [scopeKey(o), o]));
  return (
    <div className="flex items-center gap-2" data-slot="settings-scope">
      <span className="text-muted-foreground text-sm" id={labelId}>
        Scope
      </span>
      <Select
        onValueChange={(key) => {
          const next = byKey.get(String(key));
          if (next) onChange(next);
        }}
        value={scopeKey(value)}
      >
        <SelectTrigger aria-labelledby={labelId} className="w-auto min-w-48 max-w-64">
          <SelectValue>
            {(key: string) => {
              const scope = byKey.get(key) ?? value;
              return (
                <>
                  <span className="truncate font-medium">{scopeName(scope)}</span>
                  <span className="shrink-0 whitespace-nowrap text-muted-foreground text-xs">
                    {KIND[scope.kind]}
                  </span>
                </>
              );
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {options.map((o) => (
            <SelectItem key={scopeKey(o)} value={scopeKey(o)}>
              <span className="min-w-0 truncate" data-slot="scope-name">
                {scopeName(o)}
              </span>
              <span className="ms-auto shrink-0 whitespace-nowrap ps-3 text-muted-foreground text-xs">
                {KIND[o.kind]}
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
