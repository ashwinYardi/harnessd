#!/usr/bin/env node
// Stand-in for the Grok Build CLI in adapter and loop tests. It records its argv and the
// isolation environment, replays one streaming-json fixture, and exits. Selected by `bin` or
// HARNESSD_GROK_BIN like the other fake CLIs.
//
// FAKE_GROK_FIXTURE: absolute path to a JSONL fixture (default grok/${FAKE_GROK_CASE}.jsonl).
// FAKE_GROK_CASE: success (default), text-only, tools, usage-limit, auth-error, turn-cap.
// FAKE_GROK_EXIT / FAKE_GROK_STDERR: exit code (default 0) and one stderr line.
// FAKE_GROK_HANG=1: keep running after the fixture, for turn-cap, timeout and cancel tests.
// FAKE_GROK_BUILD=<name>: write a file in the cwd, for the loop ship test.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;
if (env.FAKE_GROK_RECORD) {
  const home = env.GROK_HOME ?? null;
  writeFileSync(
    env.FAKE_GROK_RECORD,
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      grokHome: home,
      grokHomeEntries: home !== null && existsSync(home) ? readdirSync(home).sort() : null,
      disableAutoupdater: env.GROK_DISABLE_AUTOUPDATER ?? null,
      claudeSkills: env.GROK_CLAUDE_SKILLS_ENABLED ?? null,
      claudeRules: env.GROK_CLAUDE_RULES_ENABLED ?? null,
      claudeAgents: env.GROK_CLAUDE_AGENTS_ENABLED ?? null,
      claudeMcps: env.GROK_CLAUDE_MCPS_ENABLED ?? null,
      claudeHooks: env.GROK_CLAUDE_HOOKS_ENABLED ?? null,
      cursorSkills: env.GROK_CURSOR_SKILLS_ENABLED ?? null,
      xaiApiKey: env.XAI_API_KEY ?? null,
      pwd: env.PWD ?? null,
    }),
  );
}
const here = dirname(fileURLToPath(import.meta.url));
const fixture =
  env.FAKE_GROK_FIXTURE ?? join(here, "grok", `${env.FAKE_GROK_CASE ?? "success"}.jsonl`);
if (env.FAKE_GROK_BUILD) {
  writeFileSync(join(process.cwd(), env.FAKE_GROK_BUILD), "built by the fake grok CLI\n");
}
if (existsSync(fixture)) process.stdout.write(readFileSync(fixture, "utf8"));
if (env.FAKE_GROK_STDERR) process.stderr.write(`${env.FAKE_GROK_STDERR}\n`);
if (env.FAKE_GROK_HANG === "1") setInterval(() => {}, 1000);
else process.exitCode = Number(env.FAKE_GROK_EXIT ?? "0");
