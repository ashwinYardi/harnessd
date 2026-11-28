#!/usr/bin/env node
// The repo runs its tests with Node's built-in runner (`node --test`); it has no Vitest
// dependency. Some issue briefs name Vitest in their Verify commands, so this package
// provides a `vitest` bin that maps `vitest run <files>` to the repo's runner. It is an
// alias, not Vitest: `vitest run src/a.test.ts` becomes `node --test src/a.test.ts`.
import { spawn } from "node:child_process";

const files = process.argv.slice(2).filter((arg) => arg !== "run" && !arg.startsWith("-"));
// A parent `node --test` sets NODE_TEST_CONTEXT for its children; clear it so the runner
// actually starts instead of skipping the files as a recursive run.
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;
const child = spawn(process.execPath, ["--test", ...files], { stdio: "inherit", env });

child.on("exit", (code, signal) => {
  if (signal !== null) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
