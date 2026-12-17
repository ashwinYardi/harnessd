import assert from "node:assert/strict";
import { test } from "node:test";
import type { Job } from "@harnessd/shared";
import {
  copyText,
  jobStream,
  loginLink,
  mergeDaemonJobs,
  mergeJob,
  signinPanel,
} from "./signin.ts";

const job = (over: Partial<Job> = {}): Job => ({
  id: "j1",
  harness: "codex",
  action: "signin",
  command: "codex login",
  state: "running",
  lines: [],
  startedAt: "2026-11-20T10:00:00.000Z",
  ...over,
});

test("loginLink keeps only an https url and names its host", () => {
  assert.deepEqual(loginLink("https://auth.example.com/device?x=1"), {
    href: "https://auth.example.com/device?x=1",
    host: "auth.example.com",
    target: "_blank",
    rel: "noopener noreferrer",
  });
  assert.equal(loginLink(undefined), undefined);
  assert.equal(loginLink("http://auth.example.com/device"), undefined);
  assert.equal(loginLink("javascript:alert(1)"), undefined);
  assert.equal(loginLink("HTTPS://auth.example.com"), undefined);
  assert.equal(loginLink("https://"), undefined);
  assert.equal(loginLink(" https://auth.example.com"), undefined);
});

test("signinPanel shows the link and the code while the sign-in runs", () => {
  assert.deepEqual(
    signinPanel(job({ url: "https://auth.example.com/device", code: "ABCD-EFGH" }), false),
    {
      link: {
        href: "https://auth.example.com/device",
        host: "auth.example.com",
        target: "_blank",
        rel: "noopener noreferrer",
      },
      code: "ABCD-EFGH",
      fallback: false,
      error: undefined,
    },
  );
});

test("signinPanel renders no link for a url that is not https", () => {
  const p = signinPanel(job({ url: "http://auth.example.com/device", code: "ABCD-EFGH" }), false);
  assert.equal(p.link, undefined);
  assert.equal(p.code, "ABCD-EFGH");
});

test("signinPanel shows the copy-command fallback when the sign-in fails", () => {
  const failed = job({ state: "failed", exitCode: 1, url: "https://auth.example.com/device" });
  assert.deepEqual(signinPanel(failed, false), {
    link: undefined,
    code: undefined,
    fallback: true,
    error: "exited 1",
  });
});

test("signinPanel shows the fallback when the job ends with no url and no code", () => {
  assert.equal(signinPanel(job({ state: "ok", exitCode: 0 }), false).fallback, false);
  // A job that gave the person a link ended because they signed in, so no fallback.
  const ok = job({ state: "ok", exitCode: 0, url: "https://auth.example.com/device" });
  assert.equal(signinPanel(ok, false).fallback, false);
});

test("signinPanel shows nothing once the harness is signed in, or for other actions", () => {
  assert.deepEqual(signinPanel(job({ state: "failed", exitCode: 1 }), true), {
    link: undefined,
    code: undefined,
    fallback: false,
    error: undefined,
  });
  assert.deepEqual(signinPanel(job({ action: "install", state: "failed" }), false), {
    link: undefined,
    code: undefined,
    fallback: false,
    error: undefined,
  });
  assert.deepEqual(signinPanel(null, false), {
    link: undefined,
    code: undefined,
    fallback: false,
    error: undefined,
  });
});

test("mergeJob keeps an ended job over a running copy of the same id", () => {
  const ok = job({ id: "a", state: "ok" });
  const failed = job({ id: "a", state: "failed" });
  assert.equal(mergeJob(ok, job({ id: "a", state: "running" })), ok);
  assert.equal(mergeJob(failed, job({ id: "a", state: "running" })), failed);
});

test("mergeJob takes a new job id or a forward move", () => {
  const ok = job({ id: "a", state: "ok" });
  const next = job({ id: "b", state: "running" });
  assert.equal(mergeJob(ok, next), next);
  const running = job({ id: "a", state: "running" });
  const moved = job({ id: "a", state: "ok" });
  assert.equal(mergeJob(running, moved), moved);
  assert.equal(mergeJob(undefined, next), next);
});

test("mergeDaemonJobs lets a finished daemon job win over a local running copy", () => {
  const ok = job({ id: "g1", harness: "grok", state: "ok" });
  const running = job({ id: "g1", harness: "grok", state: "running" });
  assert.deepEqual(mergeDaemonJobs({ grok: ok }, { grok: running }), { grok: ok });
  const fresh = job({ id: "g2", harness: "grok", state: "running" });
  assert.deepEqual(mergeDaemonJobs({ grok: ok }, { grok: fresh }), { grok: fresh });
});

test("the ended frame before the POST answer is announced once by started", () => {
  const shown: Job[] = [];
  const ended: Job[] = [];
  let rechecks = 0;
  const onJob = jobStream({
    show: (j) => shown.push(j),
    ended: (j) => ended.push(j),
    recheck: () => rechecks++,
  });
  const ok = job({
    id: "u1",
    action: "update",
    state: "ok",
    lines: ["Already up to date (1.0.112)"],
    exitCode: 0,
  });
  onJob(ok);
  const returned = onJob.started(job({ id: "u1", action: "update", state: "running" }));
  assert.equal(returned, ok);
  assert.equal(ended.length, 1);
  assert.equal(ended[0]?.state, "ok");
  assert.equal(rechecks, 1);
  onJob(ok);
  assert.equal(ended.length, 1);
});

test("a running frame after the end is ignored", () => {
  const shown: Job[] = [];
  const ended: Job[] = [];
  let rechecks = 0;
  const onJob = jobStream({
    show: (j) => shown.push(j),
    ended: (j) => ended.push(j),
    recheck: () => rechecks++,
  });
  const running = job({ id: "u1", action: "update", state: "running" });
  const ok = job({ id: "u1", action: "update", state: "ok", exitCode: 0 });
  onJob.started(running);
  onJob(ok);
  onJob(running);
  assert.equal(shown.at(-1), ok);
  assert.equal(shown.indexOf(ok) < shown.lastIndexOf(running), false);
  assert.equal(ended.length, 1);
  assert.equal(rechecks, 1);
});

test("job end per action and state", () => {
  for (const action of ["install", "update", "signin"] as const) {
    for (const state of ["ok", "failed"] as const) {
      const ended: Job[] = [];
      let rechecks = 0;
      const onJob = jobStream({
        show: () => {},
        ended: (j) => ended.push(j),
        recheck: () => rechecks++,
      });
      const id = `${action}-${state}`;
      onJob.started(job({ id, action, state: "running" }));
      onJob(job({ id, action, state, exitCode: state === "ok" ? 0 : 1 }));
      assert.equal(ended.length, 1, `${action} ${state}`);
      assert.equal(ended[0]?.state, state);
      assert.equal(rechecks, 1);
    }
  }
});

test("signinPanel on a failed sign-in shows the real error and the command", () => {
  const failed = job({
    action: "signin",
    state: "failed",
    exitCode: 1,
    lines: ["Opening browser", "error: callback timed out", ""],
  });
  assert.deepEqual(signinPanel(failed, false), {
    link: undefined,
    code: undefined,
    fallback: true,
    error: "error: callback timed out",
  });
});

test("signinPanel on a failed sign-in with no output reports the exit code", () => {
  const failed = job({ action: "signin", state: "failed", exitCode: 2, lines: [] });
  const panel = signinPanel(failed, false);
  assert.equal(panel.error, "exited 2");
  assert.equal(panel.fallback, true);
});

test("signinPanel never offers the command while running or after ok", () => {
  const running = job({
    url: "https://example.test/device",
    code: "ABCD-WXYZ",
    state: "running",
  });
  const live = signinPanel(running, false);
  assert.equal(live.link?.host, "example.test");
  assert.equal(live.code, "ABCD-WXYZ");
  assert.equal(live.fallback, false);
  assert.equal(live.error, undefined);
  const ok = signinPanel(job({ state: "ok", exitCode: 0 }), false);
  assert.equal(ok.fallback, false);
  assert.equal(ok.error, undefined);
});

test("jobStream rechecks once on a job's final event, and not for replayed jobs", () => {
  const shown: Job[] = [];
  const ended: Job[] = [];
  let rechecks = 0;
  const onJob = jobStream({
    show: (j) => shown.push(j),
    ended: (j) => ended.push(j),
    recheck: () => rechecks++,
  });
  // A job that ended before the stream opened is replayed on connect: shown, not announced.
  onJob(job({ id: "old", state: "ok" }));
  assert.equal(rechecks, 0);
  // A fake sign-in stream: start, a url line, the code line, then the final event.
  onJob(job({ id: "j2" }));
  onJob(job({ id: "j2", url: "https://auth.example.com/device" }));
  onJob(job({ id: "j2", url: "https://auth.example.com/device", code: "ABCD-EFGH" }));
  assert.equal(rechecks, 0);
  onJob(job({ id: "j2", state: "ok", exitCode: 0 }));
  assert.equal(rechecks, 1);
  assert.deepEqual(
    ended.map((j) => [j.id, j.state]),
    [["j2", "ok"]],
  );
  // The same final state again is not a second end.
  onJob(job({ id: "j2", state: "ok", exitCode: 0 }));
  assert.equal(rechecks, 1);
  // A failed job is a final event too.
  onJob(job({ id: "j3" }));
  onJob(job({ id: "j3", state: "failed", exitCode: 1 }));
  assert.equal(rechecks, 2);
  assert.equal(shown.length, 8);
});

test("jobStream rechecks after a job this page started, seen first as running", () => {
  let rechecks = 0;
  const onJob = jobStream({ show: () => {}, ended: () => {}, recheck: () => rechecks++ });
  onJob.started(job({ id: "j4" }));
  onJob(job({ id: "j4", state: "failed", exitCode: 1 }));
  assert.equal(rechecks, 1);
});

test("copyText writes to the clipboard and says whether it worked", async () => {
  const written: string[] = [];
  const ok = { writeText: async (t: string) => void written.push(t) };
  assert.equal(await copyText(ok, "ABCD-EFGH"), true);
  assert.deepEqual(written, ["ABCD-EFGH"]);
  const denied = { writeText: async () => Promise.reject(new Error("denied")) };
  assert.equal(await copyText(denied, "codex login"), false);
  assert.equal(await copyText(undefined, "codex login"), false);
});
