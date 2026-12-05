import { matchesShortcut, shortcutFromEvent } from "./useShortcuts";

const event = { key: "N", code: "KeyN", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true, isComposing: false };
if (shortcutFromEvent(event) !== "Mod+Shift+N" || !matchesShortcut(event, "create-note")) throw new Error("默认新建笔记快捷键应按物理键及修饰键匹配");
if (matchesShortcut(event, "create-card")) throw new Error("Shift 组合不应触发未按 Shift 的快捷键");
if (shortcutFromEvent({ ...event, code: "ShiftLeft", key: "Shift" }) !== null) throw new Error("单独修饰键不可作为快捷键");
if (shortcutFromEvent({ ...event, isComposing: true }) !== null) throw new Error("输入法组合输入时不应触发快捷键");
if (shortcutFromEvent({ ...event, code: "Backslash", key: "|" }) !== "Mod+Shift+\\") throw new Error("Shift 不应改变物理反斜杠键的识别");
