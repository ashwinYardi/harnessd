// A fake Linear GraphQL server for the workspace survey (MET-459, MET-1034), and a query
// complexity estimate that follows Linear's published rules. The harnessd build excludes
// *.test-util.ts from dist (tsconfig.build.json).

/** Linear refuses a query above this complexity. */
export const LINEAR_COMPLEXITY_LIMIT = 10_000;

/** Linear's default page size when a connection has no `first:` argument. */
const DEFAULT_FIRST = 50;

/**
 * Estimates a query's complexity by Linear's rules: a scalar costs 0.1, an object costs 1,
 * and a connection multiplies its children by its `first` (default 50). The estimate errs
 * high, so a query under the limit here stays under it at Linear.
 */
export function estimateComplexity(query: string, variables: Record<string, unknown> = {}): number {
  const tokens =
    query.match(/"(?:[^"\\]|\\.)*"|\$?[A-Za-z_][A-Za-z0-9_]*|-?\d+(?:\.\d+)?|[{}():,!\][=]/g) ?? [];
  let at = 0;
  const peek = () => tokens[at];
  const next = () => tokens[at++];

  // Skip the operation header: `query Name($a: T, …)`.
  while (at < tokens.length && peek() !== "{") {
    if (next() === "(") skipUntilClose("(", ")");
  }

  function skipUntilClose(open: string, close: string): void {
    let depth = 1;
    while (at < tokens.length && depth > 0) {
      const token = next();
      if (token === open) depth += 1;
      if (token === close) depth -= 1;
    }
  }

  /** Reads `(name: value, …)` and returns the resolved `first`, if any. */
  function readArgs(): number | undefined {
    let first: number | undefined;
    let depth = 1;
    while (at < tokens.length && depth > 0) {
      const token = next();
      if (token === "(" || token === "{" || token === "[") depth += 1;
      else if (token === ")" || token === "}" || token === "]") depth -= 1;
      else if (depth === 1 && token === "first" && peek() === ":") {
        next();
        const value = next() ?? "";
        const resolved = value.startsWith("$") ? variables[value.slice(1)] : Number(value);
        if (typeof resolved === "number" && Number.isFinite(resolved)) first = resolved;
      }
    }
    return first;
  }

  /** Reads `{ … }` and returns the cost of its fields and their names. */
  function readSelection(): { cost: number; fields: string[] } {
    next(); // "{"
    let cost = 0;
    const fields: string[] = [];
    while (at < tokens.length && peek() !== "}") {
      let field = next() ?? "";
      if (peek() === ":") {
        next(); // an alias: the real name follows
        field = next() ?? "";
      }
      fields.push(field);
      let first: number | undefined;
      if (peek() === "(") {
        next();
        first = readArgs();
      }
      if (peek() === "{") {
        const children = readSelection();
        // A connection is a field whose own children include `nodes`.
        const isConnection = children.fields.includes("nodes");
        cost += 1 + (isConnection ? (first ?? DEFAULT_FIRST) * children.cost : children.cost);
      } else {
        cost += 0.1;
      }
    }
    next(); // "}"
    return { cost, fields };
  }

  return peek() === "{" ? readSelection().cost : 0;
}

/** One team as the fake workspace holds it: the shape the old single survey query read. */
export interface FakeSurveyTeam {
  id: string;
  key: string;
  name: string;
  states: { nodes: unknown[] };
  labels: { nodes: unknown[] };
  projects: {
    nodes: Array<{ id: string; name: string; projectMilestones: { nodes: unknown[] } }>;
  };
}

/** One issue of the fake workspace, in the survey's raw issue shape; it may hold more fields. */
export interface FakeSurveyIssue {
  identifier: string;
  state: { name: string; type: string } | null;
}

interface Payload {
  query: string;
  variables?: Record<string, unknown>;
}

/** The literal `first:` of a named connection in a query, or Linear's default. */
function firstOf(query: string, connection: string): number {
  const match = new RegExp(`\\b${connection}\\(([^)]*)\\)`).exec(query);
  const literal = match?.[1] && /first:\s*(\d+)/.exec(match[1]);
  return literal ? Number(literal[1]) : DEFAULT_FIRST;
}

/** One page of a list, with the cursor as the index of the next item. */
function page<T>(
  nodes: T[],
  first: number,
  after: unknown,
): {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
} {
  const start = typeof after === "string" ? Number(after) : 0;
  const end = start + first;
  const hasNextPage = end < nodes.length;
  return {
    nodes: nodes.slice(start, end),
    pageInfo: { hasNextPage, endCursor: hasNextPage ? String(end) : null },
  };
}

/**
 * Answers one survey request over a fake workspace, paging every list by the `first:` the
 * query asks for. It answers undefined for any other operation.
 */
export function answerSurvey(
  teams: FakeSurveyTeam[],
  issues: Record<string, FakeSurveyIssue[]>,
  payload: Payload,
): unknown {
  const { query } = payload;
  const vars = payload.variables ?? {};
  const name = /query (\w+)/.exec(query)?.[1];
  const team = teams.find((candidate) => candidate.id === vars.id);
  const projects = teams.flatMap((candidate) => candidate.projects.nodes);
  const withMilestones = (
    project: FakeSurveyTeam["projects"]["nodes"][number],
  ): Record<string, unknown> => ({
    id: project.id,
    name: project.name,
    projectMilestones: page(
      project.projectMilestones.nodes,
      firstOf(query, "projectMilestones"),
      undefined,
    ),
  });
  switch (name) {
    case "SurveyTeams":
      return {
        teams: page(
          teams.map(({ id, key, name: teamName }) => ({ id, key, name: teamName })),
          Number(vars.first ?? DEFAULT_FIRST),
          vars.after,
        ),
      };
    case "SurveyTeam": {
      if (!team) return { team: null };
      const projectPage = page(team.projects.nodes, firstOf(query, "projects"), undefined);
      return {
        team: {
          states: page(team.states.nodes, firstOf(query, "states"), undefined),
          labels: page(team.labels.nodes, firstOf(query, "labels"), undefined),
          projects: { ...projectPage, nodes: projectPage.nodes.map(withMilestones) },
        },
      };
    }
    case "SurveyTeamStates":
      return {
        team: team && { states: page(team.states.nodes, firstOf(query, "states"), vars.after) },
      };
    case "SurveyTeamLabels":
      return {
        team: team && { labels: page(team.labels.nodes, firstOf(query, "labels"), vars.after) },
      };
    case "SurveyTeamProjects": {
      if (!team) return { team: null };
      const projectPage = page(team.projects.nodes, firstOf(query, "projects"), vars.after);
      return {
        team: { projects: { ...projectPage, nodes: projectPage.nodes.map(withMilestones) } },
      };
    }
    case "SurveyProjectMilestones": {
      const project = projects.find((candidate) => candidate.id === vars.id);
      return {
        project: project && {
          projectMilestones: page(
            project.projectMilestones.nodes,
            firstOf(query, "projectMilestones"),
            vars.after,
          ),
        },
      };
    }
    case "SurveyIssues": {
      const filter = vars.filter as { team?: { id?: { eq?: string } } } | undefined;
      const open = (issues[filter?.team?.id?.eq ?? ""] ?? []).filter(
        (issue) => issue.state?.type !== "completed",
      );
      return { issues: page(open, Number(vars.first ?? DEFAULT_FIRST), vars.after) };
    }
    default:
      return undefined;
  }
}

/**
 * Answers a survey request from a workspace in the old single-query shape
 * (`{ teams: { nodes } }`), with no open issues; any other request gets that data as is.
 */
export function surveyOr<T extends { teams: { nodes: FakeSurveyTeam[] } }>(
  payload: Payload,
  data: T,
): unknown {
  return answerSurvey(data.teams.nodes, {}, payload) ?? data;
}
