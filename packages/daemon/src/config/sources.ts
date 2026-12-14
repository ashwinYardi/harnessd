// Where each merged config value comes from (MET-1037, D-091, D-098). It walks the same
// layers the config loader merges and reports the source in the same merge pass.
import type { ConfigLayer, ConfigValueSource } from "@harnessd/shared";
import { type LoadConfigOptions, loadConfigLayers } from "./load.ts";
import { mergeLayersWithSources } from "./merge.ts";

/** Dotted config path to source. `agent` means the value came from agents/<name>.md. */
export type ConfigSources = Record<string, ConfigValueSource>;

/** Loads global, Project and repo layers and returns each value's source (MET-1037). */
export async function loadConfigSources(options: LoadConfigOptions): Promise<ConfigSources> {
  return sourcesFromLayers(await loadConfigLayers(options));
}

/** The sources map for layers already loaded in global, Project, repo order. */
export function sourcesFromLayers(layers: readonly ConfigLayer[]): ConfigSources {
  return mergeLayersWithSources(layers).sources;
}
