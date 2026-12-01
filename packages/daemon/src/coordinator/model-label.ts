// The per-issue model label (MET-387, docs/CONFIG.md "Per-issue model label"). A Linear label
// `model:<harness>/<model>[/<effort>]` sets the harness, model and effort of a builder run.
import {
  effortsOf,
  type HarnessId,
  harnessName,
  isHarnessId,
  type ResolvedAgentConfig,
} from "@harnessd/shared";

/** What a valid label sets. `effort` is missing when the label names none. */
export interface ModelOverride {
  harness: HarnessId;
  model: string;
  effort?: string;
}

/** The read of one issue's labels. */
export interface ModelLabelRead {
  /** The valid override; missing when there is no label, or it is invalid or conflicting. */
  override?: ModelOverride;
  /** The label that was ignored, and why. */
  invalid?: { label: string; reason: string };
}

const PREFIX = /^model:/i;

/** Parses one label already known to start with `model:`. */
export function parseModelLabel(label: string): ModelOverride | { reason: string } {
  const rest = label.trim().replace(PREFIX, "").trim();
  const slash = rest.indexOf("/");
  const id = (slash === -1 ? rest : rest.slice(0, slash)).trim();
  if (!isHarnessId(id)) return { reason: `unknown harness "${id}"` };
  const tail = slash === -1 ? "" : rest.slice(slash + 1).trim();
  if (id === "opencode") {
    const parts = tail.split("/");
    if (parts.length !== 2 || parts.some((p) => p.trim() === "")) {
      return { reason: "opencode takes <provider>/<model>[#variant]" };
    }
    return { harness: id, model: tail };
  }
  const cut = tail.lastIndexOf("/");
  const model = (cut === -1 ? tail : tail.slice(0, cut)).trim();
  const effort = cut === -1 ? undefined : tail.slice(cut + 1).trim();
  if (model === "") return { reason: "empty model" };
  if (model.includes("/")) return { reason: "extra segment" };
  if (effort === undefined) return { harness: id, model };
  if (!effortsOf(id).includes(effort)) {
    return { reason: `effort "${effort}" is not one of ${effortsOf(id).join(", ")}` };
  }
  return { harness: id, model, effort };
}

/** Reads the `model:` labels of one issue. Two different labels conflict and cancel. */
export function readModelLabel(labels: readonly string[]): ModelLabelRead {
  const found = labels.map((l) => l.trim()).filter((l) => PREFIX.test(l));
  const distinct = [...new Set(found.map((l) => l.toLowerCase()))];
  const [first] = found;
  if (first === undefined) return {};
  if (distinct.length > 1) {
    return { invalid: { label: found.join(", "), reason: "conflicting model labels" } };
  }
  const parsed = parseModelLabel(first);
  if ("reason" in parsed) return { invalid: { label: first, reason: parsed.reason } };
  return { override: parsed };
}

/**
 * The override for a part: its own valid label wins over the parent's. An invalid label on
 * one issue does not hide the other's valid one.
 */
export function modelOverrideFor(
  part: readonly string[],
  parent: readonly string[],
): { override?: ModelOverride; invalid: Array<{ label: string; reason: string }> } {
  const own = readModelLabel(part);
  const up = readModelLabel(parent);
  const invalid = [own.invalid, up.invalid].filter((i) => i !== undefined);
  const override = own.override ?? up.override;
  return override === undefined ? { invalid } : { override, invalid };
}

/** The agent config a label sets for one builder run: the harness, model and effort only. */
export function withModelOverride(
  agent: ResolvedAgentConfig,
  override: ModelOverride,
): ResolvedAgentConfig {
  const { model: _model, effort: _effort, ...rest } = agent;
  const out: ResolvedAgentConfig = { ...rest, harness: override.harness, model: override.model };
  // A label with no effort runs the harness's configured default effort, if the config has one.
  const effort = override.effort ?? agent.harness_defaults?.[override.harness]?.effort;
  if (effort !== undefined) out.effort = effort;
  return out;
}

/**
 * The clause every run start line carries: the harness, model and effort the task passes to
 * the CLI. A missing model or effort reads "default" (MET-387).
 */
export function runClause(agent: ResolvedAgentConfig): string {
  return `${harnessName(agent.harness)}, ${agent.model || "default"}, ${agent.effort || "default"}`;
}
