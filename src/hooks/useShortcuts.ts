import { useSyncExternalStore } from "react";
import {
  DEFAULT_SHORTCUTS,
  FORMAT_SHORTCUT_ACTIONS,
  SHORTCUT_ACTIONS,
  shortcutFromEvent,
  type ShortcutAction,
  type ShortcutBinding,
} from "../lib/shortcutsCore";

export {
  DEFAULT_SHORTCUTS,
  displayShortcut,
  findShortcutConflicts,
  SHORTCUT_ACTIONS,
  shortcutFromEvent,
  shortcutScope,
  type ShortcutAction,
  type ShortcutBinding,
  type ShortcutConflict,
} from "../lib/shortcutsCore";

const KEY = "qynote-shortcuts";
const VERSION_KEY = "qynote-shortcuts-version";
/** 2 = 行内格式快捷键（加粗/斜体/下划线/高亮/行内代码）并入统一配置。 */
const CONFIG_VERSION = "2";
const EVENT = "qynote-shortcuts-change";
const actions = new Set<string>(SHORTCUT_ACTIONS.map((action) => action.id));
const formatActions = new Set<string>(FORMAT_SHORTCUT_ACTIONS);

function parseStored(raw: string): ShortcutBinding[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return DEFAULT_SHORTCUTS;
  return parsed.filter((item): item is ShortcutBinding => item && typeof item.id === "string" && actions.has(item.action) && typeof item.combo === "string");
}

function read(): ShortcutBinding[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return DEFAULT_SHORTCUTS;
    let stored = parseStored(raw);
    // 旧版本配置（无版本标记）缺少新增的行内格式默认项：一次性并入并打版本，
    // 之后用户删除这些项不会被再次补回。
    if (localStorage.getItem(VERSION_KEY) !== CONFIG_VERSION) {
      const known = new Set(stored.map((binding) => binding.action));
      const additions = DEFAULT_SHORTCUTS.filter(
        (binding) => formatActions.has(binding.action) && !known.has(binding.action),
      );
      if (additions.length > 0) stored = [...stored, ...additions];
      try {
        localStorage.setItem(KEY, JSON.stringify(stored));
        localStorage.setItem(VERSION_KEY, CONFIG_VERSION);
      } catch {
        /* 存储不可用：本次会话仍按合并结果使用 */
      }
    }
    return stored;
  } catch {
    return DEFAULT_SHORTCUTS;
  }
}

let bindings = read();

function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => { if (event.key === KEY || event.key === null) { bindings = read(); window.dispatchEvent(new Event(EVENT)); } };
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => { window.removeEventListener(EVENT, listener); window.removeEventListener("storage", onStorage); };
}

export function useShortcuts(): ShortcutBinding[] { return useSyncExternalStore(subscribe, () => bindings, () => DEFAULT_SHORTCUTS); }

export function setShortcuts(value: ShortcutBinding[]): void {
  bindings = value;
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
    localStorage.setItem(VERSION_KEY, CONFIG_VERSION);
  } catch { /* 当前会话仍可使用 */ }
  window.dispatchEvent(new Event(EVENT));
}

export function resetShortcuts(): void { setShortcuts(DEFAULT_SHORTCUTS); }

export function matchesShortcut(event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing">, action: ShortcutAction): boolean {
  const combo = shortcutFromEvent(event);
  return combo !== null && bindings.some((binding) => binding.action === action && binding.combo === combo);
}
