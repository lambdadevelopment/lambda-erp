/**
 * Browser-local persistence for unsent chat drafts, keyed by session ID.
 *
 * Stored in a single localStorage entry with bounded size and LRU eviction so
 * navigating from chat to a document (e.g. a Sales Order) and back never drops
 * what the user was typing — without sending anything to the server.
 */

export const CHAT_DRAFTS_STORAGE_KEY = "lambda-erp:chat-drafts";
export const MAX_CHAT_DRAFT_CHARS = 50_000;
export const MAX_CHAT_DRAFT_SESSIONS = 50;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface DraftEntry {
  text: string;
  updatedAt: number;
}

type DraftMap = Record<string, DraftEntry>;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readMap(storage: StorageLike | null): DraftMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(CHAT_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: DraftMap = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof (entry as DraftEntry).text === "string" &&
        (entry as DraftEntry).text.length > 0
      ) {
        clean[id] = {
          text: (entry as DraftEntry).text,
          updatedAt: typeof (entry as DraftEntry).updatedAt === "number" ? (entry as DraftEntry).updatedAt : 0,
        };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeMap(storage: StorageLike | null, map: DraftMap): void {
  if (!storage) return;
  try {
    const entries = Object.entries(map);
    if (entries.length === 0) {
      storage.removeItem(CHAT_DRAFTS_STORAGE_KEY);
      return;
    }
    // Keep only the most recently edited sessions.
    if (entries.length > MAX_CHAT_DRAFT_SESSIONS) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      const trimmed: DraftMap = {};
      for (const [id, entry] of entries.slice(0, MAX_CHAT_DRAFT_SESSIONS)) {
        trimmed[id] = entry;
      }
      storage.setItem(CHAT_DRAFTS_STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    storage.setItem(CHAT_DRAFTS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota / private-browsing errors.
  }
}

export function loadChatDraft(
  sessionId: string | undefined,
  storage: StorageLike | null = defaultStorage(),
): string {
  if (!sessionId) return "";
  return readMap(storage)[sessionId]?.text ?? "";
}

export function saveChatDraft(
  sessionId: string | undefined,
  text: string,
  storage: StorageLike | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (!sessionId || !storage) return;
  const map = readMap(storage);
  if (!text) {
    if (sessionId in map) {
      delete map[sessionId];
      writeMap(storage, map);
    }
    return;
  }
  map[sessionId] = {
    text: text.length > MAX_CHAT_DRAFT_CHARS ? text.slice(0, MAX_CHAT_DRAFT_CHARS) : text,
    updatedAt: now,
  };
  writeMap(storage, map);
}

export function clearChatDraft(
  sessionId: string | undefined,
  storage: StorageLike | null = defaultStorage(),
): void {
  saveChatDraft(sessionId, "", storage);
}
