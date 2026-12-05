import { useSyncExternalStore } from "react";

export interface InterfaceTypography { family: string; scale: number }
export const DEFAULT_INTERFACE_TYPOGRAPHY: InterfaceTypography = { family: "", scale: 100 };
const KEY = "qynote-interface-typography";
const EVENT = "qynote-interface-typography-change";

function read(): InterfaceTypography {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (value && typeof value === "object") {
      const saved = value as Partial<InterfaceTypography>;
      return {
        family: typeof saved.family === "string" ? saved.family : "",
        scale: typeof saved.scale === "number" && Number.isFinite(saved.scale)
          ? Math.max(90, Math.min(120, Math.round(saved.scale / 10) * 10)) : 100,
      };
    }
  } catch { /* 使用默认设置 */ }
  return DEFAULT_INTERFACE_TYPOGRAPHY;
}

let current = read();

function apply(): void {
  const style = document.documentElement.style;
  style.setProperty("--interface-font-family", current.family ? `${JSON.stringify(current.family)}, var(--font-sans)` : "var(--font-sans)");
  style.setProperty("--interface-font-scale", String(current.scale / 100));
}

if (typeof document !== "undefined") apply();

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) {
      current = read();
      apply();
      window.dispatchEvent(new Event(EVENT));
    }
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(EVENT, listener);
  return () => { window.removeEventListener("storage", onStorage); window.removeEventListener(EVENT, listener); };
}

export function useInterfaceTypography(): InterfaceTypography {
  return useSyncExternalStore(subscribe, () => current, () => DEFAULT_INTERFACE_TYPOGRAPHY);
}

export function setInterfaceTypography(value: InterfaceTypography): void {
  current = value;
  try { localStorage.setItem(KEY, JSON.stringify(value)); } catch { /* 当前会话内仍可使用 */ }
  apply();
  window.dispatchEvent(new Event(EVENT));
}
