// Each coordinator thread's unsent text, kept in the browser's localStorage (MET-1055), so a
// draft survives a thread switch, a view or tab switch and a reload. The key is the Project
// name plus the thread id; Main, which the chat addresses with no id (D-099), keeps its own
// fixed id. No daemon route or file stores drafts. A browser with storage off, or a full
// storage, reads as no draft and drops the write: typing never fails on it.

/** The part of the browser's Storage the store uses, so a test can pass its own. */
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const PREFIX = "harnessd.coordinator.draft";
/** Main's segment of the key: the chat names Main with no thread id. */
const MAIN = "main";

/** The browser's localStorage, or null where reading it throws or it is missing. */
function browserStorage(): DraftStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The key of one thread's draft. Each part is encoded, so two pairs never collide. */
export function draftKey(project: string, threadId: string | undefined): string {
  return `${PREFIX}:${encodeURIComponent(project)}:${encodeURIComponent(threadId ?? MAIN)}`;
}

/** The thread's stored draft, or "" when it has none or storage is off. */
export function readDraft(
  project: string,
  threadId: string | undefined,
  storage: DraftStorage | null = browserStorage(),
): string {
  try {
    return storage?.getItem(draftKey(project, threadId)) ?? "";
  } catch {
    return "";
  }
}

/** Stores one edit. An empty draft removes the key. A full or blocked storage drops it. */
export function writeDraft(
  project: string,
  threadId: string | undefined,
  text: string,
  storage: DraftStorage | null = browserStorage(),
): void {
  if (text === "") {
    clearDraft(project, threadId, storage);
    return;
  }
  try {
    storage?.setItem(draftKey(project, threadId), text);
  } catch {
    // QuotaExceededError or a blocked storage: the draft lives on in the field only.
  }
}

/**
 * Removes the draft. With `sent`, only a draft that is still that text (outer spaces aside)
 * goes: a newer draft the owner typed while the send was on the wire stays.
 */
export function clearDraft(
  project: string,
  threadId: string | undefined,
  storage: DraftStorage | null = browserStorage(),
  sent?: string,
): void {
  try {
    if (storage == null) return;
    const key = draftKey(project, threadId);
    if (sent !== undefined && (storage.getItem(key) ?? "").trim() !== sent.trim()) return;
    storage.removeItem(key);
  } catch {
    // A blocked storage holds nothing this store can clear.
  }
}
