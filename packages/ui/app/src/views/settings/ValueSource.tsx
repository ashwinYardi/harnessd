// Where a Settings field's value comes from (MET-1037, D-091): a small muted label next to
// the field, such as "from Project". The label is always readable; hover or keyboard focus
// shows the file in the mono face. Settings provides the scope's sources map; with none
// (the legacy repo scope has no sources route), no label renders.
import type { ConfigValueSource } from "@harnessd/shared";
import { createContext, useContext } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip.tsx";
import { cn } from "../../lib/cn.ts";

export interface ValueSources {
  /** Dotted config path to its layer, as the sources route answers. */
  sources: Readonly<Record<string, ConfigValueSource>>;
  /** The Project the scope shows, for its config.toml path; none in Global scope. */
  project?: string | undefined;
  /** Reads the map again after a save moves a value to another layer. */
  reload: () => void;
}

export const ValueSourcesContext = createContext<ValueSources | undefined>(undefined);

/** The sources of the scope Settings shows, or undefined outside one. */
export function useValueSources(): ValueSources | undefined {
  return useContext(ValueSourcesContext);
}

const LABEL: Record<ConfigValueSource, string> = {
  global: "from global",
  project: "from Project",
  repo: "from repo",
  agent: "from agent file",
  default: "default",
};

/** The file a layer reads. An agent field names its agents/<name>.md. */
export function sourcePath(
  source: ConfigValueSource,
  field: string,
  project: string | undefined,
): string {
  switch (source) {
    case "global":
      return "~/.harnessd/config.toml";
    case "project":
      return project === undefined
        ? "the Project's config.toml"
        : `~/.harnessd/projects/${project}/config.toml`;
    case "repo":
      return ".harnessd/config.toml in the repo";
    case "agent":
      return `agents/${/^agents\.([^.]+)\./.exec(field)?.[1] ?? "<name>"}.md`;
    case "default":
      return "No file sets it; harnessd's default";
  }
}

/** The field's layer, or undefined when the map has no entry. */
export function useFieldSource(field: string): ConfigValueSource | undefined {
  return useValueSources()?.sources[field];
}

export function ValueSource({ field, className }: { field: string; className?: string }) {
  const sources = useValueSources();
  const source = sources?.sources[field];
  if (sources === undefined || source === undefined) return null;
  const path = sourcePath(source, field, sources.project);
  return (
    <Tooltip>
      <TooltipTrigger
        className={cn(
          "inline-flex shrink-0 cursor-default whitespace-nowrap -mx-1 border-0 bg-transparent px-1 py-0 rounded-sm text-muted-foreground text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
        data-slot="value-source"
        data-source={source}
        type="button"
      >
        <span data-slot="value-source-label">{LABEL[source]}</span>
        <span className="sr-only">, {path}</span>
      </TooltipTrigger>
      <TooltipContent className="font-mono">{path}</TooltipContent>
    </Tooltip>
  );
}
