// MET-460: a Project connects a fixture Linear workspace, the coordinator proposes the
// mapping in chat, the owner adopts it, and the loop then uses the mapped Ready state.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import {
  type AdapterEvent,
  type AdapterRun,
  emptyTokenUsage,
  type HarnessAdapter,
  type RunResult,
  resolveTaskSource,
  type Task,
} from "@harnessd/shared";
import { createApp } from "../app.ts";
import { loadConfigForRepo } from "../config/project.ts";
import { writeDaemonInfo } from "../control/daemon-file.ts";
import { LinearClient } from "../linear/client.ts";
import { startDaemon } from "../server/daemon.ts";
import { type Check, runStatus, type StatusOptions } from "../status/status.ts";
import type { TaskSource } from "../tasks/source.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** The real CLI entry point, loaded from source so this test needs no CLI build. */
async function runCtl(
  args: readonly string[],
  io: { out: (line: string) => void; env: NodeJS.ProcessEnv; stdin: Readable },
): Promise<number> {
  const path = new URL("../../../cli/src/ctl.ts", import.meta.url).href;
  const ctl = (await import(path)) as {
    runCtl: (
      args: readonly string[],
      io: { out: (line: string) => void; env: NodeJS.ProcessEnv; stdin: Readable },
    ) => Promise<number>;
  };
  return ctl.runCtl(args, io);
}

const SURVEY = JSON.parse(
  await readFile(new URL("../linear/fixtures/survey-workspace.json", import.meta.url), "utf8"),
) as {
  teams: { nodes: RawTeam[] };
  issues: Record<
    string,
    { nodes: RawIssue[]; pageInfo: { hasNextPage: boolean; endCursor: null } }
  >;
};

interface RawState {
  id: string;
  name: string;
  type: string;
  position: number;
}

interface RawTeam {
  id: string;
  key: string;
  name: string;
  states: { nodes: RawState[] };
  labels: { nodes: { id: string; name: string }[] };
  projects: {
    nodes: {
      id: string;
      name: string;
      projectMilestones: { nodes: { id: string; name: string }[] };
    }[];
  };
}

interface RawIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  state: { name: string; type: string };
  labels: { nodes: { name: string }[] };
  project: { name: string } | null;
  projectMilestone: { name: string } | null;
}

interface FixtureFetch {
  fetch: typeof fetch;
  created: Array<{ team: string; name: string; type: string }>;
  createdIssues: Record<string, unknown>[];
  readyFilters: string[];
  surveys: number;
  queries: string[];
}

/**
 * A fake Linear GraphQL server over the fixture workspace. It keeps the states a query
 * created, so a later survey and the status checks see them.
 */
function fixtureFetch(): FixtureFetch {
  const states = new Map(
    SURVEY.teams.nodes.map((team) => [
      team.id,
      team.states.nodes.map((state) => ({ ...state, color: "#e2e2e2" })),
    ]),
  );
  const created: Array<{ team: string; name: string; type: string }> = [];
  const createdIssues: Record<string, unknown>[] = [];
  const readyFilters: string[] = [];
  const queries: string[] = [];
  let surveys = 0;

  const reply = (data: unknown) =>
    new Response(JSON.stringify({ data }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      variables?: Record<string, unknown>;
    };
    queries.push(body.query);
    const vars = body.variables ?? {};
    if (/query SurveyTeams/.test(body.query)) {
      surveys += 1;
      return reply({
        teams: {
          nodes: SURVEY.teams.nodes.map((team) => ({
            ...team,
            states: { nodes: states.get(team.id) ?? team.states.nodes },
          })),
        },
      });
    }
    if (/query SurveyIssues/.test(body.query)) {
      const filter = vars.filter as { team?: { id?: { eq?: string } } } | undefined;
      const teamId = filter?.team?.id?.eq ?? "";
      return reply({
        issues: SURVEY.issues[teamId] ?? {
          nodes: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      });
    }
    if (/mutation WorkflowStateCreate/.test(body.query)) {
      const input = vars.input as {
        teamId: string;
        name: string;
        type: string;
        color?: string;
      };
      // The real schema: the payload field is workflowState, and the input needs a color.
      if (!/workflowState \{/.test(body.query) || !/success workflowState/.test(body.query)) {
        throw new Error("WorkflowStateCreate must select workflowState");
      }
      if (typeof input.color !== "string" || input.color.trim() === "") {
        throw new Error("WorkflowStateCreate needs a color");
      }
      const state = {
        id: `created-${input.name.toLowerCase().replace(/\s+/g, "-")}`,
        name: input.name,
        type: input.type,
        color: input.color,
        position: (states.get(input.teamId)?.length ?? 0) + 1,
      };
      states.get(input.teamId)?.push(state);
      created.push({ team: input.teamId, name: input.name, type: input.type });
      return reply({ workflowStateCreate: { success: true, workflowState: state } });
    }
    if (/query TeamStates/.test(body.query)) {
      const asked = String(vars.teamId ?? "");
      const team = SURVEY.teams.nodes.find(
        (candidate) => candidate.id === asked || candidate.key === asked,
      );
      const teamId = team?.id ?? asked;
      return reply({
        team: { id: teamId, states: { nodes: states.get(teamId) ?? [] } },
      });
    }
    if (/query HarnessdStatusTeam/.test(body.query)) {
      const filter = (vars as { filter?: { key?: { eqIgnoreCase?: string } } }).filter;
      const team = SURVEY.teams.nodes.find(
        (candidate) =>
          filter?.key?.eqIgnoreCase === undefined ||
          candidate.key.toLowerCase() === filter.key.eqIgnoreCase.toLowerCase(),
      );
      return reply({
        viewer: { id: "viewer-1" },
        teams: team
          ? {
              nodes: [
                {
                  id: team.id,
                  key: team.key,
                  states: { nodes: states.get(team.id) ?? team.states.nodes },
                },
              ],
            }
          : { nodes: [] },
      });
    }
    if (/query ProjectsByName/.test(body.query)) {
      const name = String(vars.name ?? "");
      return reply({
        projects: {
          nodes: [{ id: "0a7a5000-0000-4000-8000-00000000a7a5", name: name || "Atlas" }],
        },
      });
    }
    if (/query ProjectMilestones/.test(body.query)) {
      return reply({
        project: {
          id: "0a7a5000-0000-4000-8000-00000000a7a5",
          projectMilestones: {
            nodes: [
              { id: "milestone-beta", name: "Beta" },
              { id: "milestone-ga", name: "GA" },
            ],
          },
        },
      });
    }
    if (/query TeamLabels/.test(body.query)) {
      const asked = String(vars.teamId ?? "");
      const team = SURVEY.teams.nodes.find(
        (candidate) => candidate.id === asked || candidate.key === asked,
      );
      return reply({ team: { id: team?.id ?? asked, labels: team?.labels ?? { nodes: [] } } });
    }
    if (/mutation IssueCreate/.test(body.query)) {
      const input = vars.input as Record<string, unknown>;
      createdIssues.push(input);
      const stateId = String(input.stateId ?? "");
      const stateName =
        [...states.values()].flat().find((state) => state.id === stateId)?.name ?? "Todo";
      return reply({
        issueCreate: {
          success: true,
          issue: {
            id: `issue-${createdIssues.length}`,
            identifier: `OPS-${100 + createdIssues.length}`,
            title: input.title,
            description: input.description ?? "",
            priority: input.priority ?? 0,
            sortOrder: 1,
            url: "https://linear.app/ops/OPS-101",
            createdAt: "2026-12-06T10:00:00.000Z",
            state: { name: stateName },
            team: { id: "team-ops", key: "OPS" },
            labels: { nodes: [] },
            project: { id: "0a7a5000-0000-4000-8000-00000000a7a5", name: "Atlas" },
            projectMilestone: { name: "Beta" },
            parent: null,
            inverseRelations: { nodes: [] },
          },
        },
      });
    }
    if (/query ReadyIssues/.test(body.query)) {
      const filter = vars.filter as { state?: { name?: { eqIgnoreCase?: string } } } | undefined;
      const wanted = filter?.state?.name?.eqIgnoreCase ?? "";
      readyFilters.push(wanted);
      const issue = SURVEY.issues["team-ops"]?.nodes[0];
      if (wanted.toLowerCase() !== "todo" || issue === undefined) {
        return reply({ issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } });
      }
      return reply({
        issues: {
          nodes: [
            {
              ...issue,
              priority: 2,
              sortOrder: 1,
              url: "https://linear.app/ops/OPS-1",
              createdAt: "2026-12-01T10:00:00.000Z",
              team: { id: "team-ops", key: "OPS" },
              inverseRelations: { nodes: [] },
            },
          ],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      });
    }
    throw new Error(`unexpected Linear query: ${body.query}`);
  }) as typeof fetch;
  return {
    fetch: fetchImpl,
    created,
    createdIssues,
    readyFilters,
    get surveys() {
      return surveys;
    },
    queries,
  };
}

function fakeChatAdapter(work: {
  proposal: () => Promise<string>;
  prompts: string[];
}): HarnessAdapter {
  return {
    id: "claude-code",
    canResume: true,
    start(task: Task, _cwd: string): AdapterRun {
      work.prompts.push(task.prompt);
      let cancelled = false;
      const result: Promise<RunResult> = work.proposal().then(
        (text) => ({
          status: cancelled ? "cancelled" : "ok",
          exitCode: 0,
          durationMs: 1,
          tokens: emptyTokenUsage(),
          finalText: text,
          sessionId: "session-1",
        }),
        (error: unknown) => ({
          status: "error",
          exitCode: 1,
          durationMs: 1,
          tokens: emptyTokenUsage(),
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      async function* events(): AsyncGenerator<AdapterEvent> {
        yield { type: "start", taskId: task.id, pid: process.pid, argv: [], cwd: "/tmp" };
        const end = await result;
        if (end.finalText !== undefined) yield { type: "text", text: end.finalText };
        yield { type: "end", result: end };
      }
      return {
        events: events(),
        result,
        async cancel() {
          cancelled = true;
        },
      };
    },
  };
}

test("connect, propose, adopt: the fixture mapping reaches config and the next Ready read", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-connect-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  const projectDir = join(globalDir, "projects", "app");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(join(projectDir, "coordinator"), { recursive: true });
  await mkdir(uiDir, { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/example/repo.git"], {
    cwd: repo,
  });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const configPath = join(projectDir, "config.toml");
  await writeFile(
    configPath,
    [
      "# this comment stays",
      `repos = [${JSON.stringify(repo)}]`,
      'task_source = "linear"',
      "",
      "# the owner's current workspace",
      "[linear]",
      'team_id = "OPS"',
      'project = "Atlas"',
      'milestone = "Beta"',
      "",
    ].join("\n"),
  );

  const fake = fixtureFetch();
  let daemonUrl = "";
  const prompts: string[] = [];
  const choices: string[] = [];
  const baseMapping = {
    team_id: "OPS",
    project: "Atlas",
    milestone: "Beta",
    states: {
      backlog: "Backlog",
      ready: "Todo",
      in_progress: "Doing",
      in_review: "Blocked",
      done: "Done",
      needs_input: "Needs input",
      canceled: "Canceled",
    },
    area_labels: ["area:api"],
    title_pattern: "[Area] Title",
    body_template: "## Goal\n\n## Done when",
  };
  const env = {
    HARNESSD_HOME: globalDir,
    LINEAR_API_KEY: "lin_api_global",
  };
  // The fake chat drives the real ctl, like the coordinator in its session.
  const ctl = async (args: readonly string[], stdin = ""): Promise<string> => {
    const out: string[] = [];
    const code = await runCtl(args, {
      out: (line) => out.push(line),
      env,
      stdin: Readable.from([stdin]),
    });
    if (code !== 0) throw new Error(`ctl ${args.join(" ")} exit ${code}: ${out.join("\n")}`);
    return out.join("\n");
  };
  let turn = 0;
  const adapter = fakeChatAdapter({
    prompts,
    proposal: async () => {
      turn += 1;
      if (turn === 1) {
        // The survey and the question both run through the real ctl, not a direct POST.
        const survey = JSON.parse(await ctl(["--project", "app", "linear", "survey"])) as {
          teams: Array<{ key: string; states: Array<{ name: string }> }>;
        };
        const ops = survey.teams.find((team) => team.key === "OPS");
        assert.ok(ops);
        const hasNeedsInput = ops.states.some((state) => state.name === "Needs input");
        assert.equal(hasNeedsInput, false, "the fixture team has no Needs input state");
        await ctl([
          "--project",
          "app",
          "question",
          "--text",
          "Needs input has no workspace state. Map it to an existing state, or let harnessd create it?",
          "--options",
          "Map to an existing state,Let harnessd create it,Not now",
          "--recommendation",
          "Let harnessd create it",
        ]);
        return [
          "Proposal: team OPS; project Atlas; milestone Beta; area label area:api.",
          "States: backlog=Backlog, ready=Todo, in_progress=Doing, in_review=Blocked, done=Done, needs_input=Needs input, canceled=Canceled.",
          "The question card above has the choices.",
        ].join("\n");
      }
      if (turn === 2) {
        // The owner's answer names the option. The fake coordinator acts on it, then asks the
        // final confirmation card every proposal ends with (R1).
        const prompt = prompts.at(-1) ?? "";
        choices.push(
          prompt.includes("Let harnessd create it")
            ? "create"
            : prompt.includes("Map to an existing state")
              ? "map"
              : "other",
        );
        await ctl([
          "--project",
          "app",
          "question",
          "--text",
          "Adopt this mapping?",
          "--options",
          "Confirm,Change,Not now",
          "--recommendation",
          "Confirm",
        ]);
        return "Ready to adopt. Confirm the card above.";
      }
      if (turn === 3) {
        // The owner confirmed: adopt the mapping built from the option they chose.
        const chosen = choices.at(-1);
        const mapping = {
          ...baseMapping,
          ...(chosen === "map"
            ? { states: { ...baseMapping.states, needs_input: "Blocked" } }
            : {}),
          createStates: chosen === "create" ? ["backlog", "needs_input"] : ["backlog"],
        };
        const text = await ctl(
          ["--project", "app", "linear", "adopt", "--json", "-"],
          JSON.stringify(mapping),
        );
        return `Adopted the confirmed mapping.\n${text}`;
      }
      throw new Error(`unexpected coordinator turn ${turn}`);
    },
  });
  const config = await loadConfigForRepo({ globalDir, repoDir: repo });
  const checks = (statusOptions: StatusOptions): Promise<Check[]> =>
    runStatus({ ...statusOptions, connectionsOnly: ["linear"] });
  const logs: string[] = [];
  const cliBin = join(root, "bin.js");
  await writeFile(cliBin, "#!/usr/bin/env node\n");
  // The loop's source reads the fake workspace. The adopt route refreshes its mapping.
  const loopLinear = new LinearClient({
    apiKey: async () => "lin_api_project",
    fetch: fake.fetch,
    scope: { teamId: "OPS", projectName: "Atlas" },
    defaults: { milestone: "Beta" },
  });
  const app = await createApp({
    repoDir: repo,
    globalDir,
    env,
    config,
    status: { repoDir: repo, globalDir, env, fetch: fake.fetch },
    checks,
    log: (line) => logs.push(line),
    cliBin,
    linear: loopLinear,
    adapters: () => ({ "claude-code": adapter }),
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  daemonUrl = daemon.url;
  await writeDaemonInfo(globalDir, {
    url: daemon.url,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  });
  try {
    await app.prepare();
    // The Project starts in setup: its saved mapping is not adopted yet, so no loop runs.
    const before = await runStatus({
      repoDir: repo,
      globalDir,
      env,
      secrets: app.secrets,
      project: "app",
      connectionsOnly: ["linear"],
      fetch: fake.fetch,
    });
    assert.equal(before.find((check) => check.id === "linear.adopted")?.state, "missing");
    await app.begin(before);
    assert.equal(app.linear(), undefined, "no loop runs before adoption");
    assert.equal(app.loops.list().length, 0);

    const saved = await fetch(`${daemonUrl}/api/projects/app/secrets/linear.api_key`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "lin_api_project" }),
    });
    assert.equal(saved.status, 200);

    // One notice, then one survey turn. The fake chat reads the survey through the route.
    let thread = await app.chat.history();
    for (let i = 0; i < 600; i++) {
      const ended = thread.items.some((item) => item.type === "turn" && item.state !== "started");
      if (ended && !app.chat.running()) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
      thread = await app.chat.history();
    }
    const notice = thread.items.find((item) => item.type === "notice");
    assert.ok(notice && notice.type === "notice");
    assert.equal(notice.reason, "A Linear workspace was connected");
    assert.equal(notice.nextStep, "Read the proposal and confirm it in this chat");
    const assistant = thread.items.find((item) => item.type === "assistant");
    assert.ok(assistant && assistant.type === "assistant");
    assert.match(assistant.text, /team OPS/);
    assert.match(assistant.text, /question card above/);
    const question = thread.items.find((item) => item.type === "question");
    assert.ok(question && question.type === "question");
    assert.match(question.question, /Needs input/);
    assert.deepEqual(question.options, [
      "Map to an existing state",
      "Let harnessd create it",
      "Not now",
    ]);
    assert.ok(fake.surveys > 0, "the chat called the survey");
    assert.match(prompts[0] ?? "", /## Linear workspace/);
    assert.match(prompts[0] ?? "", /harnessd ctl question/);

    // The owner answers the missing-state card; the coordinator acts on that option and asks
    // the final confirmation card through ctl, as every proposal must (R1).
    const answerQuestion = (id: string, body: Record<string, unknown>) =>
      fetch(`${daemonUrl}/api/projects/app/coordinator/questions/${id}/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const answered = await answerQuestion(question.id, {
      option: "Let harnessd create it",
      idempotencyKey: "key-adopt-state-answer",
    });
    assert.equal(answered.status, 200, await answered.clone().text());
    thread = await app.chat.history();
    for (let i = 0; i < 600; i++) {
      const ended = thread.items.filter(
        (item) => item.type === "turn" && item.state !== "started",
      ).length;
      if (ended >= 2 && !app.chat.running()) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
      thread = await app.chat.history();
    }
    const stateAnswer = thread.items.find((item) => item.type === "answer");
    assert.ok(stateAnswer && stateAnswer.type === "answer");
    assert.equal(stateAnswer.answer, "Let harnessd create it");
    assert.match(prompts[1] ?? "", /Owner answer to "Needs input/);
    assert.deepEqual(choices, ["create"], "the coordinator acted on the chosen option");
    const confirmQuestion = thread.items.filter((item) => item.type === "question").at(-1);
    assert.ok(confirmQuestion && confirmQuestion.type === "question");
    assert.equal(confirmQuestion.question, "Adopt this mapping?");
    assert.deepEqual(confirmQuestion.options, ["Confirm", "Change", "Not now"]);

    // The final confirmation starts the adoption turn, which adopts through the real ctl.
    const confirmedAnswer = await answerQuestion(confirmQuestion.id, {
      option: "Confirm",
      idempotencyKey: "key-adopt-confirm",
    });
    assert.equal(confirmedAnswer.status, 200, await confirmedAnswer.clone().text());
    thread = await app.chat.history();
    for (let i = 0; i < 600; i++) {
      const ended = thread.items.filter(
        (item) => item.type === "turn" && item.state !== "started",
      ).length;
      if (ended >= 3 && !app.chat.running()) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
      thread = await app.chat.history();
    }
    const answers = thread.items.filter((item) => item.type === "answer");
    assert.equal(answers.at(-1)?.answer, "Confirm");
    const confirmed = [...thread.items].reverse().find((item) => item.type === "assistant");
    assert.ok(confirmed && confirmed.type === "assistant");
    assert.match(confirmed.text, /Adopted the confirmed mapping/);
    assert.match(confirmed.text, /"adopted":true/);
    assert.match(prompts[2] ?? "", /Owner answer to "Adopt this mapping\?"/);
    assert.equal(app.linear(), undefined, "adoption alone does not dispatch");
    assert.equal(app.loops.list().length, 0);
    assert.deepEqual(fake.created, [
      { team: "team-ops", name: "Backlog", type: "backlog" },
      { team: "team-ops", name: "Needs input", type: "started" },
    ]);

    const text = await readFile(configPath, "utf8");
    assert.match(text, /# this comment stays/);
    assert.match(text, /# the owner's current workspace/);
    assert.match(text, /ready = "Todo"/);
    assert.match(text, /area_labels = \["area:api"\]/);
    assert.match(text, /title_pattern = "\[Area\] Title"/);
    assert.match(text, /body_template = "## Goal\\n\\n## Done when"/);
    assert.match(text, /adopted_at = "/);
    assert.doesNotMatch(text, /project = "Other"/);

    const adoption = await fetch(`${daemonUrl}/api/projects/app/linear/adoption`);
    assert.equal(adoption.status, 200);
    assert.equal(((await adoption.json()) as { adopted: boolean }).adopted, true);

    // linear.adopted turns ok, and the next Ready read uses the mapped Todo state.
    const afterChecks = await runStatus({
      repoDir: repo,
      globalDir,
      env,
      secrets: app.secrets,
      project: "app",
      connectionsOnly: ["linear"],
      fetch: fake.fetch,
    });
    assert.equal(afterChecks.find((check) => check.id === "linear.adopted")?.state, "ok");
    assert.equal(afterChecks.find((check) => check.id === "linear.states")?.state, "ok");

    // The loop starts only after adoption, and then polls the mapped Todo queue.
    await app.start();
    assert.ok(app.linear(), "the loop runs after adoption");
    const ready = await app.linear()?.listReady();
    assert.equal(fake.readyFilters.at(-1), "Todo");
    assert.deepEqual(
      ready?.map((issue) => [issue.key, issue.state]),
      [["OPS-1", "Ready"]],
    );
  } finally {
    await daemon.close();
    app.close();
  }
});

test("a Markdown Project that adopts Linear swaps its loop and ctl writes to Linear (MET-460 R4)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-markdown-"));
  roots.push(root);
  const repo = join(root, "repo");
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  const projectDir = join(globalDir, "projects", "app");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  // No task_source and no [linear]: the inferred source is Markdown.
  const configPath = join(projectDir, "config.toml");
  await writeFile(configPath, `repos = [${JSON.stringify(repo)}]\n`);

  const fake = fixtureFetch();
  const loopLinear = new LinearClient({
    apiKey: async () => "lin_api_project",
    fetch: fake.fetch,
    scope: { teamId: "OPS", projectName: "Atlas" },
  });
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: repo });
  const app = await createApp({
    repoDir: repo,
    globalDir,
    env,
    config,
    status: { repoDir: repo, globalDir, env, fetch: fake.fetch },
    checks: async () => [],
    log: () => {},
    linear: loopLinear,
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([]);
    assert.notEqual(app.linear(), loopLinear, "the Project starts on Markdown");

    const answer = await fetch(`${daemon.url}/api/projects/app/linear/adopt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        team_id: "OPS",
        project: "Atlas",
        milestone: "Beta",
        states: {
          backlog: "Backlog",
          ready: "Todo",
          in_progress: "Doing",
          in_review: "In Review",
          done: "Done",
          needs_input: "Needs input",
          canceled: "Canceled",
        },
        area_labels: ["area:api"],
        createStates: ["backlog", "in_review", "needs_input"],
        title_pattern: "[Area] Title",
        body_template: "## Goal",
      }),
    });
    assert.equal(answer.status, 200, await answer.clone().text());
    assert.equal(app.linear(), loopLinear, "the loop now uses the Linear source");

    // The saved config selects Linear too, so a restart keeps the adopted source (R4).
    const savedText = await readFile(configPath, "utf8");
    assert.match(savedText, /task_source = "linear"/);
    const reloaded = await loadConfigForRepo({ globalDir, repoDir: repo });
    assert.equal(resolveTaskSource(reloaded), "linear");

    const ready = await app.linear()?.listReady();
    assert.equal(fake.readyFilters.at(-1), "Todo");
    assert.deepEqual(
      ready?.map((issue) => [issue.key, issue.state]),
      [["OPS-1", "Ready"]],
    );

    // ctl create goes through the board writer onto the new Linear source.
    const created = await fetch(`${daemon.url}/api/projects/app/issues`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "New after adoption",
        description: "body",
        idempotencyKey: "create-after-adopt",
      }),
    });
    assert.equal(created.status, 200, await created.clone().text());
    const input = fake.createdIssues.at(-1);
    assert.equal(input?.projectId, "0a7a5000-0000-4000-8000-00000000a7a5");
    assert.equal(input?.projectMilestoneId, "milestone-beta");
    assert.deepEqual(input?.labelIds, ["label-api"]);
  } finally {
    await daemon.close();
    app.close();
  }
});

test("a second Project cannot adopt a queue a sibling already claims (MET-460 R3)", () =>
  siblingClaimRefusesAdoption("Atlas"));

test("a sibling's claim by project UUID blocks an adoption by project name (MET-460 R1)", () =>
  siblingClaimRefusesAdoption("0a7a5000-0000-4000-8000-00000000a7a5"));

/** Project one runs and claims OPS with `oneProject`; two then adopts OPS and "Atlas". */
async function siblingClaimRefusesAdoption(oneProject: string): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-claim-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const repoOne = join(root, "one");
  const repoTwo = join(root, "two");
  const repos = [repoOne, repoTwo];
  for (const repo of repos) {
    await mkdir(join(repo, ".harnessd"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
  }
  const configs = [
    { name: "one", repo: repoOne, team: "OPS", project: oneProject },
    { name: "two", repo: repoTwo, team: "WEB", project: "" },
  ];
  for (const item of configs) {
    const dir = join(globalDir, "projects", item.name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "config.toml"),
      [
        `repos = [${JSON.stringify(item.repo)}]`,
        'task_source = "linear"',
        "",
        "[linear]",
        `team_id = "${item.team}"`,
        ...(item.project === "" ? [] : [`project = "${item.project}"`]),
        "",
      ].join("\n"),
    );
  }
  const fake = fixtureFetch();
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: repoOne });
  const unused = async (): Promise<never> => {
    throw new Error("the queue test never dispatches");
  };
  const source = {
    listReady: async () => [],
    listReadyContaining: async () => [],
    listChildren: async () => [],
    getIssue: unused,
    readIssue: unused,
    createIssue: unused,
    updateIssue: unused,
    updateDescription: unused,
    moveTo: unused,
    comment: unused,
    createSubIssue: unused,
    createBlocksRelation: unused,
    probe: async () => "viewer",
    listBoard: async () => [],
    listBoardChildren: async () => [],
    readTick: async () => [],
  } as unknown as TaskSource;
  const app = await createApp({
    repoDir: repoOne,
    globalDir,
    env,
    config,
    status: { repoDir: repoOne, globalDir, env, fetch: fake.fetch },
    checks: async () => [],
    log: () => {},
    linear: source,
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([]);
    assert.equal(app.loops.list().length, 2, "both Projects run");

    const answer = await fetch(`${daemon.url}/api/projects/two/linear/adopt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        team_id: "OPS",
        project: "Atlas",
        states: {
          backlog: "Backlog",
          ready: "Todo",
          in_progress: "Doing",
          in_review: "In Review",
          done: "Done",
          needs_input: "Needs input",
          canceled: "Canceled",
        },
        createStates: ["backlog", "in_review", "needs_input"],
      }),
    });
    assert.equal(answer.status, 409);
    const body = (await answer.json()) as { error: string };
    assert.equal(body.error, "tasks.source.shared");
    assert.deepEqual(fake.created, [], "nothing was created");
    const two = await readFile(join(globalDir, "projects", "two", "config.toml"), "utf8");
    assert.doesNotMatch(two, /adopted_at/);
  } finally {
    await daemon.close();
    app.close();
  }
}

test("a concurrent adoption cannot take a queue another Project is reserving (MET-460 R2)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-reserve-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const repos = [join(root, "one"), join(root, "two")];
  for (const repo of repos) {
    await mkdir(join(repo, ".harnessd"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
    const dir = join(globalDir, "projects", repo.endsWith("one") ? "one" : "two");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "config.toml"),
      [
        `repos = [${JSON.stringify(repo)}]`,
        'task_source = "linear"',
        "",
        "[linear]",
        'team_id = "WEB"',
        "",
      ].join("\n"),
    );
  }
  const fake = fixtureFetch();
  let releaseCreate = () => {};
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let markCreate = () => {};
  const createStarted = new Promise<void>((resolve) => {
    markCreate = resolve;
  });
  const slowFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
    if (body.query?.includes("mutation WorkflowStateCreate")) {
      markCreate();
      await createGate;
    }
    return fake.fetch(input, init);
  }) as typeof fetch;
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: repos[0] as string });
  const app = await createApp({
    repoDir: repos[0] as string,
    globalDir,
    env,
    config,
    status: { repoDir: repos[0] as string, globalDir, env, fetch: slowFetch },
    checks: async () => [
      {
        id: "linear.adopted",
        state: "missing",
        detail: "Linear workspace not adopted yet",
        fix: "Confirm the Linear proposal in the coordinator chat",
      },
    ],
    log: () => {},
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([
      {
        id: "linear.adopted",
        state: "missing",
        detail: "Linear workspace not adopted yet",
        fix: "Confirm the Linear proposal in the coordinator chat",
      },
    ]);
    assert.equal(app.loops.list().length, 0, "both Projects wait in setup");
    const mapping = {
      team_id: "OPS",
      project: "Atlas",
      states: {
        backlog: "Backlog",
        ready: "Todo",
        in_progress: "Doing",
        in_review: "Blocked",
        done: "Done",
        needs_input: "Needs input",
        canceled: "Canceled",
      },
      createStates: ["backlog", "needs_input"],
    };
    const adopt = (name: string) =>
      fetch(`${daemon.url}/api/projects/${name}/linear/adopt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(mapping),
      });
    const first = adopt("one");
    await createStarted;
    const second = await adopt("two");
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { error: string }).error, "tasks.source.shared");
    releaseCreate();
    const answer = await first;
    assert.equal(answer.status, 200, await answer.clone().text());
    // Only the first adoption created states; the loser wrote nothing.
    assert.deepEqual(fake.created, [
      { team: "team-ops", name: "Backlog", type: "backlog" },
      { team: "team-ops", name: "Needs input", type: "started" },
    ]);
    const two = await readFile(join(globalDir, "projects", "two", "config.toml"), "utf8");
    assert.doesNotMatch(two, /adopted_at/);
  } finally {
    await daemon.close();
    app.close();
  }
});

test("an adoption keeps the old queue claim until the source switch (MET-460 R2)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-old-claim-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const repoOne = join(root, "one");
  const repoTwo = join(root, "two");
  for (const repo of [repoOne, repoTwo]) {
    await mkdir(join(repo, ".harnessd"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
  }
  const oneDir = join(globalDir, "projects", "one");
  const twoDir = join(globalDir, "projects", "two");
  await mkdir(oneDir, { recursive: true });
  await mkdir(twoDir, { recursive: true });
  await writeFile(
    join(oneDir, "config.toml"),
    [
      `repos = [${JSON.stringify(repoOne)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "WEB"',
      "",
      "[linear.states]",
      'ready = "Todo"',
      "",
    ].join("\n"),
  );
  // Project two polls no Linear queue, so it can try to adopt one's old queue.
  await writeFile(
    join(twoDir, "config.toml"),
    [`repos = [${JSON.stringify(repoTwo)}]`, 'task_source = "markdown"', ""].join("\n"),
  );

  const fake = fixtureFetch();
  let releaseCreate = () => {};
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let markCreate = () => {};
  const createStarted = new Promise<void>((resolve) => {
    markCreate = resolve;
  });
  let gated = false;
  const slowFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      variables?: { input?: { teamId?: string } };
    };
    if (
      !gated &&
      body.query?.includes("mutation WorkflowStateCreate") &&
      body.variables?.input?.teamId === "team-ops"
    ) {
      gated = true;
      markCreate();
      await createGate;
    }
    return fake.fetch(input, init);
  }) as typeof fetch;
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: repoOne });
  const loopLinear = new LinearClient({
    apiKey: async () => "lin_api_global",
    fetch: fake.fetch,
    scope: { teamId: "WEB" },
    states: { ready: "Todo" },
  });
  const app = await createApp({
    repoDir: repoOne,
    globalDir,
    env,
    config,
    status: { repoDir: repoOne, globalDir, env, fetch: slowFetch },
    checks: async () => [],
    log: () => {},
    linear: loopLinear,
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([]);
    assert.equal(app.loops.list().length, 2, "one polls WEB; two polls its markdown tasks");

    const adopt = (name: string, body: unknown) =>
      fetch(`${daemon.url}/api/projects/${name}/linear/adopt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const toOps = {
      team_id: "OPS",
      project: "Atlas",
      milestone: "Beta",
      states: {
        backlog: "Backlog",
        ready: "Todo",
        in_progress: "Doing",
        in_review: "Blocked",
        done: "Done",
        needs_input: "Needs input",
        canceled: "Canceled",
      },
      area_labels: ["area:api"],
      createStates: ["backlog", "needs_input"],
    };
    const toWeb = {
      team_id: "WEB",
      states: {
        backlog: "Backlog",
        ready: "Todo",
        in_progress: "In Progress",
        in_review: "Review",
        done: "Done",
        needs_input: "Needs input",
        canceled: "Canceled",
      },
      createStates: ["backlog", "in_review", "needs_input", "canceled"],
    };

    // One's adopt is mid-flight, before the config write and the source switch.
    const one = adopt("one", toOps);
    await createStarted;
    assert.deepEqual(fake.created, [], "one has not created its states yet");

    // Two tries to adopt the queue one's live loop still polls. The old claim stays until the
    // switch, so the sibling is refused instead of polling the same queue.
    const refused = await adopt("two", toWeb);
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { error: string }).error, "tasks.source.shared");
    assert.deepEqual(fake.created, [], "the refused sibling created no states");

    releaseCreate();
    const first = await one;
    assert.equal(first.status, 200, await first.clone().text());
    // The switch released WEB, so the sibling may adopt it now.
    const second = await adopt("two", toWeb);
    assert.equal(second.status, 200, await second.clone().text());
  } finally {
    await daemon.close();
    app.close();
  }
});

test("a Project added from the app starts only after the owner adopts (MET-460 R3)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-add-pending-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const baseRepo = join(root, "base");
  const freshRepo = join(root, "fresh");
  for (const repo of [baseRepo, freshRepo]) {
    await mkdir(join(repo, ".harnessd"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
    execFileSync("git", ["remote", "add", "origin", "https://github.com/example/repo.git"], {
      cwd: repo,
    });
  }
  const baseDir = join(globalDir, "projects", "base");
  await mkdir(baseDir, { recursive: true });
  await writeFile(
    join(baseDir, "config.toml"),
    [`repos = [${JSON.stringify(baseRepo)}]`, 'task_source = "markdown"', ""].join("\n"),
  );
  // A repo layer that tries to mark the new Project adopted must not override the pending
  // marker the add writes in the Project layer (R3).
  await writeFile(
    join(freshRepo, ".harnessd", "config.toml"),
    'task_source = "linear"\n\n[linear]\nadopted = true\n',
  );

  const fake = fixtureFetch();
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: baseRepo });
  const checks = (statusOptions: StatusOptions): Promise<Check[]> =>
    runStatus({ ...statusOptions, connectionsOnly: ["linear"] });
  const app = await createApp({
    repoDir: baseRepo,
    globalDir,
    env,
    config,
    status: { repoDir: baseRepo, globalDir, env, fetch: fake.fetch },
    checks,
    log: () => {},
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([]);
    assert.equal(app.loops.list().length, 1, "only the markdown base Project runs");

    const added = await fetch(`${daemon.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "fresh",
        repos: [freshRepo],
        taskSource: "linear",
        linear: { teamId: "OPS" },
      }),
    });
    assert.equal(added.status, 201, await added.clone().text());
    const configPath = join(globalDir, "projects", "fresh", "config.toml");
    assert.match(await readFile(configPath, "utf8"), /adopted = false/);

    const saved = await fetch(`${daemon.url}/api/projects/fresh/secrets/linear.api_key`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "lin_api_project" }),
    });
    assert.equal(saved.status, 200, await saved.clone().text());

    const started = await fetch(`${daemon.url}/api/projects/fresh/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(started.status, 409, await started.clone().text());
    const view = (await started.json()) as { error: string; message: string };
    assert.equal(view.error, "setup_incomplete");
    assert.match(view.message, /linear\.adopted/);
    assert.equal(app.loops.list().length, 1, "nothing dispatches before adoption");
    assert.deepEqual(fake.readyFilters, [], "no Ready read reaches the workspace before adoption");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("an adoption switches at the tick boundary, not mid-tick (MET-460 R2)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-tick-boundary-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const repoOne = join(root, "one");
  const repoTwo = join(root, "two");
  for (const repo of [repoOne, repoTwo]) {
    await mkdir(join(repo, ".harnessd"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
  }
  const oneDir = join(globalDir, "projects", "one");
  const twoDir = join(globalDir, "projects", "two");
  await mkdir(oneDir, { recursive: true });
  await mkdir(twoDir, { recursive: true });
  await writeFile(
    join(oneDir, "config.toml"),
    [
      `repos = [${JSON.stringify(repoOne)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "WEB"',
      "",
      "[linear.states]",
      'ready = "Todo"',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(twoDir, "config.toml"),
    [`repos = [${JSON.stringify(repoTwo)}]`, 'task_source = "markdown"', ""].join("\n"),
  );

  const fake = fixtureFetch();
  let releaseTick = () => {};
  const tickGate = new Promise<void>((resolve) => {
    releaseTick = resolve;
  });
  let markTick = () => {};
  const tickStarted = new Promise<void>((resolve) => {
    markTick = resolve;
  });
  let held = false;
  const mappings: Array<{ teamId?: string; projectId?: string }> = [];
  const unused = async (): Promise<never> => {
    throw new Error("the boundary test never writes");
  };
  const source = {
    listReady: async () => [],
    listReadyContaining: async () => [],
    listChildren: async () => [],
    getIssue: unused,
    readIssue: unused,
    createIssue: unused,
    updateIssue: unused,
    updateDescription: unused,
    moveTo: unused,
    comment: unused,
    createSubIssue: unused,
    createBlocksRelation: unused,
    probe: async () => "viewer",
    listBoard: async () => [],
    listBoardChildren: async () => [],
    readTick: async () => {
      if (!held) {
        held = true;
        markTick();
        await tickGate;
      }
      return [];
    },
    refreshMapping: (mapping: { teamId?: string; projectId?: string }) => {
      mappings.push(mapping);
    },
  } as unknown as TaskSource;
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: repoOne });
  const app = await createApp({
    repoDir: repoOne,
    globalDir,
    env,
    config,
    status: { repoDir: repoOne, globalDir, env, fetch: fake.fetch },
    checks: async () => [],
    log: () => {},
    linear: source,
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([]);
    app.loops.start();
    // The tick is in flight, holding the old WEB Ready read.
    await tickStarted;

    const adopt = (name: string, body: unknown) =>
      fetch(`${daemon.url}/api/projects/${name}/linear/adopt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const toOps = {
      team_id: "OPS",
      project: "Atlas",
      milestone: "Beta",
      states: {
        backlog: "Backlog",
        ready: "Todo",
        in_progress: "Doing",
        in_review: "Blocked",
        done: "Done",
        needs_input: "Needs input",
        canceled: "Canceled",
      },
      createStates: ["backlog", "needs_input"],
    };
    let returned = false;
    const one = adopt("one", toOps).then((answer) => {
      returned = true;
      return answer;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(returned, false, "adopt waits for the tick boundary");
    // The in-flight tick still uses WEB, so its claim stays and no new mapping is applied.
    assert.deepEqual(mappings, [], "no call uses the new source while the tick runs");
    const web = {
      team_id: "WEB",
      states: {
        backlog: "Backlog",
        ready: "Todo",
        in_progress: "In Progress",
        in_review: "Review",
        done: "Done",
        needs_input: "Needs input",
        canceled: "Canceled",
      },
      createStates: ["backlog", "in_review", "needs_input", "canceled"],
    };
    const refused = await adopt("two", web);
    assert.equal(refused.status, 409, "the old claim still guards WEB");
    assert.equal(((await refused.json()) as { error: string }).error, "tasks.source.shared");

    releaseTick();
    const adopted = await one;
    assert.equal(adopted.status, 200, await adopted.clone().text());
    const applied = mappings as Array<{ teamId?: string }>;
    assert.equal(
      applied.some((mapping) => mapping.teamId === "OPS"),
      true,
      "the switch applies before the route answers",
    );
    const second = await adopt("two", web);
    assert.equal(second.status, 200, "the old queue is free after the switch");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("a repo UUID project override reserves the canonical queue a sibling names (MET-460 R1)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-uuid-project-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const repoOne = join(root, "one");
  const repoTwo = join(root, "two");
  for (const repo of [repoOne, repoTwo]) {
    await mkdir(join(repo, ".harnessd"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
  }
  const oneDir = join(globalDir, "projects", "one");
  const twoDir = join(globalDir, "projects", "two");
  await mkdir(oneDir, { recursive: true });
  await mkdir(twoDir, { recursive: true });
  await writeFile(
    join(oneDir, "config.toml"),
    [
      `repos = [${JSON.stringify(repoOne)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "OPS"',
      'project = "Atlas"',
      "",
    ].join("\n"),
  );
  // The repo layer names the same project by UUID. The route must reserve the canonical name
  // so a sibling that names "Atlas" cannot take the same queue.
  await writeFile(
    join(repoOne, ".harnessd", "config.toml"),
    'task_source = "linear"\n\n[linear]\nproject = "0a7a5000-0000-4000-8000-00000000a7a5"\n',
  );
  await writeFile(
    join(twoDir, "config.toml"),
    [`repos = [${JSON.stringify(repoTwo)}]`, 'task_source = "markdown"', ""].join("\n"),
  );

  const fake = fixtureFetch();
  let releaseCreate = () => {};
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let markCreate = () => {};
  const createStarted = new Promise<void>((resolve) => {
    markCreate = resolve;
  });
  let gated = false;
  const slowFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      variables?: { input?: { teamId?: string } };
    };
    if (
      !gated &&
      body.query?.includes("mutation WorkflowStateCreate") &&
      body.variables?.input?.teamId === "team-ops"
    ) {
      gated = true;
      markCreate();
      await createGate;
    }
    return fake.fetch(input, init);
  }) as typeof fetch;
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: repoOne });
  const loopLinear = new LinearClient({
    apiKey: async () => "lin_api_global",
    fetch: fake.fetch,
    scope: { teamId: "OPS", projectName: "Atlas" },
  });
  const app = await createApp({
    repoDir: repoOne,
    globalDir,
    env,
    config,
    status: { repoDir: repoOne, globalDir, env, fetch: slowFetch },
    checks: async () => [],
    log: () => {},
    linear: loopLinear,
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([]);
    const mapping = {
      team_id: "OPS",
      project: "Atlas",
      states: {
        backlog: "Backlog",
        ready: "Todo",
        in_progress: "Doing",
        in_review: "Blocked",
        done: "Done",
        needs_input: "Needs input",
        canceled: "Canceled",
      },
      createStates: ["backlog", "needs_input"],
    };
    const adopt = (name: string) =>
      fetch(`${daemon.url}/api/projects/${name}/linear/adopt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(mapping),
      });

    const one = adopt("one");
    await createStarted;
    const refused = await adopt("two");
    assert.equal(refused.status, 409, "the canonical project name guards the queue");
    assert.equal(((await refused.json()) as { error: string }).error, "tasks.source.shared");

    releaseCreate();
    const first = await one;
    assert.equal(first.status, 200, await first.clone().text());
    const text = await readFile(join(oneDir, "config.toml"), "utf8");
    assert.match(text, /project = "Atlas"/, "the canonical project name is saved");
    assert.doesNotMatch(text, /project = "0a7a5000-0000-4000-8000-00000000a7a5"/);
    await app.linear()?.listReady();
    assert.equal(fake.readyFilters.at(-1), "Todo");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("a repo mapping change during adoption commits nothing and 409s (MET-460 R1)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-drift-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const repoOne = join(root, "one");
  const repoTwo = join(root, "two");
  for (const repo of [repoOne, repoTwo]) {
    await mkdir(join(repo, ".harnessd"), { recursive: true });
    execFileSync("git", ["init", "--quiet"], { cwd: repo });
  }
  const oneDir = join(globalDir, "projects", "one");
  const twoDir = join(globalDir, "projects", "two");
  await mkdir(oneDir, { recursive: true });
  await mkdir(twoDir, { recursive: true });
  const configPath = join(oneDir, "config.toml");
  await writeFile(
    configPath,
    [
      `repos = [${JSON.stringify(repoOne)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "OPS"',
      "",
    ].join("\n"),
  );
  await writeFile(
    join(twoDir, "config.toml"),
    [`repos = [${JSON.stringify(repoTwo)}]`, 'task_source = "markdown"', ""].join("\n"),
  );

  const fake = fixtureFetch();
  let releaseCreate = () => {};
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let markCreate = () => {};
  const createStarted = new Promise<void>((resolve) => {
    markCreate = resolve;
  });
  let gated = false;
  const slowFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query?: string;
      variables?: { input?: { teamId?: string } };
    };
    if (!gated && body.query?.includes("mutation WorkflowStateCreate")) {
      gated = true;
      markCreate();
      await createGate;
    }
    return fake.fetch(input, init);
  }) as typeof fetch;
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: repoOne });
  let mapped = 0;
  const loopLinear = new LinearClient({
    apiKey: async () => "lin_api_global",
    fetch: fake.fetch,
    scope: { teamId: "OPS" },
  });
  const originalRefresh = loopLinear.refreshMapping.bind(loopLinear);
  loopLinear.refreshMapping = (mapping) => {
    mapped += 1;
    originalRefresh(mapping);
  };
  const app = await createApp({
    repoDir: repoOne,
    globalDir,
    env,
    config,
    status: { repoDir: repoOne, globalDir, env, fetch: slowFetch },
    checks: async () => [],
    log: () => {},
    linear: loopLinear,
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([]);
    const adopt = fetch(`${daemon.url}/api/projects/one/linear/adopt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        team_id: "OPS",
        states: {
          backlog: "Backlog",
          ready: "Todo",
          in_progress: "Doing",
          in_review: "Blocked",
          done: "Done",
          needs_input: "Needs input",
          canceled: "Canceled",
        },
        createStates: ["backlog", "needs_input"],
      }),
    });
    await createStarted;
    // The repo layer changes the team while the remote state call is still running.
    await writeFile(
      join(repoOne, ".harnessd", "config.toml"),
      'task_source = "linear"\n\n[linear]\nteam_id = "WEB"\n',
    );
    releaseCreate();
    const answer = await adopt;
    assert.equal(answer.status, 409, await answer.clone().text());
    assert.equal(((await answer.json()) as { error: string }).error, "linear_mapping_changed");
    assert.doesNotMatch(await readFile(configPath, "utf8"), /adopted_at/, "nothing is written");
    assert.equal(mapped, 0, "the live source never activates the drifted mapping");
    assert.equal(app.linear(), loopLinear, "the old source stays active");
  } finally {
    await daemon.close();
    app.close();
  }
});

test("a key save during adoption fails the stale survey and keeps the old mapping (MET-460 R2)", async () => {
  const root = await mkdtemp(join(tmpdir(), "harnessd-linear-key-race-"));
  roots.push(root);
  const globalDir = join(root, "global");
  const uiDir = join(root, "ui");
  await mkdir(uiDir, { recursive: true });
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>harnessd</title>");
  const repo = join(root, "repo");
  await mkdir(join(repo, ".harnessd"), { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd: repo });
  const projectDir = join(globalDir, "projects", "app");
  await mkdir(projectDir, { recursive: true });
  const configPath = join(projectDir, "config.toml");
  await writeFile(
    configPath,
    [
      `repos = [${JSON.stringify(repo)}]`,
      'task_source = "linear"',
      "",
      "[linear]",
      'team_id = "OPS"',
      "",
    ].join("\n"),
  );

  const fake = fixtureFetch();
  let releaseCreate = () => {};
  const createGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let markCreate = () => {};
  const createStarted = new Promise<void>((resolve) => {
    markCreate = resolve;
  });
  let gated = false;
  const slowFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
    if (!gated && body.query?.includes("mutation WorkflowStateCreate")) {
      gated = true;
      markCreate();
      await createGate;
    }
    return fake.fetch(input, init);
  }) as typeof fetch;
  const env = { HARNESSD_HOME: globalDir, LINEAR_API_KEY: "lin_api_global" };
  const config = await loadConfigForRepo({ globalDir, repoDir: repo });
  const app = await createApp({
    repoDir: repo,
    globalDir,
    env,
    config,
    status: { repoDir: repo, globalDir, env, fetch: slowFetch },
    checks: async () => [],
    log: () => {},
    permissionMode: "auto",
    uiDir,
  });
  const daemon = await startDaemon({ routes: app.routes });
  try {
    await app.prepare();
    await app.begin([]);
    const saved = await fetch(`${daemon.url}/api/projects/app/secrets/linear.api_key`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "lin_api_old" }),
    });
    assert.equal(saved.status, 200, await saved.clone().text());

    const adopt = fetch(`${daemon.url}/api/projects/app/linear/adopt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        team_id: "OPS",
        states: {
          backlog: "Backlog",
          ready: "Todo",
          in_progress: "Doing",
          in_review: "Blocked",
          done: "Done",
          needs_input: "Needs input",
          canceled: "Canceled",
        },
        createStates: ["backlog", "needs_input"],
      }),
    });
    await createStarted;
    const replaced = await fetch(`${daemon.url}/api/projects/app/secrets/linear.api_key`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "lin_api_new" }),
    });
    assert.equal(replaced.status, 200, await replaced.clone().text());
    releaseCreate();
    const answer = await adopt;
    assert.equal(answer.status, 409, await answer.clone().text());
    assert.equal(((await answer.json()) as { error: string }).error, "linear_key_changed");
    const text = await readFile(configPath, "utf8");
    assert.doesNotMatch(text, /adopted_at/);
  } finally {
    await daemon.close();
    app.close();
  }
});
