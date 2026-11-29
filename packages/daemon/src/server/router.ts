// A small JSON router for the daemon's local HTTP API. See docs/API.md.
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { QUEUE_SIZE } from "./events.ts";

export type HttpMethod = "GET" | "POST";

export interface ApiRequest {
  method: HttpMethod;
  /** The path without the query string. */
  path: string;
  /** Parsed JSON body; undefined when there is none. */
  body: unknown;
  /** The `:name` segments of the route's path, as sent: not decoded. Empty when none. */
  params?: Record<string, string>;
  /** The query string, parsed. Empty when none. */
  query?: URLSearchParams;
}

export interface Route {
  method: HttpMethod;
  /**
   * The exact path, or a pattern with `:name` segments, such as
   * `/api/setup/opencode/providers/:provider/signin`. A `:name` segment matches one
   * non-empty segment; the handler must check its value before it uses it.
   */
  path: string;
  /**
   * Returns the JSON body of a 200, a RawBody or an EventStream; throws HttpError for
   * anything else.
   */
  handler: (request: ApiRequest) => unknown;
}

/** A JSON answer with a status other than 200, such as the coordinator's 202 (MET-309). */
export class JsonResult {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown) {
    this.status = status;
    this.body = body;
  }
}

/** A 200 that is not JSON: a file of the built UI (D-024). */
export class RawBody {
  readonly contentType: string;
  readonly body: string | Uint8Array;
  readonly headers: Record<string, string>;

  constructor(
    contentType: string,
    body: string | Uint8Array,
    headers: Record<string, string> = {},
  ) {
    this.contentType = contentType;
    this.body = body;
    this.headers = headers;
  }
}

/**
 * Sends one server-sent event. `data` goes out as one line of JSON and `id` as the `id:`.
 * The result is false when the response is backed up (the frame is still queued in it).
 * `onDrain` arms a one-shot listener for the next drain; `close` destroys the response.
 */
export interface SendEvent {
  (event: string, data: unknown, id?: string): boolean;
  onDrain(listener: () => void): () => void;
  close(): void;
}

/** Starts a stream: `send` writes a frame, `lastEventId` is the client's Last-Event-ID. */
export type OpenEventStream = (send: SendEvent, lastEventId?: string) => () => void;

/**
 * A 200 that stays open as server-sent events (D-024). `open` starts sending and returns
 * the function that stops it, called when the client goes or the server closes.
 * `queueSize` is how many unsent frames a backed-up response may hold before it is dropped.
 */
export class EventStream {
  readonly open: OpenEventStream;
  readonly queueSize: number;

  constructor(open: OpenEventStream, queueSize: number = QUEUE_SIZE) {
    this.open = open;
    this.queueSize = queueSize;
  }
}

/** A comment line on every open stream at this interval keeps proxies and clients awake. */
export const STREAM_HEARTBEAT_MS = 15_000;

/**
 * An error the API reports as `{ error: code, message }` with this status. `fields` adds a
 * map of field errors, such as `{ "0.name": "Enter a name." }`, for a form to show inline.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: Record<string, string> | undefined;

  constructor(
    status: number,
    code: string,
    message: string = code,
    fields?: Record<string, string>,
  ) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/** Largest request body read, in bytes. */
export const MAX_BODY_BYTES = 64 * 1024;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The `:name` values when `pattern` matches `path`, else undefined. */
export function matchPath(pattern: string, path: string): Record<string, string> | undefined {
  if (pattern === path) return {};
  if (!pattern.includes("/:")) return undefined;
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i] ?? "";
    const g = got[i] ?? "";
    if (w.startsWith(":")) {
      if (g === "") return undefined;
      params[w.slice(1)] = g;
    } else if (w !== g) return undefined;
  }
  return params;
}

/**
 * The route for a method and path. A path with no route is 404; a known path with
 * another method is 405, with the allowed methods. An exact path wins over a pattern.
 */
export function matchRoute(
  routes: readonly Route[],
  method: string,
  path: string,
): Route | HttpError {
  const exact = routes.filter((r) => r.path === path);
  const onPath = exact.length > 0 ? exact : routes.filter((r) => matchPath(r.path, path));
  if (onPath.length === 0) return new HttpError(404, "not_found", `no route for ${path}`);
  const route = onPath.find((r) => r.method === method);
  if (route) return route;
  const allow = onPath.map((r) => r.method).join(", ");
  return new HttpError(405, "method_not_allowed", `${path} accepts ${allow}`);
}

/** True when a Host header names this machine, which blocks DNS rebinding. */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  return LOOPBACK_HOSTS.has((name ?? "").toLowerCase());
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Read to the end even past the limit, so the client gets the 413 rather than a reset.
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk as Buffer);
  }
  if (size > MAX_BODY_BYTES) throw new HttpError(413, "payload_too_large");
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json", "the body is not JSON");
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function openStream(
  req: IncomingMessage,
  res: ServerResponse,
  stream: EventStream,
  streams: Set<ServerResponse> | undefined,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.write(": open\n\n");
  // res.write returns false when the response is backed up; frames then wait for drain.
  // Once more than the queue bound wait there, the client is too far behind: destroy the
  // response, and its reconnect replays from Last-Event-ID or asks for a snapshot.
  let waiting = false;
  let unsent = 0;
  let stop: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const drained = (): void => {
    waiting = false;
    unsent = 0;
  };
  const end = (): void => {
    if (heartbeat !== undefined) clearInterval(heartbeat);
    heartbeat = undefined;
    res.off("drain", drained);
    streams?.delete(res);
    stop?.();
    stop = undefined;
  };
  // A client that never resumes reading must not keep the response and subscription alive.
  const disconnect = (): void => {
    end();
    res.destroy();
  };

  const send: SendEvent = Object.assign(
    (event: string, data: unknown, id?: string): boolean => {
      if (res.writableEnded || res.destroyed) return false;
      if (waiting) {
        unsent += 1;
        if (unsent > stream.queueSize) {
          disconnect();
          return false;
        }
      }
      const line = id === undefined ? "" : `id: ${id}\n`;
      const ok = res.write(`${line}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (ok) {
        waiting = false;
        unsent = 0;
      } else if (!waiting) {
        waiting = true;
        unsent = 1;
      }
      return ok;
    },
    {
      onDrain(listener: () => void): () => void {
        const once = (): void => {
          res.off("drain", once);
          listener();
        };
        res.on("drain", once);
        return () => res.off("drain", once);
      },
      close(): void {
        disconnect();
      },
    },
  );

  res.on("drain", drained);
  // A heartbeat while the response is backed up would add frames outside the bound.
  heartbeat = setInterval(() => {
    if (!waiting && !res.writableNeedDrain) res.write(": ping\n\n");
  }, STREAM_HEARTBEAT_MS);
  heartbeat.unref();
  streams?.add(res);
  req.on("close", end);
  res.on("close", end);
  const header = req.headers["last-event-id"];
  stop = stream.open(send, Array.isArray(header) ? header[0] : header);
}

export interface RouterOptions {
  /** Open event streams are added here, so a server close can end them. */
  streams?: Set<ServerResponse>;
}

/**
 * A request listener over `routes`. Responses are JSON unless a route returns a RawBody
 * or an EventStream. Requests must name a loopback Host, and POSTs must send
 * `content-type: application/json`, so a web page cannot trigger them cross-origin.
 */
export function createRouter(
  routes: readonly Route[],
  options: RouterOptions = {},
): RequestListener {
  return (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: "internal_error", message: "internal error" });
      else res.end();
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!isLoopbackHost(req.headers.host)) {
        throw new HttpError(403, "forbidden_host", "only loopback hosts are served");
      }
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      const route = matchRoute(routes, req.method ?? "GET", path);
      if (route instanceof HttpError) {
        if (route.status === 405) {
          const allow = routes.filter((r) => matchPath(r.path, path)).map((r) => r.method);
          res.setHeader("allow", allow.join(", "));
        }
        throw route;
      }
      let body: unknown;
      if (route.method === "POST") {
        const type = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
        if (type !== "application/json") {
          throw new HttpError(415, "unsupported_media_type", "send content-type: application/json");
        }
        body = await readBody(req);
      }
      const params = matchPath(route.path, path) ?? {};
      const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const result = await route.handler({ method: route.method, path, body, params, query });
      if (result instanceof EventStream) {
        openStream(req, res, result, options.streams);
      } else if (result instanceof JsonResult) {
        send(res, result.status, result.body);
      } else if (result instanceof RawBody) {
        res.writeHead(200, { "content-type": result.contentType, ...result.headers });
        res.end(result.body);
      } else {
        send(res, 200, result);
      }
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      send(res, error.status, {
        error: error.code,
        message: error.message,
        ...(error.fields ? { fields: error.fields } : {}),
      });
    }
  }
}
