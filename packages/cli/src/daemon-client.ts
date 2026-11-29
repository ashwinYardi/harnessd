// The CLI's one client for the daemon's loopback API (D-024). `pause`, `resume` and
// `ctl` use it; it reads where the daemon listens from daemon.json, the file the
// daemon writes when it starts (control/daemon-file.ts).
import { readDaemonInfo } from "@harnessd/daemon";

/** Long enough for a SIGKILL after the 5 s grace, plus the Linear updates. */
export const DAEMON_REQUEST_TIMEOUT_MS = 20_000;

/**
 * The one error the client throws: the status and code of the answer, its message and,
 * when the API sent field errors for a form, the `fields` record from the body.
 */
export class DaemonError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Record<string, string> | undefined;

  constructor(status: number, code: string, message: string, fields?: Record<string, string>) {
    super(message);
    this.name = "DaemonError";
    this.status = status;
    this.code = code;
    this.fields = fields;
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

function parseBody(text: string): unknown {
  return text.trim() === "" ? undefined : JSON.parse(text);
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
    return new DaemonError(res.status, "http_error", fallback);
  }
  const message = typeof value.message === "string" ? value.message : fallback;
  return new DaemonError(res.status, value.error, message, fieldsOf(value.fields));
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
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      // A refused connection is a daemon that stopped without cleaning up: none is running.
      if (cause === "ECONNREFUSED") return undefined;
      throw new DaemonError(0, "unreachable", `${url} did not answer: ${(error as Error).message}`);
    }
    if (!res.ok) throw await responseError(url, res);
    try {
      return parseBody(await res.text());
    } catch (error) {
      throw new DaemonError(0, "unreachable", `${url} did not answer: ${(error as Error).message}`);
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
