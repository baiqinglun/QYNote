import { useSyncExternalStore } from "react";

export interface BodyTypography { family: string; size: number; weight: number }
const KEY = "qynote-body-typography";
const EVENT = "qynote-body-typography-change";
export const DEFAULT_BODY_TYPOGRAPHY: BodyTypography = { family: "", size: 15.5, weight: 400 };

function read(): BodyTypography {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (value && typeof value === "object") {
      const saved = value as Partial<BodyTypography>;
      return {
        family: typeof saved.family === "string" ? saved.family : "",
        size: typeof saved.size === "number" && Number.isFinite(saved.size) ? Math.min(32, Math.max(12, saved.size)) : 15.5,
        weight: typeof saved.weight === "number" && Number.isFinite(saved.weight) ? Math.min(900, Math.max(100, Math.round(saved.weight / 100) * 100)) : 400,
      };
    }
  } catch { /* 使用默认值 */ }
  return DEFAULT_BODY_TYPOGRAPHY;
}

let current = read();

function apply(): void {
  const style = document.documentElement.style;
  style.setProperty("--markdown-font-family", current.family ? `${JSON.stringify(current.family)}, var(--font-sans)` : "var(--font-sans)");
  style.setProperty("--markdown-font-size", `${current.size}px`);
  style.setProperty("--markdown-font-weight", String(current.weight));
}

if (typeof document !== "undefined") apply();

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) {
      current = read();
      apply();
      listener();
      window.dispatchEvent(new Event(EVENT));
    }
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EVENT, listener);
  return () => { window.removeEventListener("storage", onStorage); window.removeEventListener(EVENT, listener); };
}

export function useBodyTypography(): BodyTypography {
  return useSyncExternalStore(subscribe, () => current, () => DEFAULT_BODY_TYPOGRAPHY);
}

export function setBodyTypography(value: BodyTypography): void {
  current = value;
  try { localStorage.setItem(KEY, JSON.stringify(value)); } catch { /* 当前会话内仍可使用 */ }
  apply();
  window.dispatchEvent(new Event(EVENT));
}
