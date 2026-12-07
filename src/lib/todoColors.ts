// 待办四象限类型的展示映射（颜色 / 中文标签，任务 design.md §3）：
// 重要且紧急=红、重要不紧急=蓝、紧急不重要=黄（amber）、不重要不紧急=灰（neutral）。
// 颜色属前端展示层：Rust/JSON 只存 type 枚举，色值映射在本 token 层。
// 方块背景用 Tailwind 默认色板的固定中饱和色（red-500 / blue-500 / amber-400 /
// neutral-400 系），两种主题下都可读；灰阶在暗色下提一档保证对比（dark:bg-neutral-500）。

import type { TodoType } from "./types";

/** 四象限固定展示序（红→蓝→黄→灰）；日历色块按此序取最高优先级类型 */
export const TODO_TYPE_ORDER: readonly TodoType[] = [
  "important-urgent",
  "important-not-urgent",
  "urgent-not-important",
  "normal",
];

/** 中文标签映射（与 PRD 文案一致） */
const TODO_TYPE_LABELS: Record<TodoType, string> = {
  "important-urgent": "重要且紧急",
  "important-not-urgent": "重要不紧急",
  "urgent-not-important": "紧急不重要",
  normal: "不重要不紧急",
};

/** 四象限类型 → 中文标签（重要且紧急 / 重要不紧急 / 紧急不重要 / 不重要不紧急） */
export function todoTypeLabel(type: TodoType): string {
  return TODO_TYPE_LABELS[type];
}

/**
 * 四象限类型 → 彩色方块背景类（`bg-*` 形态，用于行首方块按钮与日历小色块）。
 * 固定色不随主题翻转，仅灰阶在暗色下提一档。
 */
export function todoTypeColor(type: TodoType): string {
  switch (type) {
    case "important-urgent":
      return "bg-red-500";
    case "important-not-urgent":
      return "bg-blue-500";
    case "urgent-not-important":
      return "bg-amber-400";
    case "normal":
      return "bg-neutral-400 dark:bg-neutral-500";
  }
}

/**
 * 按 TODO_TYPE_ORDER 从候选类型集中取最高优先级者；空集返回 null。
 * 日历色块取色用：传入该日「未完成」待办的类型集合。
 */
export function pickPriorityTodoType(types: readonly TodoType[]): TodoType | null {
  for (const candidate of TODO_TYPE_ORDER) {
    if (types.includes(candidate)) {
      return candidate;
    }
  }
  return null;
}
