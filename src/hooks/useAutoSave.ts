import { useEffect, useRef, useSyncExternalStore } from "react";
import { scheduleAutoSave } from "../lib/autoSave";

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

export function useAutoSave(dirty: boolean, pending: boolean, snapshot: string, save: () => Promise<boolean>): void {
  const active = useAutoSaveEnabled();
  const saveRef = useRef(save);
  const snapshotRef = useRef(snapshot);
  const timerRef = useRef<number | null>(null);
  const failedSnapshot = useRef<string | null>(null);
  saveRef.current = save;
  snapshotRef.current = snapshot;
  useEffect(() => {
    if (!active || !dirty || pending || snapshot === failedSnapshot.current) {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
      return;
    }
    scheduleAutoSave(timerRef, () => {
      const savingSnapshot = snapshotRef.current;
      void saveRef.current().then((success) => { failedSnapshot.current = success ? null : savingSnapshot; });
    });
  }, [active, dirty, pending, snapshot]);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);
}
