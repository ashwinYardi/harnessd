import assert from "node:assert/strict";
import { test } from "node:test";
import { clearDraft, type DraftStorage, draftKey, readDraft, writeDraft } from "./chat-drafts.ts";

/** An in-memory Storage, the part of the browser's API the store uses. */
function memory(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

test("the key names the Project and the thread; Main has its own id", () => {
  assert.equal(draftKey("harnessd", "t-1"), "harnessd.coordinator.draft:harnessd:t-1");
  assert.equal(draftKey("harnessd", undefined), "harnessd.coordinator.draft:harnessd:main");
  assert.notEqual(draftKey("a", "t-1"), draftKey("b", "t-1"));
  // A Project name with the separator never collides with another pair.
  assert.notEqual(draftKey("a:b", "c"), draftKey("a", "b:c"));
});

test("a draft is written, read back and cleared per thread", () => {
  const store = memory();
  writeDraft("p", "t-1", "half a thought", store);
  writeDraft("p", undefined, "for Main", store);
  assert.equal(readDraft("p", "t-1", store), "half a thought");
  assert.equal(readDraft("p", undefined, store), "for Main");
  assert.equal(readDraft("p", "t-2", store), "");
  clearDraft("p", "t-1", store);
  assert.equal(readDraft("p", "t-1", store), "");
  assert.equal(readDraft("p", undefined, store), "for Main");
});

test("an empty edit removes the key instead of storing an empty string", () => {
  const store = memory();
  writeDraft("p", "t-1", "x", store);
  writeDraft("p", "t-1", "", store);
  assert.equal(store.map.size, 0);
});

test("clear with a text clears only when the stored draft is still that text", () => {
  const store = memory();
  writeDraft("p", "t-1", "  sent words \n", store);
  // The composer sends the trimmed text: a match ignores the outer spaces.
  clearDraft("p", "t-1", store, "sent words");
  assert.equal(readDraft("p", "t-1", store), "");
  // The owner typed a new draft while the send was on the wire: it stays.
  writeDraft("p", "t-1", "the next one", store);
  clearDraft("p", "t-1", store, "sent words");
  assert.equal(readDraft("p", "t-1", store), "the next one");
});

test("a missing or full localStorage never throws", () => {
  const broken: DraftStorage = {
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {
      throw new Error("SecurityError");
    },
  };
  assert.doesNotThrow(() => writeDraft("p", "t-1", "text", broken));
  assert.equal(readDraft("p", "t-1", broken), "");
  assert.doesNotThrow(() => clearDraft("p", "t-1", broken));
  // No storage at all (a node run, or a browser with storage off) reads as no draft.
  assert.equal(readDraft("p", "t-1", null), "");
  assert.doesNotThrow(() => writeDraft("p", "t-1", "text", null));
});
