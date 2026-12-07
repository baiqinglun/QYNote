import {
  pickPriorityTodoType,
  TODO_TYPE_ORDER,
  todoTypeColor,
  todoTypeLabel,
} from "./todoColors";

// TODO_TYPE_ORDER：四类齐备且顺序固定（红→蓝→黄→灰）
const EXPECTED_ORDER = ["important-urgent", "important-not-urgent", "urgent-not-important", "normal"];
if (TODO_TYPE_ORDER.length !== 4) throw new Error("四象限应恰有四类");
if (TODO_TYPE_ORDER.join(",") !== EXPECTED_ORDER.join(",")) throw new Error("固定顺序应为红→蓝→黄→灰");

// todoTypeLabel：中文标签逐类对照
if (todoTypeLabel("important-urgent") !== "重要且紧急") throw new Error("important-urgent 应为重要且紧急");
if (todoTypeLabel("important-not-urgent") !== "重要不紧急") throw new Error("important-not-urgent 应为重要不紧急");
if (todoTypeLabel("urgent-not-important") !== "紧急不重要") throw new Error("urgent-not-important 应为紧急不重要");
if (todoTypeLabel("normal") !== "不重要不紧急") throw new Error("normal 应为不重要不紧急");

// todoTypeColor：四类都有非空 bg 类、互不相同，且暗色灰阶有 dark: 变体
const colors = EXPECTED_ORDER.map((type) => todoTypeColor(type as (typeof TODO_TYPE_ORDER)[number]));
for (const color of colors) {
  if (!color.includes("bg-")) throw new Error("色类必须是 bg-* 形态");
  if (/\sbg-/.test(color)) throw new Error("色类应只有一个 bg 声明（其余走 dark: 变体）");
}
if (new Set(colors).size !== 4) throw new Error("四类颜色应互不相同");
if (todoTypeColor("normal").split(" ").every((cls) => !cls.startsWith("dark:bg-"))) {
  throw new Error("灰阶应有暗色变体（dark:bg-neutral-500）");
}

// pickPriorityTodoType：按固定序取最高优先级；空集返回 null
if (pickPriorityTodoType([]) !== null) throw new Error("空集应返回 null");
if (pickPriorityTodoType(["normal", "important-urgent"]) !== "important-urgent") {
  throw new Error("应取红（最高优先级）而非灰");
}
if (pickPriorityTodoType(["urgent-not-important", "important-not-urgent"]) !== "important-not-urgent") {
  throw new Error("蓝应优先于黄");
}
if (pickPriorityTodoType(["normal"]) !== "normal") throw new Error("仅灰时返回灰");

console.log("待办四象限颜色映射测试通过");
