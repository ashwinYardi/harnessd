// The board's writes (MET-311, D-073): create, move and comment through the daemon's issue
// routes, and one read for the detail pane. Every user action carries one idempotency key;
// a retry of the same action reuses it, a new action makes a new one.
import type { BoardIssue, IssueDetail } from "@harnessd/shared";
import { ApiError, post, request } from "../api.ts";
import { projectPath } from "./projects.ts";

/** A fresh idempotency key, as the routes require (8 to 128 characters). */
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

/**
 * One idempotency key per user action: `take(fingerprint)` returns the same key while the
 * action repeats — the owner re-posts the same text or redoes the same move — and a new
 * key when the action changes. `done` clears it after the write lands, so the next, equal
 * action is a new action again.
 */
export class IdempotencyKeys {
  readonly #keys = new Map<string, string>();

  take(fingerprint: string): string {
    let key = this.#keys.get(fingerprint);
    if (key === undefined) {
      key = newIdempotencyKey();
      this.#keys.set(fingerprint, key);
    }
    return key;
  }

  done(fingerprint: string): void {
    this.#keys.delete(fingerprint);
  }
}

/** What a write or a read failed with, in the words the toasts and forms show. */
export interface WriteFailure {
  /** The route's error code, or "network" when the daemon was not reachable. */
  code: string;
  message: string;
  /** The per-field errors a 400 invalid_body carries. */
  fields?: Record<string, string>;
}

/** Maps a thrown error to the failure the UI shows. Never carries a secret. */
export function writeFailure(error: unknown): WriteFailure {
  if (error instanceof ApiError) {
    return {
      code: error.code ?? `http-${error.status}`,
      message: error.message,
      ...(Object.keys(error.fields).length > 0 ? { fields: error.fields } : {}),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: "network", message };
}

export interface MoveInput {
  state: string;
  /** null puts the issue at the top of the column; a key places it right after it. */
  after?: string | null;
}

const moveFingerprint = (key: string, input: MoveInput): string =>
  `move:${key}:${input.state}:${input.after ?? "-"}`;

/**
 * Moves one issue through `POST /api/issues/<key>/move`. A repeat of the same move reuses
 * the idempotency key; a different move makes a new one.
 */
export async function moveIssue(
  key: string,
  input: MoveInput,
  keys: IdempotencyKeys,
): Promise<BoardIssue> {
  const fingerprint = moveFingerprint(key, input);
  const issue = await post<BoardIssue>(projectPath(`/api/issues/${encodeURIComponent(key)}/move`), {
    state: input.state,
    ...(input.after === undefined ? {} : { after: input.after }),
    idempotencyKey: keys.take(fingerprint),
  });
  keys.done(fingerprint);
  return issue;
}

export interface CreateInput {
  title: string;
  description?: string;
  milestone?: string;
  priority?: number;
}

const createFingerprint = (input: CreateInput): string =>
  `create:${input.title}|${input.description ?? ""}|${input.milestone ?? ""}|${input.priority ?? ""}`;

/** Creates an issue through `POST /api/issues`; no state, so it starts in Backlog. */
export async function createIssue(input: CreateInput, keys: IdempotencyKeys): Promise<BoardIssue> {
  const fingerprint = createFingerprint(input);
  const issue = await post<BoardIssue>(projectPath("/api/issues"), {
    title: input.title,
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.milestone === undefined ? {} : { milestone: input.milestone }),
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    idempotencyKey: keys.take(fingerprint),
  });
  keys.done(fingerprint);
  return issue;
}

export interface EditInput {
  title?: string;
  description?: string;
}

const editFingerprint = (key: string, input: EditInput): string =>
  `edit:${key}:${input.title ?? ""}|${input.description ?? ""}`;

/** Edits an issue's title and description through `POST /api/issues/<key>/edit`. */
export async function editIssue(
  key: string,
  input: EditInput,
  keys: IdempotencyKeys,
): Promise<BoardIssue> {
  const fingerprint = editFingerprint(key, input);
  const issue = await post<BoardIssue>(projectPath(`/api/issues/${encodeURIComponent(key)}/edit`), {
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.description === undefined ? {} : { description: input.description }),
    idempotencyKey: keys.take(fingerprint),
  });
  keys.done(fingerprint);
  return issue;
}

const commentFingerprint = (key: string, body: string): string => `comment:${key}:${body}`;

/** Posts a markdown comment through `POST /api/issues/<key>/comment`. */
export async function commentIssue(
  key: string,
  body: string,
  keys: IdempotencyKeys,
): Promise<void> {
  const fingerprint = commentFingerprint(key, body);
  await post(projectPath(`/api/issues/${encodeURIComponent(key)}/comment`), {
    body,
    idempotencyKey: keys.take(fingerprint),
  });
  keys.done(fingerprint);
}

/** Reads one issue through `GET /api/issues/<key>` for the detail pane. */
export function readIssueDetail(key: string): Promise<IssueDetail> {
  return request<IssueDetail>(projectPath(`/api/issues/${encodeURIComponent(key)}`));
}
