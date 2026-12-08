// The read-only Linear workspace survey (MET-459, D-096). Raw GraphQL through the existing
// LinearClient request path, so every call waits on the shared limit gate (D-094). It writes
// nothing and keeps no copy: it returns what one key's organization holds, for the
// coordinator's proposal.
import type {
  LinearSurvey,
  LinearSurveyIssue,
  LinearSurveyProject,
  LinearSurveyTeam,
} from "@harnessd/shared";
import type { LinearClient } from "./client.ts";

const PAGE_SIZE = 50;
const TEAM_LIMIT = 100;

const SURVEY_TEAMS_QUERY = `query SurveyTeams($first: Int!) {
  teams(first: $first) {
    nodes {
      id
      key
      name
      states(first: 100) { nodes { id name type position } }
      labels(first: 250) { nodes { id name } }
      projects(first: 50) {
        nodes { id name projectMilestones(first: 100) { nodes { id name } } }
      }
    }
  }
}`;

const SURVEY_ISSUES_QUERY = `query SurveyIssues($filter: IssueFilter!, $first: Int!, $after: String) {
  issues(filter: $filter, first: $first, after: $after, orderBy: updatedAt) {
    nodes {
      id
      identifier
      title
      description
      state { name type }
      labels { nodes { name } }
      project { name }
      projectMilestone { name }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

interface RawSurveyState {
  id: string;
  name: string;
  type: string;
  position: number;
}

interface RawSurveyLabel {
  id: string;
  name: string;
}

interface RawSurveyProject {
  id: string;
  name: string;
  projectMilestones: { nodes: Array<{ id: string; name: string }> };
}

interface RawSurveyTeam {
  id: string;
  key: string;
  name: string;
  states: { nodes: RawSurveyState[] };
  labels: { nodes: RawSurveyLabel[] };
  projects: { nodes: RawSurveyProject[] };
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
  teams: { nodes: RawSurveyTeam[] } | null;
}

interface IssuesData {
  issues: {
    nodes: RawSurveyIssue[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  } | null;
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

async function surveyTeam(client: LinearClient, raw: RawSurveyTeam): Promise<LinearSurveyTeam> {
  const projects: LinearSurveyProject[] = raw.projects.nodes.map((project) => ({
    id: project.id,
    name: project.name,
    milestones: project.projectMilestones.nodes.map((milestone) => ({
      id: milestone.id,
      name: milestone.name,
    })),
  }));
  const issues = await surveyIssues(client, raw.id);
  return {
    id: raw.id,
    key: raw.key,
    name: raw.name,
    states: raw.states.nodes.map((state) => ({
      id: state.id,
      name: state.name,
      type: state.type,
      position: state.position,
    })),
    labels: raw.labels.nodes.map((label) => ({ id: label.id, name: label.name })),
    projects,
    ...issues,
  };
}

/** The workspace one key reaches, with each team's states, labels, projects and open work. */
export async function surveyWorkspace(client: LinearClient): Promise<LinearSurvey> {
  const data = await client.request<TeamsData>(SURVEY_TEAMS_QUERY, { first: TEAM_LIMIT });
  const teams = data.teams?.nodes ?? [];
  const out: LinearSurveyTeam[] = [];
  for (const team of teams) out.push(await surveyTeam(client, team));
  return { teams: out };
}
