#!/usr/bin/env node
// Stand-in for the `gh` CLI in the PR diff route tests (MET-472). It replays recorded
// output from FAKE_GH_PR_DIFF_DIR:
//   view.json    `gh pr view <n> --json files,headRefOid,state,baseRefName,url`
//   status.json  `gh pr view <n> --json number,url,state,…,statusCheckRollup,…`
//   diff.patch   `gh pr diff <n>`
//   diff.error   written to stderr before a non-zero exit (a refused diff)
//   list.json    `gh pr list --head <branch> …` (the open PR fallback)
// FAKE_GH_PR_DIFF_FAIL=1 makes every read fail, as a broken gh does.
// FAKE_GH_RECORD: file each call appends {argv, cwd} to, one JSON line per call.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const dir = process.env.FAKE_GH_PR_DIFF_DIR ?? "";

if (process.env.FAKE_GH_RECORD) {
  appendFileSync(process.env.FAKE_GH_RECORD, `${JSON.stringify({ argv, cwd: process.cwd() })}\n`);
}

const read = (name) => readFileSync(join(dir, name), "utf8");

if (process.env.FAKE_GH_PR_DIFF_FAIL === "1") {
  process.stderr.write("HTTP 401: Bad credentials (gh auth login)\n");
  process.exit(1);
}

const [cmd, sub] = argv;
if (cmd === "pr" && sub === "view") {
  const at = argv.indexOf("--json");
  const fields = at === -1 ? "" : (argv[at + 1] ?? "");
  process.stdout.write(read(fields.includes("statusCheckRollup") ? "status.json" : "view.json"));
} else if (cmd === "pr" && sub === "diff") {
  if (existsSync(join(dir, "diff.error"))) {
    process.stderr.write(read("diff.error"));
    process.exit(1);
  }
  process.stdout.write(read("diff.patch"));
} else if (cmd === "pr" && sub === "list") {
  process.stdout.write(read("list.json"));
} else if (cmd === "api" && sub?.endsWith("/comments")) {
  process.stdout.write(
    JSON.stringify({
      id: 99,
      html_url: "https://github.test/o/r/pull/7#discussion_r99",
    }),
  );
} else {
  process.stderr.write(`fake gh: unknown command ${argv.join(" ")}\n`);
  process.exit(2);
}
