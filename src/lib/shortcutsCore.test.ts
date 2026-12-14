import {
  DEFAULT_SHORTCUTS,
  displayShortcut,
  findShortcutConflicts,
  shortcutFromEvent,
  shortcutScope,
  type ShortcutBinding,
} from "./shortcutsCore";

const comboOf = (action: string): string | undefined =>
  DEFAULT_SHORTCUTS.find((binding) => binding.action === action)?.combo;

// 默认配置包含全部行内格式快捷键
for (const [action, combo] of [
  ["format-bold", "Mod+B"],
  ["format-italic", "Mod+I"],
  ["format-underline", "Mod+U"],
  ["format-highlight", "Mod+Shift+H"],
  ["format-code", "Mod+E"],
] as const) {
  if (comboOf(action) !== combo) throw new Error(`${action} 默认快捷键应为 ${combo}`);
  if (shortcutScope(action) !== "编辑器") throw new Error(`${action} 应属于编辑器范围`);
}

// 默认配置自身没有同范围冲突（Mod+I 的 AI 与斜体分属全局/编辑器，属上下文覆盖）
if (findShortcutConflicts(DEFAULT_SHORTCUTS).length !== 0) {
  throw new Error("默认快捷键不应存在同范围冲突");
}

// 同一作用域内同组合键 → 冲突
{
  const duplicated: ShortcutBinding[] = [
    ...DEFAULT_SHORTCUTS,
    { id: "extra-code", action: "format-code", combo: "Mod+B" },
  ];
  const conflicts = findShortcutConflicts(duplicated);
  if (conflicts.length !== 1 || conflicts[0]?.combo !== "Mod+B" || conflicts[0].bindings.length !== 2) {
    throw new Error("同范围重复组合键应被识别为冲突");
  }
  if (!conflicts[0].bindings.some((binding) => binding.action === "format-bold") ||
      !conflicts[0].bindings.some((binding) => binding.action === "format-code")) {
    throw new Error("冲突应包含双方绑定");
  }
}

// 跨作用域同组合键不算冲突
{
  const crossScope: ShortcutBinding[] = [
    { id: "a", action: "save", combo: "Mod+X" },
    { id: "b", action: "create-card", combo: "Mod+X" },
  ];
  if (findShortcutConflicts(crossScope).length !== 0) {
    throw new Error("跨作用域同组合键不应视为冲突");
  }
}

// shortcutFromEvent：字母键、Shift 组合与无修饰键
{
  const base = { metaKey: false, altKey: false, ctrlKey: false, shiftKey: false, isComposing: false };
  const bold = shortcutFromEvent({ ...base, key: "b", code: "KeyB", ctrlKey: true });
  if (bold !== "Mod+B") throw new Error(`Ctrl+B 应归一为 Mod+B，实际 ${bold}`);
  const highlight = shortcutFromEvent({ ...base, key: "H", code: "KeyH", ctrlKey: true, shiftKey: true });
  if (highlight !== "Mod+Shift+H") throw new Error(`Ctrl+Shift+H 归一错误：${highlight}`);
  if (shortcutFromEvent({ ...base, key: "b", code: "KeyB" }) !== null) throw new Error("无修饰键不应产生组合键");
}

if (displayShortcut("Mod+Shift+H") !== "Ctrl+Shift+H") throw new Error("显示文本应把 Mod 替换为 Ctrl");

console.log("快捷键配置与冲突检测测试通过");
