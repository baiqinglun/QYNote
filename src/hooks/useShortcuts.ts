import { useSyncExternalStore } from "react";

export const SHORTCUT_ACTIONS = [
  { id: "create-card", label: "新建卡片", scope: "全局" },
  { id: "create-note", label: "新建长笔记", scope: "全局" },
  { id: "create-table", label: "新建表格", scope: "全局" },
  { id: "create-canvas", label: "新建画布", scope: "全局" },
  { id: "create-flowchart", label: "新建流程图", scope: "全局" },
  { id: "create-sketch", label: "新建手绘", scope: "全局" },
  { id: "search", label: "搜索笔记标题", scope: "全局" },
  { id: "navigation", label: "展开或收起侧栏", scope: "全局" },
  { id: "ai", label: "打开或关闭 AI 助手", scope: "全局" },
  { id: "save", label: "保存当前笔记", scope: "编辑器" },
  { id: "save-version", label: "保存并更新版本", scope: "编辑器" },
  { id: "insert-link", label: "插入笔记链接", scope: "编辑器" },
  { id: "canvas-undo", label: "画布白板撤销", scope: "画布" },
  { id: "canvas-redo", label: "画布白板重做", scope: "画布" },
] as const;
export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number]["id"];
export interface ShortcutBinding { id: string; action: ShortcutAction; combo: string }
const DEFAULTS: ShortcutBinding[] = [
  { id: "card", action: "create-card", combo: "Mod+N" },
  { id: "note", action: "create-note", combo: "Mod+Shift+N" },
  { id: "search", action: "search", combo: "Mod+K" },
  { id: "navigation", action: "navigation", combo: "Mod+\\" },
  { id: "ai", action: "ai", combo: "Mod+I" },
  { id: "save", action: "save", combo: "Mod+S" },
  { id: "version", action: "save-version", combo: "Mod+Shift+S" },
  { id: "link", action: "insert-link", combo: "Mod+L" },
  { id: "undo", action: "canvas-undo", combo: "Mod+Z" },
  { id: "redo", action: "canvas-redo", combo: "Mod+Y" },
  { id: "redo-alt", action: "canvas-redo", combo: "Mod+Shift+Z" },
];
const KEY = "qynote-shortcuts";
const EVENT = "qynote-shortcuts-change";
const actions = new Set<string>(SHORTCUT_ACTIONS.map((action) => action.id));

function read(): ShortcutBinding[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return DEFAULTS;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULTS;
    return parsed.filter((item): item is ShortcutBinding => item && typeof item.id === "string" && actions.has(item.action) && typeof item.combo === "string");
  } catch { return DEFAULTS; }
}
let bindings = read();
function subscribe(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => { if (event.key === KEY || event.key === null) { bindings = read(); window.dispatchEvent(new Event(EVENT)); } };
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => { window.removeEventListener(EVENT, listener); window.removeEventListener("storage", onStorage); };
}
export function useShortcuts(): ShortcutBinding[] { return useSyncExternalStore(subscribe, () => bindings, () => DEFAULTS); }
export function setShortcuts(value: ShortcutBinding[]): void {
  bindings = value;
  try { localStorage.setItem(KEY, JSON.stringify(value)); } catch { /* 当前会话仍可使用 */ }
  window.dispatchEvent(new Event(EVENT));
}
export function resetShortcuts(): void { setShortcuts(DEFAULTS); }

export function shortcutFromEvent(event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing">): string | null {
  if (event.isComposing || !(event.ctrlKey || event.metaKey || event.altKey)) return null;
  let key = event.code.startsWith("Key") ? event.code.slice(3) : event.code.startsWith("Digit") ? event.code.slice(5) : event.code === "Backslash" ? "\\" : event.key;
  if (["Control", "Meta", "Shift", "Alt", "AltGraph"].includes(key)) return null;
  if (key.length === 1) key = key.toUpperCase();
  return [event.ctrlKey || event.metaKey ? "Mod" : "", event.altKey ? "Alt" : "", event.shiftKey ? "Shift" : "", key].filter(Boolean).join("+");
}
export function matchesShortcut(event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing">, action: ShortcutAction): boolean {
  const combo = shortcutFromEvent(event);
  return combo !== null && bindings.some((binding) => binding.action === action && binding.combo === combo);
}
export function displayShortcut(combo: string): string { return combo.replace(/^Mod(?=\+)/, "Ctrl"); }
