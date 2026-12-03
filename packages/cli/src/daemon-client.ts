// The CLI's one client for the daemon's loopback API (D-024). `pause`, `resume` and
// `ctl` use it; it reads where the daemon listens from daemon.json, the file the
// daemon writes when it starts (control/daemon-file.ts).
import { isProjectName, readDaemonInfo } from "@harnessd/daemon";

/** The variable that names the Project for ctl; each Project's chat shim sets it (MET-407). */
export const PROJECT_ENV = "HARNESSD_PROJECT";

/**
 * A Project route's path for `project`: `/api/board` → `/api/projects/<name>/board`. With no
 * Project the old route is used, which answers for the only Project (MET-407).
 */
export function projectPath(project: string | undefined, path: string): string {
  if (project === undefined) return path;
  if (!isProjectName(project)) throw new Error(`"${project}" is not a Project name.`);
  return `/api/projects/${project}${path.slice("/api".length)}`;
}

/** Long enough for a SIGKILL after the 5 s grace, plus the Linear updates. */
export const DAEMON_REQUEST_TIMEOUT_MS = 20_000;

/** What the client learned about a failed exchange. */
export interface DaemonErrorDetails {
  /** Base url of the daemon, without the endpoint path. */
  url: string;
  /** HTTP status, when the daemon answered. */
  status?: number;
  /** `error` from the body, `http_error`, or `unreachable`. */
  code: string;
  message: string;
  /** Field errors from a body for a form to show inline. */
  fields?: Record<string, string>;
  /** The transport or body failure, when the daemon did not answer. */
  cause?: unknown;
}

/**
 * The one error the client throws: the base url, the status and code of the answer,
 * its message and, when the API sent them, the field errors. Callers that print for a
 * person build their own line from the fields; the message is for `ctl` and logs.
 */
export class DaemonError extends Error {
  readonly url: string;
  readonly status: number | undefined;
  readonly code: string;
  readonly fields: Record<string, string> | undefined;

  constructor(details: DaemonErrorDetails) {
    super(details.message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = "DaemonError";
    this.url = details.url;
    this.status = details.status;
    this.code = details.code;
    this.fields = details.fields;
  }
}

export interface DaemonClient {
  /** GETs `path` on the recorded daemon; undefined when no daemon is running. */
  get(path: string): Promise<unknown>;
  /** POSTs `body` as JSON to `path`; undefined when no daemon is running. */
  post(path: string, body: unknown): Promise<unknown>;
}

export interface DaemonClientOptions {
  /** Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Defaults to DAEMON_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
}

function fieldsOf(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const fields: Record<string, string> = {};
  for (const [key, field] of Object.entries(value)) {
    if (typeof field !== "string") return undefined;
    fields[key] = field;
  }
  return fields;
}

/** A 2xx or error body must be JSON; an empty or broken one is a failed exchange. */
function parseBody(text: string): unknown {
  return JSON.parse(text);
}

/** The reason a rejection carries, for logs: any value can be thrown, not only an Error. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * True when the rejection names a refused connection: undici puts the code in `cause`,
 * a test double or another caller may put it on the rejection itself.
 */
function isRefused(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const direct = (error as { code?: unknown }).code;
  const cause = (error as { cause?: unknown }).cause;
  const nested =
    typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
  return direct === "ECONNREFUSED" || nested === "ECONNREFUSED";
}

function didNotAnswer(url: string, cause: unknown): DaemonError {
  return new DaemonError({
    url,
    code: "unreachable",
    message: `${url} did not answer: ${reasonOf(cause)}`,
    cause,
  });
}

/** Maps the `{ error, message, fields }` body router.ts sends to one DaemonError. */
async function responseError(url: string, res: Response): Promise<DaemonError> {
  const fallback = `${url} answered ${res.status}`;
  let body: unknown;
  try {
    body = parseBody(await res.text());
  } catch {
    body = undefined;
  }
  const value = body as { error?: unknown; message?: unknown; fields?: unknown } | undefined;
  if (typeof value !== "object" || value === null || typeof value.error !== "string") {
    return new DaemonError({ url, status: res.status, code: "http_error", message: fallback });
  }
  const message = typeof value.message === "string" ? value.message : fallback;
  const fields = fieldsOf(value.fields);
  return new DaemonError({
    url,
    status: res.status,
    code: value.error,
    message,
    ...(fields === undefined ? {} : { fields }),
  });
}

export function createDaemonClient(
  globalDir: string,
  options: DaemonClientOptions = {},
): DaemonClient {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DAEMON_REQUEST_TIMEOUT_MS;

  async function request(path: string, init: RequestInit): Promise<unknown> {
    const info = await readDaemonInfo(globalDir);
    if (info === undefined) return undefined;
    const url = `${info.url}${path}`;
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (cause) {
      // A refused connection is a daemon that stopped without cleaning up: none is running.
      if (isRefused(cause)) return undefined;
      throw didNotAnswer(info.url, cause);
    }
    if (!res.ok) throw await responseError(info.url, res);
    try {
      return parseBody(await res.text());
    } catch (cause) {
      // The old `res.json()` failure: a 2xx with no body, or one that is not JSON.
      throw didNotAnswer(info.url, cause);
    }
  }

  return {
    get: (path) => request(path, { method: "GET" }),
    post: (path, body) =>
      request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
}
