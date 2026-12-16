import type { Call, Issue, LinkedIssue, RoleName } from "@harnessd/shared";
import { BUILDER_PLAN_RULE_LINES } from "./dispatch.ts";
import type { PlanPart } from "./plan.ts";
import { partDoneWhen, readPartLevel, resolvePartCalls } from "./split.ts";

/** Where the plan goes in a part worktree (D-109). */
export const PLAN_FILE = ".harnessd/plan.md";
/** Re-plans one part may get before Needs input (D-109). */
export const MAX_REPLANS = 2;
/** The fixed start of a builder report that says the plan is wrong (D-109). */
export const PLAN_WRONG_MARKER = "plan wrong:";
/** The fixed start of a builder report that says the environment blocks the run (D-109). */
export const BLOCKED_MARKER = "blocked:";

/** One part's stored build plan in loop.json (D-109). */
export interface PartPlanRecord {
  parentId: string;
  parentKey: string;
  /** The part's issue key. */
  key: string;
  /** 0-based position in the plan order. */
  index: number;
  plan: PlanPart;
  /** The parent Done-when items the part covers, as text. */
  doneWhen: string[];
  /** The grill calls the part names, resolved. */
  calls: Call[];
  /** 1 at the split, plus 1 per re-plan. */
  version: number;
  /** ISO time of this version. */
  at: string;
  /** Re-plans done so far. Missing means 0. */
  replans?: number;
  /** A builder plan-wrong report that waits for the architect. */
  pending?: { reason: string; at: string };
}

function markerReason(finalText: string | undefined, marker: string): string | undefined {
  if (finalText === undefined) return undefined;
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}\\s*(\\S.*)$`, "i");
  for (const line of finalText.split(/\r?\n/)) {
    const match = pattern.exec(line.trim());
    if (match?.[1] !== undefined) return match[1].trim();
  }
  return undefined;
}

/** The reason after `plan wrong:` at the start of any line, else undefined. */
export function planWrongReason(finalText: string | undefined): string | undefined {
  return markerReason(finalText, PLAN_WRONG_MARKER);
}

/** The reason after `blocked:` at the start of any line, else undefined. */
export function blockedReason(finalText: string | undefined): string | undefined {
  return markerReason(finalText, BLOCKED_MARKER);
}

/** The stored records for the parts a split just made or reused, by part id. */
export function partPlansAtSplit(input: {
  parent: Issue;
  plan: readonly PlanPart[];
  parts: readonly LinkedIssue[];
  calls: readonly Call[];
  at: string;
  roleOverride?: RoleName;
}): Record<string, PartPlanRecord> {
  const out: Record<string, PartPlanRecord> = {};
  for (let i = 0; i < input.parts.length; i++) {
    const part = input.parts[i];
    const planned = input.plan[i];
    if (part === undefined || planned === undefined) continue;
    out[part.id] = {
      parentId: input.parent.id,
      parentKey: input.parent.key,
      key: part.key,
      index: i,
      plan: {
        ...planned,
        role: input.roleOverride ?? planned.role,
        level: readPartLevel(part.description),
      },
      doneWhen: partDoneWhen(input.parent, planned),
      calls: resolvePartCalls(planned, input.calls),
      version: 1,
      at: input.at,
    };
  }
  return out;
}

/** The plan.md text a builder worktree gets. */
export function formatPlanMarkdown(record: PartPlanRecord): string {
  const plan = record.plan;
  const lines = [
    `# Build plan: ${record.key} (plan v${record.version})`,
    `Part of ${record.parentKey}. Role: ${plan.role}. Level: ${plan.level ?? "senior"}. Size: ${plan.size}.`,
    "",
    "## Goal",
    plan.goal,
    "",
    "## Done when",
    ...(record.doneWhen.length === 0 ? ["(none)"] : record.doneWhen.map((item) => `- [ ] ${item}`)),
    "",
    "## Files",
    ...(plan.files.length === 0 ? ["(none)"] : plan.files.map((file) => `- ${file}`)),
    "",
    "## Signatures",
    ...((plan.signatures ?? []).length === 0
      ? ["(none)"]
      : (plan.signatures ?? []).map((entry) => `- ${entry}`)),
    "",
    "## Steps",
    ...(plan.steps.length === 0 ? ["(none)"] : plan.steps.map((step, i) => `${i + 1}. ${step}`)),
    "",
    "## Tests first",
    ...((plan.tests ?? []).length === 0
      ? ["(none)"]
      : (plan.tests ?? []).map((test, i) => `${i + 1}. ${test}`)),
    "",
    "## Verify",
    ...(plan.verify.length === 0
      ? ["(none)"]
      : plan.verify.map((check) => `- \`${check.run}\` → ${check.expect}`)),
    "",
    "## Out of scope",
    plan.outOfScope,
    "",
    "## Do not touch",
    ...((plan.doNotTouch ?? []).length === 0
      ? ["(none)"]
      : (plan.doNotTouch ?? []).map((entry) => `- ${entry}`)),
    "",
  ];
  if ((plan.decisions ?? []).length > 0) {
    lines.push(
      "## Decisions",
      ...(plan.decisions ?? []).map((decision) => `- ${decision.id}: ${decision.line}`),
      "",
    );
  }
  lines.push("## Rules (D-109)", ...BUILDER_PLAN_RULE_LINES);
  return `${lines.join("\n")}\n`;
}
