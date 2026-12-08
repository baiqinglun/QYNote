import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { registerExitFlush } from "../lib/autoSave";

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

/**
 * 笔记/表格编辑器的自动保存：不按定时落盘，只在「退出时机」保存挂起改动——
 * 1. 全局注册表：窗口关闭请求 / pagehide 时执行（registerExitFlush）；
 * 2. 组件卸载（切换笔记 / 关闭编辑器）时立即执行。
 */
export function useAutoSave(dirty: boolean, pending: boolean, snapshot: string, save: () => Promise<boolean>): void {
  const active = useAutoSaveEnabled();
  const saveRef = useRef(save);
  const snapshotRef = useRef(snapshot);
  const dirtyRef = useRef(dirty);
  const pendingRef = useRef(pending);
  const failedSnapshot = useRef<string | null>(null);
  saveRef.current = save;
  snapshotRef.current = snapshot;
  dirtyRef.current = dirty;
  pendingRef.current = pending;

  const flush = useCallback(async () => {
    // 与旧定时保存同一准入条件：开关开启 + 有效改动 + 无在途保存 + 上次失败后内容未变（避免无意义重试）
    if (!active || !dirtyRef.current || pendingRef.current || snapshotRef.current === failedSnapshot.current) {
      return;
    }
    const savingSnapshot = snapshotRef.current;
    const success = await saveRef.current().catch(() => false);
    failedSnapshot.current = success ? null : savingSnapshot;
  }, [active]);
  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  // 退出保存：窗口关闭 / pagehide 时统一执行
  useEffect(() => registerExitFlush(() => flushRef.current()), []);

  // 卸载（切换笔记 / 关闭编辑器）时保存挂起改动
  useEffect(() => () => {
    void flushRef.current();
  }, []);
}
