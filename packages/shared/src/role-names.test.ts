import assert from "node:assert/strict";
import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PRESETS = ["coordinator", "backend", "frontend", "qa", "reviewer", "advisor"];
const PRESET_SET = new Set(PRESETS);
const KIND_SET = new Set(["builder", "reviewer", "qa", "advisor", "coordinator"]);

/** The preset module is the one source file that names a fixed role. */
const ALLOWED = new Set(["packages/shared/src/roles.ts"]);

/** Replaces comments with spaces, keeping string literals and line numbers (D-101 scan). */
function stripComments(text: string): string {
  const out = [...text];
  let state: "code" | "line" | "block" | "single" | "double" | "template" = "code";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";
    if (state === "code") {
      if (ch === "/" && next === "/") {
        state = "line";
        out[i] = " ";
        out[i + 1] = " ";
        i++;
      } else if (ch === "/" && next === "*") {
        state = "block";
        out[i] = " ";
        out[i + 1] = " ";
        i++;
      } else if (ch === '"') state = "double";
      else if (ch === "'") state = "single";
      else if (ch === "`") state = "template";
    } else if (state === "line") {
      if (ch === "\n") state = "code";
      else out[i] = " ";
    } else if (state === "block") {
      if (ch === "*" && next === "/") {
        out[i] = " ";
        out[i + 1] = " ";
        i++;
        state = "code";
      } else if (ch !== "\n") out[i] = " ";
    } else {
      if (ch === "\\") i++;
      else if (
        (state === "double" && ch === '"') ||
        (state === "single" && ch === "'") ||
        (state === "template" && ch === "`")
      ) {
        state = "code";
      }
    }
  }
  return out.join("");
}

const ROLE_ENDING = /(?:^|[^A-Za-z0-9_$])(?:role|roleName|Role|RoleName)\s*$/;
const ROLE_STARTING = /^\s*(?:[A-Za-z_$][\w$]*\??\.)*(?:role|roleName|Role|RoleName)\b/;
const NAME_ENDING = /(?:^|[^A-Za-z0-9_$])(?:name|agentName|agent)\s*$/;
const NAME_STARTING = /^\s*(?:[A-Za-z_$][\w$]*\??\.)*(?:name|agentName|agent)\b/;
const COMPARE = /(===|!==|==|!=)/g;
const LEGACY = /\b(AGENT_ROLES|PART_ROLES|isAgentRole|isPartRole)\b/g;
const PRESET_LIST = /\[\s*(?:["'][^"']*["']\s*,\s*)+["'][^"']*["']\s*,?\s*\]/g;
const SWITCH_ROLE = /\bswitch\s*\(([^)]*\brole\w*\b[^)]*)\)/;
const FIXED_STAGE_ARG = /\b(agentForRole|resolveAgentConfig)\s*\(\s*[^,]+,\s*["']([^"']+)["']/g;

function violationsOf(path: string, text: string): string[] {
  const code = stripComments(text);
  const out: string[] = [];
  const lines = code.split("\n");
  const original = text.split("\n");
  const lineOf = (index: number) => code.slice(0, index).split("\n").length;
  const report = (index: number, why: string) =>
    out.push(`${path}:${lineOf(index)}: ${why}: ${(original[lineOf(index) - 1] ?? "").trim()}`);

  for (const m of code.matchAll(LEGACY)) report(m.index ?? 0, `uses ${m[1]}`);

  // A fixed list of preset names, such as a role filter or a role order. A kind list
  // shares the names coordinator, qa and reviewer, so only a role-only name marks it.
  for (const m of code.matchAll(PRESET_LIST)) {
    const names = [...(m[0] ?? "").matchAll(/["']([^"']+)["']/g)].map((n) => n[1] ?? "");
    if (names.some((n) => PRESET_SET.has(n) && !KIND_SET.has(n))) {
      report(m.index ?? 0, "lists fixed role names");
    }
  }

  for (const m of code.matchAll(FIXED_STAGE_ARG)) {
    if (PRESET_SET.has(m[2] ?? "")) {
      report(m.index ?? 0, `passes the fixed role "${m[2]}" to ${m[1]}`);
    }
  }

  let switchRoleUntil = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const sw = SWITCH_ROLE.exec(line);
    if (sw && ROLE_ENDING.test(sw[1] ?? "")) switchRoleUntil = i;
    else if (switchRoleUntil !== -1 && /\bswitch\s*\(/.test(line)) switchRoleUntil = -1;
    if (switchRoleUntil !== -1) {
      const caseMatch = /\bcase\s+["']([^"']+)["']\s*:/.exec(line);
      if (caseMatch && PRESET_SET.has(caseMatch[1] ?? "")) {
        report(code.indexOf(line), `switches on a role to "${caseMatch[1]}"`);
      }
    }
  }

  for (const m of code.matchAll(COMPARE)) {
    const opStart = m.index ?? 0;
    const before = code.slice(Math.max(0, opStart - 120), opStart);
    const after = code.slice(opStart + (m[1]?.length ?? 0));
    const right = /^\s*["']([^"']+)["']/.exec(after);
    const left = /["']([^"']+)["']\s*$/.exec(before.trimEnd());
    if (right && PRESET_SET.has(right[1] ?? "") && ROLE_ENDING.test(before)) {
      report(opStart, `compares a role to "${right[1]}"`);
    }
    if (left && PRESET_SET.has(left[1] ?? "") && ROLE_STARTING.test(after)) {
      report(opStart, `compares "${left[1]}" to a role`);
    }
    if (right && PRESET_SET.has(right[1] ?? "") && NAME_ENDING.test(before)) {
      report(opStart, `compares an agent name to "${right[1]}"`);
    }
    if (left && PRESET_SET.has(left[1] ?? "") && NAME_STARTING.test(after)) {
      report(opStart, `compares "${left[1]}" to an agent name`);
    }
  }
  return out;
}

test("the role-name scan catches comparisons and fixed role tables", () => {
  assert.equal(violationsOf("x.ts", `if (agent.role === "coordinator") go();`).length, 1);
  assert.equal(violationsOf("x.ts", `if ("frontend" !== part.role) go();`).length, 1);
  assert.equal(violationsOf("x.ts", `if (agent.kind === "qa") go();`).length, 0);
  assert.equal(violationsOf("x.ts", `if (j === "frontend") go();`).length, 0);
  assert.equal(violationsOf("x.ts", `// agent.role === "qa"\nconst x = 1;`).length, 0);
  assert.equal(violationsOf("x.ts", `import { AGENT_ROLES } from "@harnessd/shared";`).length, 1);
  assert.equal(
    violationsOf("x.ts", `switch (part.role) {\n  case "reviewer":\n    break;\n}`).length,
    1,
  );
  assert.equal(violationsOf("x.ts", `agentForRole(config, "coordinator");`).length, 1);
  assert.equal(violationsOf("x.ts", `agentForKind(config, "coordinator");`).length, 0);
  assert.equal(violationsOf("x.ts", `resolveAgentConfig(config, "qa");`).length, 1);
  assert.equal(violationsOf("x.ts", `if (agent.name === "coordinator") go();`).length, 1);
  assert.equal(violationsOf("x.ts", `if ("reviewer" !== found.name) go();`).length, 1);
  assert.equal(violationsOf("x.ts", `if (agent === "coordinator") go();`).length, 1);
  assert.equal(violationsOf("x.ts", `if (agent.kind === "coordinator") go();`).length, 0);
  assert.equal(violationsOf("x.ts", `const ROLES = ["coordinator", "backend", "qa"];`).length, 1);
  assert.equal(violationsOf("x.ts", `const KINDS = ["coordinator", "builder", "qa"];`).length, 0);
  assert.equal(violationsOf("x.ts", `const pair = ["backend", "frontend"];`).length, 1);
  assert.equal(violationsOf("x.ts", `const xs = ["a", "qa", "b"];`).length, 0);
});

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...(await sourceFiles(path)));
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.test\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(path);
    }
  }
  return out;
}

test("no source outside the presets module compares fixed role names (MET-1064, MET-1065)", async () => {
  const roots = [
    "packages/cli/src",
    "packages/daemon/src",
    "packages/shared/src",
    "packages/ui/src",
    "packages/ui/app/src",
  ];
  const files: string[] = [];
  for (const dir of roots) files.push(...(await sourceFiles(join(ROOT, dir))));
  const findings: string[] = [];
  for (const file of files.sort()) {
    const rel = relative(ROOT, file).split(sep).join("/");
    if (ALLOWED.has(rel)) continue;
    const text = await readFile(file, "utf8");
    findings.push(...violationsOf(rel, text));
  }
  assert.deepEqual(
    findings,
    [],
    `Fixed role names found outside the presets:\n${findings.join("\n")}`,
  );
});
