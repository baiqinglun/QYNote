import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import type { LocalDraft, NoteDetail, SaveStatus } from "../lib/types";
import { IDLE_SAVE_MS, MAX_SAVE_MS, registerExitFlush } from "../lib/autoSave";

const KEY = "qynote-auto-save";
const EVENT = "qynote-auto-save-change";
let enabled = (() => { try { return localStorage.getItem(KEY) !== "false"; } catch { return true; } })();

function subscribe(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) {
      try { enabled = localStorage.getItem(KEY) !== "false"; } catch { enabled = true; }
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EVENT, listener);
  return () => { window.removeEventListener("storage", onStorage); window.removeEventListener(EVENT, listener); };
}

export function useAutoSaveEnabled(): boolean {
  return useSyncExternalStore(subscribe, () => enabled, () => true);
}

export function setAutoSaveEnabled(value: boolean): void {
  enabled = value;
  try { localStorage.setItem(KEY, String(value)); } catch { /* 当前会话仍可切换 */ }
  window.dispatchEvent(new Event(EVENT));
}

// Only one note/table editor is mounted. A recovery copy uses a fresh key per
// mount, so opening the same note after a crash cannot erase the older draft.
let preserve: (() => Promise<void>) | undefined;
export async function preserveDraft() {
  if (!preserve) throw new Error("未找到草稿");
  await preserve();
}
let currentDraft: (() => LocalDraft | null) | undefined;
export function editingDraft(): LocalDraft | null { return currentDraft?.() ?? null; }

// Drafts written by a live editor must not be offered as crash recovery.
const activeSessions = new Set<string>();
export function activeDraftKeys(): Set<string> { return new Set(activeSessions); }

// A recovery copy requested from the draft banner is applied once on mount.
let pendingRestore: LocalDraft | null = null;
export function setPendingRestore(draft: LocalDraft): void { pendingRestore = draft; }
export function getPendingRestore(noteId: string): LocalDraft | null {
  return pendingRestore !== null && pendingRestore.noteId === noteId ? pendingRestore : null;
}

type DraftFields = Pick<LocalDraft, "title" | "content" | "status" | "tags" | "properties">;

export function useAutoSave(
  note: NoteDetail,
  dirty: boolean,
  fields: DraftFields,
  save: (bump: boolean, automatic: boolean) => Promise<boolean>,
  report: (value: SaveStatus) => void,
) {
  const active = useAutoSaveEnabled();
  const [restored] = useState<LocalDraft | null>(() => getPendingRestore(note.id));
  const session = useRef<string>();
  session.current ??= restored?.key ?? crypto.randomUUID();
  const key = session.current;
  const signature = JSON.stringify(fields);
  const state = useRef({ dirty, active, fields, signature, save, report });
  state.current = { dirty, active, fields, signature, save, report };
  const inFlight = useRef<Promise<boolean> | null>(null);
  const writes = useRef(Promise.resolve());
  const hasCopy = useRef(restored !== null);
  const libraryId = note.libraryId;
  const noteId = note.id;
  const kind = note.kind;

  const draft = useCallback((): LocalDraft | null => state.current.dirty ? {
    ...state.current.fields, key, noteId, kind, savedAt: new Date().toISOString(),
  } : null, [key, noteId, kind]);

  // Serialize writes and cleanup so a delayed write cannot resurrect a saved copy.
  const checkpoint = useCallback((value: LocalDraft | null) => {
    if (!value && !hasCopy.current) return writes.current;
    hasCopy.current = value !== null;
    writes.current = writes.current.then(() => api.storeDraft(libraryId, key, value)).catch(() => {
      state.current.report({ level: "error", text: "本地草稿写入或清理失败，请检查磁盘空间并手动保存。" });
    });
    return writes.current;
  }, [key, libraryId]);

  const commit = useCallback(async (bump: boolean, automatic = false) => {
    while (inFlight.current) {
      if (!(await inFlight.current)) return false;
      if (!state.current.dirty && !bump) return true;
    }
    const before = state.current;
    const task = before.save(bump, automatic).catch(() => false);
    inFlight.current = task;
    try {
      const success = await task;
      if (!success) await checkpoint(draft());
      else if (state.current.signature === before.signature) await checkpoint(null);
      return success;
    } finally {
      inFlight.current = null;
    }
  }, [checkpoint, draft]);

  const flush = useCallback(async (explicit = false) => {
    if (inFlight.current && !(await inFlight.current)) throw new Error("保存失败");
    if (state.current.dirty) {
      await checkpoint(draft());
      if (!explicit && !state.current.active) throw new Error("自动保存已关闭");
      const before = state.current.signature;
      if (!(await commit(false, true))) throw new Error("保存失败");
      if (before !== state.current.signature && state.current.dirty) {
        await checkpoint(draft());
        throw new Error("保存期间内容发生了变化");
      }
    }
    await writes.current;
  }, [checkpoint, commit, draft]);

  useEffect(() => {
    currentDraft = draft;
    preserve = async () => {
      await writes.current;
      const value = draft();
      if (!value) return;
      await api.storeDraft(libraryId, key, value);
      window.dispatchEvent(new Event("qynote-drafts"));
    };
    const unregister = registerExitFlush(flush);
    activeSessions.add(key);
    if (pendingRestore?.key === key) pendingRestore = null;
    const timer = window.setInterval(() => {
      if (state.current.dirty) void checkpoint(draft());
    }, MAX_SAVE_MS);
    return () => {
      unregister();
      activeSessions.delete(key);
      if (currentDraft === draft) { currentDraft = undefined; preserve = undefined; }
      window.clearInterval(timer);
      if (state.current.dirty && !inFlight.current) void checkpoint(draft());
    };
  }, [key, checkpoint, draft, flush]);

  useEffect(() => {
    if (!dirty) { void checkpoint(null); return; }
    const copy = window.setTimeout(() => void checkpoint(draft()), 400);
    const timer = active ? window.setTimeout(() => void commit(false, true), IDLE_SAVE_MS) : undefined;
    return () => { window.clearTimeout(copy); window.clearTimeout(timer); };
  }, [signature, dirty, active, commit, checkpoint, draft]);

  return commit;
}
