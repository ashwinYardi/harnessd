#!/usr/bin/env node
// Stand-in for the `gh` CLI in the PR diff route tests (MET-472). It replays recorded
// output from FAKE_GH_PR_DIFF_DIR:
//   view.json        `gh pr view <n> --json files,headRefOid,state,baseRefName,url`
//   status.json      `gh pr view <n> --json number,url,state,…,statusCheckRollup,…`
//   status-2.json…   successive status reads, for a head that moves between reads
//   diff.patch       `gh pr diff <n>`
//   diff.error       written to stderr before a non-zero exit (a refused diff)
//   list.json        `gh pr list --head <branch> --state open …`
//   list-all.json    `gh pr list --head <branch> --state all …`
//   paged-files.jsonl `gh api --paginate …/pulls/<n>/files` (one file per line)
//   fail.error       written to stderr when FAKE_GH_PR_DIFF_FAIL=1 (the default 401 if absent)
// FAKE_GH_PR_DIFF_FAIL=1 makes every read fail, as a broken gh does.
// FAKE_GH_RECORD: file each call appends {argv, cwd} to, one JSON line per call.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const dir = process.env.FAKE_GH_PR_DIFF_DIR ?? "";

if (process.env.FAKE_GH_RECORD) {
  appendFileSync(process.env.FAKE_GH_RECORD, `${JSON.stringify({ argv, cwd: process.cwd() })}\n`);
}

const read = (name) => readFileSync(join(dir, name), "utf8");
const tryRead = (name) => (existsSync(join(dir, name)) ? read(name) : undefined);

if (process.env.FAKE_GH_PR_DIFF_FAIL === "1") {
  process.stderr.write(tryRead("fail.error") ?? "HTTP 401: Bad credentials (gh auth login)\n");
  process.exit(1);
}

const [cmd, sub] = argv;
if (cmd === "pr" && sub === "view") {
  const at = argv.indexOf("--json");
  const fields = at === -1 ? "" : (argv[at + 1] ?? "");
  if (!fields.includes("statusCheckRollup")) {
    process.stdout.write(read("view.json"));
    process.exit(0);
  }
  // Count status reads, so a test can replay a head that moves between them.
  const counter = join(dir, "status.count");
  const count = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
  writeFileSync(counter, String(count + 1));
  const sequence = (process.env.FAKE_GH_PR_DIFF_STATUS_SEQUENCE ?? "status.json")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const name = sequence[Math.min(count, sequence.length - 1)] ?? "status.json";
  process.stdout.write(read(name));
} else if (cmd === "pr" && sub === "diff") {
  const error = tryRead("diff.error");
  if (error !== undefined) {
    process.stderr.write(error);
    process.exit(1);
  }
  process.stdout.write(read("diff.patch"));
} else if (cmd === "pr" && sub === "list") {
  process.stdout.write(read(argv.includes("all") ? "list-all.json" : "list.json"));
} else if (cmd === "api" && argv.includes("--paginate")) {
  process.stdout.write(read("paged-files.jsonl"));
} else {
  process.stderr.write(`fake gh: unknown command ${argv.join(" ")}\n`);
  process.exit(2);
}
