// The default skill pack (D-016): the skills `harnessd init` installs into
// ~/.harnessd/skills/. The build copies them from the repo's .claude/skills/ (see
// VENDORED.md there) into dist/pack/, so init needs no network and the pin is the
// package version plus the commits below. See docs/CONFIG.md "Skills".
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NATIVE_DIR, PACK_MARKER } from "@harnessd/daemon";
import type { HookEvents } from "@harnessd/shared";

/** One default skill and the upstream commit this harnessd ships. */
export interface PackSkill {
  name: string;
  /** `owner/name` on GitHub. */
  upstream: string;
  commit: string;
  /** The upstream release, when it has one. */
  version?: string;
}

/**
 * The layout of a pack skill folder. init copies a folder again, at the same commit,
 * when its marker names an older format. 2 added `.harnessd-native/` (MET-30).
 */
export const PACK_FORMAT = 2;

// biome-ignore lint/suspicious/noTemplateCurlyInString: a variable the hook shell expands, not JS.
const IMPECCABLE_LAUNCHER = "${CLAUDE_PROJECT_DIR}/.claude/skills/impeccable/scripts/impeccable";
const claudeHook = (timeout: number, statusMessage: string) => ({
  type: "command",
  command: `[ ! -f "${IMPECCABLE_LAUNCHER}" ] || "${IMPECCABLE_LAUNCHER}" hook`,
  timeout,
  statusMessage,
});
const codexHook = (timeout: number, statusMessage: string) => ({
  type: "command",
  command: '".agents/skills/impeccable/scripts/impeccable" hook',
  commandWindows:
    'cmd /c if exist ".agents\\skills\\impeccable\\scripts\\impeccable.cmd" ".agents\\skills\\impeccable\\scripts\\impeccable.cmd" hook',
  timeout,
  statusMessage,
});

/**
 * Impeccable's design hook, as `npx impeccable@4.10.0 install --providers=claude,codex`
 * writes it (Claude Code moved into the shared `.claude/settings.json`). A test checks the
 * Claude Code part against the repo's `.claude/settings.json`.
 */
export const IMPECCABLE_HOOKS: { claude: HookEvents; codex: HookEvents } = {
  claude: {
    SessionStart: [{ hooks: [claudeHook(5, "Preparing build session")] }],
    PostToolUse: [{ matcher: "Edit|Write", hooks: [claudeHook(5, "Checking UI changes")] }],
    Stop: [{ hooks: [claudeHook(30, "Design deep pass")] }],
  },
  codex: {
    PostToolUse: [
      { matcher: "Edit|Write|apply_patch", hooks: [codexHook(5, "Checking UI changes")] },
    ],
    Stop: [{ hooks: [codexHook(30, "Design deep pass")] }],
  },
};

/** The manifest file in the pack folder: a JSON array of PackSkill. */
export const PACK_MANIFEST = "pack.json";

const MATT = { upstream: "mattpocock/skills", commit: "abeeaf95660ba9e8b7c753eb38f441ca707a8823" };
const MATT_LICENCE = "LICENSE-mattpocock-skills";

/** Keep in step with .claude/skills/VENDORED.md; a test checks it. */
export const PACK: readonly PackSkill[] = [
  ...[
    "code-review",
    "codebase-design",
    "diagnosing-bugs",
    "domain-modeling",
    "grill-with-docs",
    "grilling",
    "implement",
    "improve-codebase-architecture",
    "prototype",
    "research",
    "tdd",
    "to-spec",
    "to-tickets",
  ].map((name) => ({ name, ...MATT })),
  {
    name: "impeccable",
    upstream: "pbakaus/impeccable",
    commit: "b49177d32788f2dc585c42831d845dacf1ebed2c",
    version: "4.10.0",
  },
];

/** Where the pack keeps harnessd's own templates; not a skill folder, so init never installs it. */
export const PACK_TEMPLATES = "templates";

/**
 * harnessd's first version of a repo's `verify-app` skill (D-065). `harnessd init` writes it
 * into a workspace repo that has none. A builder uses it to prove each Done-when item.
 */
export const VERIFY_APP_SKILL = `---
name: verify-app
description: Launch this repo's app, check that it is healthy, drive the changed flow and record one proof per Done-when item. Use before you write the Evidence section of your last message.
---

# verify-app

harnessd wrote this first version. Edit each section for this app, and keep the five sections.

## Launch
- Install and build: \`pnpm install && pnpm build\`.
- Start the app on a free port: \`PORT=4000 pnpm start\`.
- Wait until the health check below passes. Stop after 2 minutes.

## Doctor
- Health: \`curl -fsS http://127.0.0.1:4000/health\` exits 0.
- If the app does not start, record the last 20 lines of its output and stop.

## Drive
- Run the tests for the changed code first: \`pnpm test\`.
- Then drive the changed flow in the running app:
  - a web app: open the changed screens at 1280x800 and 390x844, and save a screenshot of each;
  - an API: send each changed request with curl and keep the response;
  - a CLI: run each changed command and keep its output.

## Evidence
End your last message with an \`## Evidence\` section. Add one numbered entry per Done-when item, in the brief's order:

\`\`\`text
1. <item>: \`<command>\` → <result>
2. <item>: screenshot <path>
3. <item>: <short note>
\`\`\`

harnessd checks the section before review. A PR that misses an item goes back to you once.

## Cleanup
- Stop every process you started, with its whole process tree.
- Delete temporary files and folders you made.
- Leave the worktree with only the change and its tests.
`;

/**
 * Adds impeccable's hook and its Claude Code agents (`<vendoredDir>/../agents/impeccable-*.md`,
 * from the same upstream commit) to the skill's `.harnessd-native/` folder.
 */
async function addImpeccableNative(vendoredDir: string, dest: string): Promise<void> {
  const native = join(dest, NATIVE_DIR);
  const agentsDir = join(vendoredDir, "..", "agents");
  await mkdir(join(native, "claude-agents"), { recursive: true });
  await writeFile(join(native, "hooks.json"), `${JSON.stringify(IMPECCABLE_HOOKS, null, 2)}\n`);
  for (const name of await readdir(agentsDir)) {
    if (!name.startsWith("impeccable-") || !name.endsWith(".md")) continue;
    await cp(join(agentsDir, name), join(native, "claude-agents", name));
  }
}

/**
 * Copies each pack skill's whole folder from `vendoredDir` to `outDir`, adds its
 * upstream licence as LICENSE where the folder has none, adds impeccable's harness
 * files, writes the marker, the verify-app template and the manifest. `outDir` is replaced.
 */
export async function buildPack(vendoredDir: string, outDir: string): Promise<void> {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  for (const skill of PACK) {
    const dest = join(outDir, skill.name);
    await cp(join(vendoredDir, skill.name), dest, { recursive: true });
    if (skill.upstream === MATT.upstream) {
      await cp(join(vendoredDir, MATT_LICENCE), join(dest, "LICENSE"), { force: false });
    }
    if (skill.name === "impeccable") await addImpeccableNative(vendoredDir, dest);
    const marker = { upstream: skill.upstream, commit: skill.commit, format: PACK_FORMAT };
    await writeFile(join(dest, PACK_MARKER), `${JSON.stringify(marker)}\n`);
  }
  await mkdir(join(outDir, PACK_TEMPLATES, "verify-app"), { recursive: true });
  await writeFile(join(outDir, PACK_TEMPLATES, "verify-app", "SKILL.md"), VERIFY_APP_SKILL);
  await writeFile(join(outDir, PACK_MANIFEST), `${JSON.stringify(PACK, null, 2)}\n`);
}
