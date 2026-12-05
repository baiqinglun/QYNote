import { useSyncExternalStore } from "react";

export const MIN_EDITOR_WIDTH = 640;
export const MAX_EDITOR_WIDTH = 1920;
export const DEFAULT_EDITOR_WIDTH = 960;
const storageKey = "qynote-editor-content-width";
const eventName = "qynote-editor-content-width-change";
let fallback = DEFAULT_EDITOR_WIDTH;

export function normalizeEditorWidth(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_EDITOR_WIDTH;
  return value === 0 ? 0 : Math.max(MIN_EDITOR_WIDTH, Math.min(MAX_EDITOR_WIDTH, Math.round(value)));
}
function read(): number {
  try {
    const value = localStorage.getItem(storageKey);
    return value === null ? fallback : normalizeEditorWidth(Number(value));
  } catch { return fallback; }
}
function subscribe(callback: () => void): () => void {
  window.addEventListener("storage", callback);
  window.addEventListener(eventName, callback);
  return () => { window.removeEventListener("storage", callback); window.removeEventListener(eventName, callback); };
}
export function useEditorWidth(): number { return useSyncExternalStore(subscribe, read); }
export function setEditorWidth(value: number): void {
  fallback = normalizeEditorWidth(value);
  try { localStorage.setItem(storageKey, String(fallback)); } catch { /* Keep the setting for this session. */ }
  window.dispatchEvent(new Event(eventName));
}
