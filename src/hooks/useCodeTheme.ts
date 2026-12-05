import { useSyncExternalStore } from "react";

export type CodeTheme = "auto" | "light" | "dark" | "none";
const STORAGE_KEY = "qynote-code-theme";
const CHANGE_EVENT = "qynote-code-theme-change";
const LINE_NUMBERS_KEY = "qynote-code-line-numbers";

function readTheme(): CodeTheme {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    if (value === "light" || value === "dark" || value === "none") return value;
  } catch { /* 存储不可用时使用默认值 */ }
  return "auto";
}

let currentTheme = readTheme();
function readLineNumbers(): boolean {
  try { return localStorage.getItem(LINE_NUMBERS_KEY) === "true"; } catch { return false; }
}
let lineNumbers = readLineNumbers();
if (typeof document !== "undefined") document.documentElement.dataset.codeTheme = currentTheme;
if (typeof document !== "undefined") document.documentElement.dataset.codeLineNumbers = String(lineNumbers);
const subscribe = (listener: () => void) => {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === LINE_NUMBERS_KEY || event.key === null) {
      currentTheme = readTheme();
      lineNumbers = readLineNumbers();
      document.documentElement.dataset.codeTheme = currentTheme;
      document.documentElement.dataset.codeLineNumbers = String(lineNumbers);
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(CHANGE_EVENT, listener);
  return () => { window.removeEventListener("storage", onStorage); window.removeEventListener(CHANGE_EVENT, listener); };
};

export function setCodeTheme(theme: CodeTheme): void {
  currentTheme = theme;
  document.documentElement.dataset.codeTheme = theme;
  try { localStorage.setItem(STORAGE_KEY, theme); } catch { /* 当前会话内仍可切换 */ }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useCodeTheme(): CodeTheme {
  return useSyncExternalStore(subscribe, () => currentTheme, () => "auto");
}

export function setCodeLineNumbers(enabled: boolean): void {
  lineNumbers = enabled;
  document.documentElement.dataset.codeLineNumbers = String(enabled);
  try { localStorage.setItem(LINE_NUMBERS_KEY, String(enabled)); } catch { /* 当前会话内仍可切换 */ }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useCodeLineNumbers(): boolean {
  return useSyncExternalStore(subscribe, () => lineNumbers, () => false);
}
