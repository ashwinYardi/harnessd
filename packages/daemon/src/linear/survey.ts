// The read-only Linear workspace survey (MET-459, D-096). Raw GraphQL through the existing
// LinearClient request path, so every call waits on the shared limit gate (D-094). It writes
// nothing and keeps no copy: it returns what one key's organization holds, for the
// coordinator's proposal.
//
// Linear refuses a query above 10,000 complexity, and each connection multiplies its children
// by its `first` (default 50). So the survey never nests lists under the team list: it reads
// the teams, then one structure query per team, then the team's open issues, all in pages
// (MET-1034). A list longer than its first page costs one more small request per page.
import type {
  LinearSurvey,
  LinearSurveyIssue,
  LinearSurveyLabel,
  LinearSurveyMilestone,
  LinearSurveyProject,
  LinearSurveyState,
  LinearSurveyTeam,
} from "@harnessd/shared";
import type { LinearClient } from "./client.ts";

const PAGE_SIZE = 50;
const TEAM_PAGE = 50;

const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const STATES = `nodes { id name type position } ${PAGE_INFO}`;
const LABELS = `nodes { id name } ${PAGE_INFO}`;
const MILESTONES = `nodes { id name } ${PAGE_INFO}`;
const PROJECTS = `nodes { id name projectMilestones(first: 20) { ${MILESTONES} } } ${PAGE_INFO}`;

// About 70 complexity per page of 50 teams.
const SURVEY_TEAMS_QUERY = `query SurveyTeams($first: Int!, $after: String) {
  teams(first: $first, after: $after) { nodes { id key name } ${PAGE_INFO} }
}`;

// About 850 complexity: the first page of each list one team holds.
const SURVEY_TEAM_QUERY = `query SurveyTeam($id: String!) {
  team(id: $id) {
    states(first: 100) { ${STATES} }
    labels(first: 100) { ${LABELS} }
    projects(first: 20) { ${PROJECTS} }
  }
}`;

// The next pages, for a list longer than its first page.
const SURVEY_TEAM_STATES_QUERY = `query SurveyTeamStates($id: String!, $after: String) {
  team(id: $id) { states(first: 100, after: $after) { ${STATES} } }
}`;

const SURVEY_TEAM_LABELS_QUERY = `query SurveyTeamLabels($id: String!, $after: String) {
  team(id: $id) { labels(first: 100, after: $after) { ${LABELS} } }
}`;

const SURVEY_TEAM_PROJECTS_QUERY = `query SurveyTeamProjects($id: String!, $after: String) {
  team(id: $id) { projects(first: 20, after: $after) { ${PROJECTS} } }
}`;

const SURVEY_PROJECT_MILESTONES_QUERY = `query SurveyProjectMilestones($id: String!, $after: String) {
  project(id: $id) { projectMilestones(first: 100, after: $after) { ${MILESTONES} } }
}`;

// About 3,000 complexity per page of 50 issues.
const SURVEY_ISSUES_QUERY = `query SurveyIssues($filter: IssueFilter!, $first: Int!, $after: String) {
  issues(filter: $filter, first: $first, after: $after, orderBy: updatedAt) {
    nodes {
      id
      identifier
      title
      description
      state { name type }
      labels(first: 50) { nodes { name } }
      project { name }
      projectMilestone { name }
    }
    ${PAGE_INFO}
  }
}`;

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface Page<T> {
  nodes: T[];
  pageInfo: PageInfo;
}

interface RawSurveyProject {
  id: string;
  name: string;
  projectMilestones: Page<LinearSurveyMilestone>;
}

interface RawSurveyIssue {
  identifier: string;
  title: string;
  description: string | null;
  state: { name: string; type: string } | null;
  labels: { nodes: Array<{ name: string }> };
  project: { name: string } | null;
  projectMilestone: { name: string } | null;
}

interface TeamsData {
  teams: Page<{ id: string; key: string; name: string }> | null;
}

interface TeamData {
  team: {
    states: Page<LinearSurveyState>;
    labels: Page<LinearSurveyLabel>;
    projects: Page<RawSurveyProject>;
  } | null;
}

interface IssuesData {
  issues: Page<RawSurveyIssue> | null;
}

/**
 * Reads the pages after a first page until the list ends. `next` asks for the page after
 * one cursor and answers null when Linear returns no list.
 */
async function rest<T>(
  first: Page<T>,
  next: (after: string) => Promise<Page<T> | null>,
): Promise<T[]> {
  const nodes = [...first.nodes];
  let info = first.pageInfo;
  while (info.hasNextPage && info.endCursor) {
    const page = await next(info.endCursor);
    if (!page) throw new Error("Linear returned no list in the survey.");
    nodes.push(...page.nodes);
    info = page.pageInfo;
  }
  return nodes;
}

/** The markdown headings of a body, in order, with the `#` markers removed. */
export function headingsOf(body: string | null | undefined): string[] {
  const headings: string[] = [];
  for (const line of (body ?? "").split(/\r?\n/)) {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (match?.[1] !== undefined && match[1] !== "") headings.push(match[1]);
  }
  return headings;
}

function count(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/** Reads every open issue of one team, keeping the first 50 as the samples. */
async function surveyIssues(
  client: LinearClient,
  teamId: string,
): Promise<{
  openByState: Record<string, number>;
  openByLabel: Record<string, number>;
  sampleIssues: LinearSurveyIssue[];
}> {
  const openByState: Record<string, number> = {};
  const openByLabel: Record<string, number> = {};
  const sampleIssues: LinearSurveyIssue[] = [];
  // Not completed; canceled issues are skipped below, so the count is the team's open work.
  const filter = {
    team: { id: { eq: teamId } },
    state: { type: { neq: "completed" } },
  };
  let after: string | null = null;
  for (;;) {
    const data: IssuesData = await client.request<IssuesData>(SURVEY_ISSUES_QUERY, {
      filter,
      first: PAGE_SIZE,
      after,
    });
    const issues = data.issues;
    if (!issues) throw new Error("Linear returned no issues field in the survey.");
    for (const raw of issues.nodes) {
      if (raw.state?.type === "canceled") continue;
      const state = raw.state?.name ?? "Unknown";
      count(openByState, state);
      const labels = raw.labels.nodes.map((label) => label.name);
      for (const label of labels) count(openByLabel, label);
      if (sampleIssues.length < PAGE_SIZE) {
        const sample: LinearSurveyIssue = {
          key: raw.identifier,
          title: raw.title,
          state,
          labels,
          headings: headingsOf(raw.description),
        };
        if (raw.project?.name !== undefined) sample.project = raw.project.name;
        if (raw.projectMilestone?.name !== undefined) {
          sample.milestone = raw.projectMilestone.name;
        }
        sampleIssues.push(sample);
      }
    }
    const { hasNextPage, endCursor } = issues.pageInfo;
    if (!hasNextPage || !endCursor) break;
    after = endCursor;
  }
  return { openByState, openByLabel, sampleIssues };
}

async function surveyProject(
  client: LinearClient,
  raw: RawSurveyProject,
): Promise<LinearSurveyProject> {
  const milestones = await rest(raw.projectMilestones, async (after) => {
    const data = await client.request<{
      project: { projectMilestones: Page<LinearSurveyMilestone> } | null;
    }>(SURVEY_PROJECT_MILESTONES_QUERY, { id: raw.id, after });
    return data.project?.projectMilestones ?? null;
  });
  return {
    id: raw.id,
    name: raw.name,
    milestones: milestones.map((milestone) => ({ id: milestone.id, name: milestone.name })),
  };
}

async function surveyTeam(
  client: LinearClient,
  raw: { id: string; key: string; name: string },
): Promise<LinearSurveyTeam> {
  const data = await client.request<TeamData>(SURVEY_TEAM_QUERY, { id: raw.id });
  const team = data.team;
  if (!team) throw new Error(`Linear returned no team ${raw.key} in the survey.`);
  const nextPage = async <K extends keyof NonNullable<TeamData["team"]>>(
    query: string,
    field: K,
    after: string,
  ) => {
    const page = await client.request<{ team: Pick<NonNullable<TeamData["team"]>, K> | null }>(
      query,
      { id: raw.id, after },
    );
    return page.team?.[field] ?? null;
  };
  const states = await rest(team.states, (after) =>
    nextPage(SURVEY_TEAM_STATES_QUERY, "states", after),
  );
  const labels = await rest(team.labels, (after) =>
    nextPage(SURVEY_TEAM_LABELS_QUERY, "labels", after),
  );
  const rawProjects = await rest(team.projects, (after) =>
    nextPage(SURVEY_TEAM_PROJECTS_QUERY, "projects", after),
  );
  const projects: LinearSurveyProject[] = [];
  for (const project of rawProjects) projects.push(await surveyProject(client, project));
  const issues = await surveyIssues(client, raw.id);
  return {
    id: raw.id,
    key: raw.key,
    name: raw.name,
    states: states.map((state) => ({
      id: state.id,
      name: state.name,
      type: state.type,
      position: state.position,
    })),
    labels: labels.map((label) => ({ id: label.id, name: label.name })),
    projects,
    ...issues,
  };
}

/** The workspace one key reaches, with each team's states, labels, projects and open work. */
export async function surveyWorkspace(client: LinearClient): Promise<LinearSurvey> {
  const fetchTeams = async (after: string | null) => {
    const data = await client.request<TeamsData>(SURVEY_TEAMS_QUERY, { first: TEAM_PAGE, after });
    return data.teams;
  };
  const firstPage = await fetchTeams(null);
  const teams = firstPage ? await rest(firstPage, fetchTeams) : [];
  const out: LinearSurveyTeam[] = [];
  for (const team of teams) out.push(await surveyTeam(client, team));
  return { teams: out };
}
