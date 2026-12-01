import { type EscalationTrigger, isEscalationTrigger, isRecord } from "@harnessd/shared";

export interface OwnerGate {
  question: string;
  trigger: EscalationTrigger;
  options?: string[];
  recommendation?: string;
}

export function parseOwnerGate(raw: unknown): OwnerGate | undefined {
  if (!isRecord(raw)) return undefined;
  const { question, trigger, options, recommendation } = raw;
  if (
    Object.keys(raw).some(
      (key) => !["question", "trigger", "options", "recommendation"].includes(key),
    ) ||
    !nonEmpty(question) ||
    typeof trigger !== "string" ||
    !isEscalationTrigger(trigger) ||
    (options !== undefined &&
      (!Array.isArray(options) || options.length === 0 || !options.every(nonEmpty))) ||
    (recommendation !== undefined && !nonEmpty(recommendation))
  )
    return undefined;
  return {
    question: question.trim(),
    trigger,
    ...(options === undefined ? {} : { options: options.map((option) => option.trim()) }),
    ...(recommendation === undefined ? {} : { recommendation: recommendation.trim() }),
  };
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

export const OWNER_GATE_HEADING = "**Owner gate**";

export function formatOwnerGate(gate: OwnerGate): string {
  const lines = [
    OWNER_GATE_HEADING,
    "",
    `Question: ${JSON.stringify(gate.question)}`,
    `Trigger: ${gate.trigger}`,
  ];
  if (gate.options !== undefined) lines.push(`Options: ${JSON.stringify(gate.options)}`);
  if (gate.recommendation !== undefined)
    lines.push(`Recommendation: ${JSON.stringify(gate.recommendation)}`);
  return lines.join("\n");
}

/** A fenced code block's opening or closing run: three or more backticks or tildes. */
const FENCE_RUN = /^ {0,3}(`{3,}|~{3,})/;

/**
 * The fence a line opens, when it opens one (PR review R1): three or more backticks or
 * tildes, at most three spaces in. A backtick fence's info string cannot hold a backtick,
 * so a stray fence in prose stays prose.
 */
function openedFence(body: string): { char: string; length: number } | undefined {
  const run = FENCE_RUN.exec(body);
  const marks = run?.[1];
  if (run === null || marks === undefined) return undefined;
  // A backtick fence's info string cannot hold a backtick, or the line is plain content.
  if (marks.charAt(0) === "`" && body.slice(run[0].length).includes("`")) return undefined;
  return { char: marks.charAt(0), length: marks.length };
}

/**
 * Whether a line closes an open fence (PR review R1): the same character as the opening
 * run, at least as long, and nothing after it but whitespace — so a `# Setup` comment or a
 * nested example inside the block cannot end it.
 */
function closesFence(body: string, open: { char: string; length: number }): boolean {
  const run = FENCE_RUN.exec(body);
  const marks = run?.[1];
  if (run === null || marks === undefined) return false;
  if (marks.charAt(0) !== open.char || marks.length < open.length) return false;
  return /^[ \t]*$/.test(body.slice(run[0].length));
}

/** Lines and offsets outside Markdown fenced code blocks. */
export function* unfencedLines(body: string): Generator<{ line: string; start: number }> {
  let fence: ReturnType<typeof openedFence>;
  let start = 0;
  for (const raw of body.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (fence !== undefined) {
      if (closesFence(line, fence)) fence = undefined;
    } else {
      fence = openedFence(line);
      if (fence === undefined) yield { line, start };
    }
    start += raw.length + 1;
  }
}

const HEADING_LINE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const OWNER_ANSWERS_LINE = /^ {0,3}###[ \t]+Owner answers(?:[ \t]+#+)?[ \t]*$/;

export function ownerAnswersSection(
  body: string,
): { headingEnd: number; sectionEnd: number | null } | undefined {
  let headingEnd: number | undefined;
  for (const { line, start } of unfencedLines(body)) {
    if (headingEnd === undefined) {
      if (OWNER_ANSWERS_LINE.test(line)) headingEnd = start + line.length;
    } else if (HEADING_LINE.test(line)) {
      return { headingEnd, sectionEnd: start };
    }
  }
  return headingEnd === undefined ? undefined : { headingEnd, sectionEnd: null };
}

/** A non-empty answer to this exact question, outside fenced examples. */
export function readOwnerAnswer(body: string, question: string): string | undefined {
  const section = ownerAnswersSection(body);
  if (section === undefined) return undefined;
  const content = body
    .slice(section.headingEnd, section.sectionEnd ?? undefined)
    .replace(/\r\n/g, "\n");
  const expected = question.replace(/\r\n/g, "\n").trim();
  let answerStart: number | undefined;
  for (const { line, start } of unfencedLines(content)) {
    if (answerStart !== undefined && line.startsWith("- ") && line.includes(" →")) {
      const answer = content.slice(answerStart, start).trim();
      if (answer !== "") return answer;
      answerStart = undefined;
    }
    if (answerStart !== undefined) continue;
    const bullet = /^-[ \t]+/.exec(line);
    if (bullet === null) continue;
    const questionStart = start + bullet[0].length;
    if (!content.startsWith(expected, questionStart)) continue;
    const questionEnd = questionStart + expected.length;
    // The entry must start its answer on the arrow's line. Preserve continuation
    // text only after that line establishes a real answer.
    const separator = /^[ \t]*→[ \t]+(?=\S)/.exec(content.slice(questionEnd));
    if (separator !== null) answerStart = questionEnd + separator[0].length;
  }
  return answerStart === undefined ? undefined : content.slice(answerStart).trim() || undefined;
}

type OwnerGateState =
  | { status: "not gated" | "answered" }
  | { status: "waiting"; gate?: OwnerGate | undefined };

export function readOwnerGate(body: string): OwnerGateState {
  const fields: Record<string, unknown> = {};
  let gated = false;
  for (const { line } of unfencedLines(body)) {
    if (!gated) {
      gated = line.trim() === OWNER_GATE_HEADING;
      continue;
    }
    if (HEADING_LINE.test(line) || /^\*\*[^*]+\*\*/.test(line.trim())) break;
    const field = /^(Question|Trigger|Options|Recommendation): (.*)$/.exec(line);
    if (field === null) continue;
    const [, label = "", value = ""] = field;
    try {
      fields[label.toLowerCase()] = label === "Trigger" ? value.trim() : JSON.parse(value);
    } catch {
      return { status: "waiting" };
    }
  }
  if (!gated) return { status: "not gated" };
  const gate = parseOwnerGate(fields);
  if (gate !== undefined && readOwnerAnswer(body, gate.question) !== undefined) {
    return { status: "answered" };
  }
  return { status: "waiting", gate };
}
