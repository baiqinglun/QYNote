import { useSyncExternalStore } from "react";

const key = "qynote-outline-numbering";
const eventName = "qynote-outline-numbering-change";
const matchKey = "qynote-outline-match-heading-level";

function subscribe(callback: () => void): () => void {
  window.addEventListener("storage", callback);
  window.addEventListener(eventName, callback);
  return () => {
    window.removeEventListener("storage", callback);
    window.removeEventListener(eventName, callback);
  };
}

function read(): boolean {
  try { return localStorage.getItem(key) !== "false"; } catch { return true; }
}

export function useOutlineNumbering(): boolean {
  return useSyncExternalStore(subscribe, read);
}

export function setOutlineNumbering(enabled: boolean): void {
  try {
    localStorage.setItem(key, String(enabled));
    window.dispatchEvent(new Event(eventName));
  } catch {
    // Storage may be unavailable.
  }
}

function readMatchLevel(): boolean {
  try { return localStorage.getItem(matchKey) === "true"; } catch { return false; }
}

export function useOutlineMatchLevel(): boolean {
  return useSyncExternalStore(subscribe, readMatchLevel);
}

export function setOutlineMatchLevel(enabled: boolean): void {
  try {
    localStorage.setItem(matchKey, String(enabled));
    window.dispatchEvent(new Event(eventName));
  } catch {
    // Storage may be unavailable.
  }
}
