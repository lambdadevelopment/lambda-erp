import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const {
  CHAT_DRAFTS_STORAGE_KEY,
  MAX_CHAT_DRAFT_CHARS,
  MAX_CHAT_DRAFT_SESSIONS,
  clearChatDraft,
  loadChatDraft,
  saveChatDraft,
} = await import(
  pathToFileURL(path.join(frontendDir, "src/lib/chat-drafts.ts")).href
);

function makeMemoryStorage() {
  const store = new Map();
  return {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    },
    size() {
      return store.size;
    },
  };
}

test("saveChatDraft and loadChatDraft preserve drafts per session across navigation", () => {
  const storage = makeMemoryStorage();
  assert.equal(loadChatDraft("sess-1", storage), "");

  saveChatDraft("sess-1", "Please deliver 40 pcs of TS-CAT", storage, 100);
  saveChatDraft("sess-2", "Check consignment stock", storage, 200);

  assert.equal(loadChatDraft("sess-1", storage), "Please deliver 40 pcs of TS-CAT");
  assert.equal(loadChatDraft("sess-2", storage), "Check consignment stock");
  assert.equal(loadChatDraft("sess-3", storage), "");
  assert.equal(loadChatDraft(undefined, storage), "");
});

test("clearChatDraft and empty save remove the entry and clean up storage when empty", () => {
  const storage = makeMemoryStorage();
  saveChatDraft("sess-1", "Draft one", storage, 100);
  saveChatDraft("sess-2", "Draft two", storage, 200);

  clearChatDraft("sess-1", storage);
  assert.equal(loadChatDraft("sess-1", storage), "");
  assert.equal(loadChatDraft("sess-2", storage), "Draft two");
  assert.ok(storage.getItem(CHAT_DRAFTS_STORAGE_KEY) !== null);

  saveChatDraft("sess-2", "", storage, 300);
  assert.equal(loadChatDraft("sess-2", storage), "");
  assert.equal(storage.getItem(CHAT_DRAFTS_STORAGE_KEY), null);
});

test("saveChatDraft caps entry size and evicts oldest sessions past limit", () => {
  const storage = makeMemoryStorage();
  const huge = "x".repeat(MAX_CHAT_DRAFT_CHARS + 500);
  saveChatDraft("big", huge, storage, 1);
  assert.equal(loadChatDraft("big", storage).length, MAX_CHAT_DRAFT_CHARS);

  for (let i = 0; i < MAX_CHAT_DRAFT_SESSIONS + 5; i++) {
    saveChatDraft(`s-${i}`, `msg ${i}`, storage, 1000 + i);
  }
  const raw = JSON.parse(storage.getItem(CHAT_DRAFTS_STORAGE_KEY));
  assert.equal(Object.keys(raw).length, MAX_CHAT_DRAFT_SESSIONS);
  // Oldest ("big" and s-0..s-4) should be evicted; newest kept.
  assert.equal(loadChatDraft("big", storage), "");
  assert.equal(loadChatDraft("s-0", storage), "");
  assert.equal(loadChatDraft(`s-${MAX_CHAT_DRAFT_SESSIONS + 4}`, storage), `msg ${MAX_CHAT_DRAFT_SESSIONS + 4}`);
});

test("draft helpers tolerate corrupt JSON and throwing storage", () => {
  const corrupt = makeMemoryStorage();
  corrupt.setItem(CHAT_DRAFTS_STORAGE_KEY, "{not valid json");
  assert.equal(loadChatDraft("sess-1", corrupt), "");
  saveChatDraft("sess-1", "recovered", corrupt, 1);
  assert.equal(loadChatDraft("sess-1", corrupt), "recovered");

  const broken = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem() {
      throw new Error("SecurityError");
    },
  };
  assert.equal(loadChatDraft("sess-1", broken), "");
  assert.doesNotThrow(() => saveChatDraft("sess-1", "hi", broken, 1));
  assert.doesNotThrow(() => clearChatDraft("sess-1", broken));
});
