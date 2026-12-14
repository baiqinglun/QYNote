/** 快捷键纯数据与纯函数：不依赖 React / localStorage，供 hook、设置页与测试共用。 */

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
  { id: "format-bold", label: "加粗", scope: "编辑器" },
  { id: "format-italic", label: "斜体", scope: "编辑器" },
  { id: "format-underline", label: "下划线", scope: "编辑器" },
  { id: "format-highlight", label: "高亮", scope: "编辑器" },
  { id: "format-code", label: "行内代码", scope: "编辑器" },
  { id: "canvas-undo", label: "画布白板撤销", scope: "画布" },
  { id: "canvas-redo", label: "画布白板重做", scope: "画布" },
] as const;
export type ShortcutAction = (typeof SHORTCUT_ACTIONS)[number]["id"];
export interface ShortcutBinding {
  id: string;
  action: ShortcutAction;
  combo: string;
}

/** 行内格式类动作：用于存储迁移时把新默认项合并进已有配置。 */
export const FORMAT_SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  "format-bold",
  "format-italic",
  "format-underline",
  "format-highlight",
  "format-code",
];

export const DEFAULT_SHORTCUTS: ShortcutBinding[] = [
  { id: "card", action: "create-card", combo: "Mod+N" },
  { id: "note", action: "create-note", combo: "Mod+Shift+N" },
  { id: "search", action: "search", combo: "Mod+K" },
  { id: "navigation", action: "navigation", combo: "Mod+\\" },
  { id: "ai", action: "ai", combo: "Mod+I" },
  { id: "save", action: "save", combo: "Mod+S" },
  { id: "version", action: "save-version", combo: "Mod+Shift+S" },
  { id: "link", action: "insert-link", combo: "Mod+L" },
  { id: "bold", action: "format-bold", combo: "Mod+B" },
  { id: "italic", action: "format-italic", combo: "Mod+I" },
  { id: "underline", action: "format-underline", combo: "Mod+U" },
  { id: "highlight", action: "format-highlight", combo: "Mod+Shift+H" },
  { id: "code", action: "format-code", combo: "Mod+E" },
  { id: "undo", action: "canvas-undo", combo: "Mod+Z" },
  { id: "redo", action: "canvas-redo", combo: "Mod+Y" },
  { id: "redo-alt", action: "canvas-redo", combo: "Mod+Shift+Z" },
];

const SCOPE_BY_ACTION = new Map<string, string>(
  SHORTCUT_ACTIONS.map((action) => [action.id, action.scope]),
);

export function shortcutScope(action: string): string {
  return SCOPE_BY_ACTION.get(action) ?? "全局";
}

/** 同一作用域内重复使用同一组合键即视为冲突（跨作用域为上下文覆盖，不算冲突）。 */
export interface ShortcutConflict {
  combo: string;
  scope: string;
  bindings: ShortcutBinding[];
}

export function findShortcutConflicts(
  bindings: readonly ShortcutBinding[],
): ShortcutConflict[] {
  const groups = new Map<string, ShortcutBinding[]>();
  for (const binding of bindings) {
    const combo = binding.combo.trim();
    if (combo === "") {
      continue;
    }
    const scope = shortcutScope(binding.action);
    const key = `${scope}|${combo}`;
    const list = groups.get(key);
    if (list === undefined) {
      groups.set(key, [binding]);
    } else {
      list.push(binding);
    }
  }
  const conflicts: ShortcutConflict[] = [];
  for (const [key, list] of groups) {
    if (list.length < 2) {
      continue;
    }
    const separator = key.indexOf("|");
    conflicts.push({
      scope: key.slice(0, separator),
      combo: key.slice(separator + 1),
      bindings: list,
    });
  }
  return conflicts;
}

export function shortcutFromEvent(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing"
  >,
): string | null {
  if (event.isComposing || !(event.ctrlKey || event.metaKey || event.altKey)) return null;
  let key = event.code.startsWith("Key") ? event.code.slice(3) : event.code.startsWith("Digit") ? event.code.slice(5) : event.code === "Backslash" ? "\\" : event.key;
  if (["Control", "Meta", "Shift", "Alt", "AltGraph"].includes(key)) return null;
  if (key.length === 1) key = key.toUpperCase();
  return [event.ctrlKey || event.metaKey ? "Mod" : "", event.altKey ? "Alt" : "", event.shiftKey ? "Shift" : "", key].filter(Boolean).join("+");
}

export function displayShortcut(combo: string): string {
  return combo.replace(/^Mod(?=\+)/, "Ctrl");
}
