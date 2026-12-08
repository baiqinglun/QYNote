// 卡片回顾筛选纯函数测试（design.md §4 断言清单）。
// 日期构造全部走本地时区分量（new Date(y, m, d, ...)），断言与运行时区无关；
// 不 import react，node/vite ssr 直跑。

import { parseDiaryDate } from "./diaryTemplate";
import {
  applyReviewFilter,
  collectReviewTags,
  DEFAULT_REVIEW_FILTER,
  describeReviewRange,
  isDefaultReviewFilter,
  loadReviewFilter,
  normalizeReviewFilter,
  pickRandomIndex,
  REVIEW_PRESET_OPTIONS,
  resolveRangeDays,
  saveReviewFilter,
  type ReviewFilter,
} from "./review";
import type { NoteGridItem } from "./types";

/** 固定 today：2026-12-08 15:30（本地时区，含时刻验证档位不受当日时刻影响） */
const TODAY = new Date(2026, 11, 8, 15, 30);

function card(
  id: string,
  createdAt: string,
  kind: NoteGridItem["kind"] = "card",
  tags: string[] = [],
): NoteGridItem {
  return {
    id,
    kind,
    title: id,
    status: "draft",
    saveVersion: 1,
    createdAt,
    updatedAt: createdAt,
    excerpt: `${id} 摘录`,
    tags,
    properties: [],
  };
}

// ---------------------------------------------------------------------------
// resolveRangeDays：预设档位相对固定 today 滚动（design.md §1 边界）
// ---------------------------------------------------------------------------

const range1w1m = resolveRangeDays({ type: "preset", preset: "1w-1m" }, TODAY);
if (range1w1m === null) throw new Error("1w-1m 应可解析");
if (range1w1m.startMs !== new Date(2026, 10, 8).getTime()) {
  throw new Error("1w-1m 起点应为 today-30d（2026-11-08）本地零点");
}
if (range1w1m.endMs !== new Date(2026, 11, 1, 23, 59, 59, 999).getTime()) {
  throw new Error("1w-1m 终点应为 today-7d（2026-12-01）本地 23:59:59.999");
}

const range1m3m = resolveRangeDays({ type: "preset", preset: "1m-3m" }, TODAY);
if (range1m3m === null) throw new Error("1m-3m 应可解析");
if (range1m3m.startMs !== new Date(2026, 8, 9).getTime()) {
  throw new Error("1m-3m 起点应为 today-90d（2026-09-09）本地零点");
}
if (range1m3m.endMs !== new Date(2026, 10, 8, 23, 59, 59, 999).getTime()) {
  throw new Error("1m-3m 终点应为 today-30d（2026-11-08）本地 23:59:59.999");
}

const range3m1y = resolveRangeDays({ type: "preset", preset: "3m-1y" }, TODAY);
if (range3m1y === null) throw new Error("3m-1y 应可解析");
if (range3m1y.startMs !== new Date(2025, 11, 8).getTime()) {
  throw new Error("3m-1y 起点应为 today-365d（2025-12-08）本地零点");
}
if (range3m1y.endMs !== new Date(2026, 8, 9, 23, 59, 59, 999).getTime()) {
  throw new Error("3m-1y 终点应为 today-90d（2026-09-09）本地 23:59:59.999");
}

const rangeBefore1y = resolveRangeDays({ type: "preset", preset: "before-1y" }, TODAY);
if (rangeBefore1y === null) throw new Error("before-1y 应可解析");
if (rangeBefore1y.startMs !== Number.NEGATIVE_INFINITY) {
  throw new Error("before-1y 起点应为 -Infinity");
}
if (rangeBefore1y.endMs !== new Date(2025, 11, 8, 23, 59, 59, 999).getTime()) {
  throw new Error("before-1y 终点应为 today-365d（2025-12-08）本地 23:59:59.999");
}

// 预设档位与 today 的当日时刻无关（滚动按自然日）
const todayMidnight = new Date(2026, 11, 8, 0, 0);
const todayLateNight = new Date(2026, 11, 8, 23, 59, 59, 999);
if (resolveRangeDays({ type: "preset", preset: "1w-1m" }, todayMidnight)?.startMs !==
    resolveRangeDays({ type: "preset", preset: "1w-1m" }, todayLateNight)?.startMs) {
  throw new Error("同一天不同时刻的档位区间应一致");
}

// ---------------------------------------------------------------------------
// resolveRangeDays：自定义起止（含头含尾 / 起止同日 / 倒置交换 / 非法）
// ---------------------------------------------------------------------------

const custom = resolveRangeDays({ type: "custom", start: "2026-06-01", end: "2026-06-30" }, TODAY);
if (custom === null) throw new Error("合法自定义范围应可解析");
if (custom.startMs !== new Date(2026, 5, 1).getTime()) {
  throw new Error("自定义起点应为起始日本地零点（含头）");
}
if (custom.endMs !== new Date(2026, 5, 30, 23, 59, 59, 999).getTime()) {
  throw new Error("自定义终点应为截止日本地 23:59:59.999（含尾）");
}

const sameDay = resolveRangeDays({ type: "custom", start: "2026-06-15", end: "2026-06-15" }, TODAY);
if (sameDay === null) throw new Error("起止同日应可解析");
if (
  sameDay.startMs !== new Date(2026, 5, 15).getTime() ||
  sameDay.endMs !== new Date(2026, 5, 15, 23, 59, 59, 999).getTime()
) {
  throw new Error("起止同日应覆盖整天（零点到 23:59:59.999）");
}

const inverted = resolveRangeDays({ type: "custom", start: "2026-06-30", end: "2026-06-01" }, TODAY);
if (
  inverted === null ||
  inverted.startMs !== custom.startMs ||
  inverted.endMs !== custom.endMs
) {
  throw new Error("起止倒置应自动交换为正确区间");
}

if (resolveRangeDays({ type: "custom", start: "2026-02-30", end: "2026-06-30" }, TODAY) !== null) {
  throw new Error("非真实日期（2 月 30 日）应返回 null");
}
if (resolveRangeDays({ type: "custom", start: "", end: "2026-06-30" }, TODAY) !== null) {
  throw new Error("空起始日应返回 null");
}
if (resolveRangeDays({ type: "custom", start: "2026/06/01", end: "2026-06-30" }, TODAY) !== null) {
  throw new Error("非 YYYY-MM-DD 格式应返回 null");
}

// ---------------------------------------------------------------------------
// applyReviewFilter：区间含头含尾 / 标签 OR / kind / 空集
// ---------------------------------------------------------------------------

// 边界卡：恰为 1w-1m 两端点；界外卡；未来卡；标签 / kind 变体
const items: NoteGridItem[] = [
  card("at-start", "2026-11-08T00:00:00"), // 恰为区间起点（含头）
  card("at-end", "2026-12-01T23:59:59.999"), // 恰为区间终点（含尾）
  card("before-window", "2026-11-07T23:59:59"), // 起点前一天
  card("after-window", "2026-12-02T00:00:00"), // 终点次日（含「未来」侧）
  card("future", "2027-06-01T10:00:00"), // 未来日期
  card("tag-a", "2026-11-20T12:00:00", "card", ["a"]),
  card("tag-b", "2026-11-20T12:00:00", "card", ["b"]),
  card("tag-c", "2026-11-20T12:00:00", "card", ["c"]),
  card("tag-ac", "2026-11-20T12:00:00", "card", ["a", "c"]),
  card("table-in", "2026-11-20T12:00:00", "table", ["a"]),
  card("bad-date", "not-a-date"),
];

const f1w1m: ReviewFilter = { range: { type: "preset", preset: "1w-1m" }, tags: [], kind: "all" };
const windowIds = applyReviewFilter(items, f1w1m, TODAY).map((item) => item.id);
if (!windowIds.includes("at-start") || !windowIds.includes("at-end")) {
  throw new Error("区间端点（起点零点 / 终点 23:59:59.999）的卡片应含头含尾命中");
}
if (windowIds.includes("before-window") || windowIds.includes("after-window")) {
  throw new Error("区间外（紧邻边界）的卡片不应命中");
}
if (windowIds.includes("future")) {
  throw new Error("未来日期卡片不应命中");
}
if (windowIds.includes("bad-date")) {
  throw new Error("createdAt 不可解析的卡片应排除");
}
// 除边界四张外，窗口内还有 tag-*（2026-11-20）与 table-in，不含 before/after/future/bad-date
if (windowIds.length !== items.length - 4) {
  throw new Error("1w-1m 命中数量不符（4 张界外 / 不可解析）");
}

// 标签 OR：任一命中即通过；空标签列表 = 不过滤
const fTags: ReviewFilter = { ...f1w1m, tags: ["a", "b"] };
const tagIds = applyReviewFilter(items, fTags, TODAY).map((item) => item.id);
if (!tagIds.includes("tag-a") || !tagIds.includes("tag-b") || !tagIds.includes("tag-ac")) {
  throw new Error("标签任一命中（含多标签交集卡）应通过");
}
if (tagIds.includes("tag-c")) {
  throw new Error("未命中任一所选标签的卡片不应通过");
}
if (applyReviewFilter(items, { ...fTags, tags: [] }, TODAY).length !== applyReviewFilter(items, f1w1m, TODAY).length) {
  throw new Error("空标签列表应等同不过滤标签");
}

// kind 筛选：kind=table 只留表格
const fTable: ReviewFilter = { ...f1w1m, kind: "table" };
const tableIds = applyReviewFilter(items, fTable, TODAY).map((item) => item.id);
if (tableIds.length !== 1 || tableIds[0] !== "table-in") {
  throw new Error("kind=table 应只保留表格卡片");
}

// 标签 + kind 组合
const fCombo: ReviewFilter = { range: f1w1m.range, tags: ["a"], kind: "table" };
const comboIds = applyReviewFilter(items, fCombo, TODAY).map((item) => item.id);
if (comboIds.length !== 1 || comboIds[0] !== "table-in") {
  throw new Error("标签与 kind 组合应同时生效");
}

// 非法自定义范围 → 空集（组件按无结果空态处理）
if (applyReviewFilter(items, { range: { type: "custom", start: "", end: "" }, tags: [], kind: "all" }, TODAY).length !== 0) {
  throw new Error("非法自定义范围应返回空集");
}

// 空库
if (applyReviewFilter([], f1w1m, TODAY).length !== 0) {
  throw new Error("空卡片集应返回空集");
}

// ---------------------------------------------------------------------------
// pickRandomIndex：唯一元素 / 排除 previous / 越界 previous
// ---------------------------------------------------------------------------

if (pickRandomIndex(0, 0) !== 0) throw new Error("空集应返回 0");
if (pickRandomIndex(1, 0) !== 0) throw new Error("唯一元素应返回 0");
if (pickRandomIndex(-3, 0) !== 0) throw new Error("非法 count 应返回 0");

// count=2：确定性排除（唯一候选）
if (pickRandomIndex(2, 0) !== 1) throw new Error("count=2 排除 0 应返回 1");
if (pickRandomIndex(2, 1) !== 0) throw new Error("count=2 排除 1 应返回 0");

// count=5、previous=2：多次采样永不等于 previous 且始终落在 [0, count)
let sawLower = false;
let sawUpper = false;
for (let round = 0; round < 500; round += 1) {
  const picked = pickRandomIndex(5, 2);
  if (picked === 2) throw new Error("随机结果不应与 previous 相同（连续重复）");
  if (picked < 0 || picked >= 5) throw new Error("随机结果应落在 [0, count) 内");
  if (picked < 2) sawLower = true;
  if (picked > 2) sawUpper = true;
}
if (!sawLower || !sawUpper) throw new Error("排除 previous 后两侧候选均应可能被采到");

// previous 越界：不排除、均匀取
for (let round = 0; round < 200; round += 1) {
  const picked = pickRandomIndex(4, -1);
  const pickedOutOfRange = pickRandomIndex(4, 4);
  if (picked < 0 || picked >= 4 || pickedOutOfRange < 0 || pickedOutOfRange >= 4) {
    throw new Error("previous 越界时应返回 [0, count) 内的合法索引");
  }
}

// ---------------------------------------------------------------------------
// collectReviewTags：去重 + 首见顺序 + 空串剔除
// ---------------------------------------------------------------------------

const tagOptions = collectReviewTags([
  card("x1", "2026-01-01T00:00:00", "card", ["读书", "随想"]),
  card("x2", "2026-01-02T00:00:00", "long", ["读书", ""]),
  card("x3", "2026-01-03T00:00:00", "card", ["工作"]),
  card("x4", "2026-01-04T00:00:00", "table", []),
]);
if (tagOptions.join(",") !== "读书,随想,工作") {
  throw new Error("标签选项应去重、保持首见顺序并剔除空串");
}
if (collectReviewTags([]).length !== 0) throw new Error("空卡片集应无标签选项");

// ---------------------------------------------------------------------------
// describeReviewRange：预设 → 中文标签；自定义 → "start ~ end"
// ---------------------------------------------------------------------------

if (describeReviewRange({ type: "preset", preset: "1m-3m" }) !== "一月前～三月前") {
  throw new Error("预设范围应显示中文标签");
}
if (describeReviewRange({ type: "custom", start: "2026-06-01", end: "2026-06-30" }) !== "2026-06-01 ~ 2026-06-30") {
  throw new Error("自定义范围应显示起止日期");
}
if (REVIEW_PRESET_OPTIONS.length !== 4) throw new Error("应有四个预设档位");

// isDefaultReviewFilter：仅默认组合为真（重置按钮禁用态）
if (!isDefaultReviewFilter(DEFAULT_REVIEW_FILTER)) throw new Error("默认筛选应判定为默认");
if (isDefaultReviewFilter({ range: { type: "preset", preset: "1w-1m" }, tags: [], kind: "all" })) {
  throw new Error("非默认档位不应判定为默认");
}
if (isDefaultReviewFilter({ range: { type: "preset", preset: "1m-3m" }, tags: ["读书"], kind: "all" })) {
  throw new Error("带标签筛选不应判定为默认");
}
if (isDefaultReviewFilter({ range: { type: "preset", preset: "1m-3m" }, tags: [], kind: "table" })) {
  throw new Error("非全部类型不应判定为默认");
}
if (isDefaultReviewFilter({ range: { type: "custom", start: "2026-06-01", end: "2026-06-30" }, tags: [], kind: "all" })) {
  throw new Error("自定义范围不应判定为默认");
}

// ---------------------------------------------------------------------------
// loadReviewFilter / saveReviewFilter：Map 兜底 Storage + 非法值回退默认
// ---------------------------------------------------------------------------

const data = new Map<string, string>();
const storage: Storage = {
  get length() {
    return data.size;
  },
  clear: () => data.clear(),
  getItem: (key) => data.get(key) ?? null,
  key: (index) => [...data.keys()][index] ?? null,
  removeItem: (key) => {
    data.delete(key);
  },
  setItem: (key, value) => {
    data.set(key, value);
  },
};

const saved: ReviewFilter = {
  range: { type: "custom", start: "2026-06-01", end: "2026-06-30" },
  tags: ["读书", "工作"],
  kind: "card",
};
saveReviewFilter(storage, saved);
if (loadReviewFilter(storage).range.type !== "custom") {
  throw new Error("保存后应能读回自定义范围");
}
const restored = loadReviewFilter(storage);
if (
  restored.range.type !== "custom" ||
  restored.range.start !== "2026-06-01" ||
  restored.tags.join(",") !== "读书,工作" ||
  restored.kind !== "card"
) {
  throw new Error("往返读写应完整还原筛选");
}

// 缺键 → 默认
data.clear();
if (loadReviewFilter(storage) !== DEFAULT_REVIEW_FILTER) {
  throw new Error("缺键应回退默认筛选");
}

// 损坏 JSON → 默认
data.set("qynote.review.filter", "{invalid");
if (loadReviewFilter(storage) !== DEFAULT_REVIEW_FILTER) {
  throw new Error("损坏 JSON 应回退默认筛选");
}

// normalizeReviewFilter：非法形态逐项回退
if (normalizeReviewFilter(null) !== DEFAULT_REVIEW_FILTER) throw new Error("null 应回退默认");
if (normalizeReviewFilter(42) !== DEFAULT_REVIEW_FILTER) throw new Error("非对象应回退默认");
if (normalizeReviewFilter({}) !== DEFAULT_REVIEW_FILTER) throw new Error("缺字段应回退默认");
if (normalizeReviewFilter({ range: { type: "preset", preset: "nope" }, tags: [], kind: "all" }) !== DEFAULT_REVIEW_FILTER) {
  throw new Error("未知预设档位应回退默认");
}
if (
  normalizeReviewFilter({ range: { type: "custom", start: "2026-06-30", end: "2026-06-01" }, tags: [], kind: "all" }) !==
  DEFAULT_REVIEW_FILTER
) {
  throw new Error("持久化的倒置自定义范围应回退默认");
}
if (normalizeReviewFilter({ range: { type: "preset", preset: "1m-3m" }, tags: "读书", kind: "all" }) !== DEFAULT_REVIEW_FILTER) {
  throw new Error("tags 非字符串数组应回退默认");
}
if (normalizeReviewFilter({ range: { type: "preset", preset: "1m-3m" }, tags: [], kind: "sketch" }) !== DEFAULT_REVIEW_FILTER) {
  throw new Error("kind 越出 NoteKind 应回退默认");
}
// 合法值归一化通过
const normalized = normalizeReviewFilter(
  JSON.parse(JSON.stringify({ range: { type: "preset", preset: "before-1y" }, tags: ["读书"], kind: "long" })),
);
if (
  normalized.range.type !== "preset" ||
  normalized.range.preset !== "before-1y" ||
  normalized.tags[0] !== "读书" ||
  normalized.kind !== "long"
) {
  throw new Error("合法持久化值应原样归一化");
}

// 与 diaryTemplate 的本地日期解析一致（2026-06-01 → 本地零点毫秒）
if (parseDiaryDate("2026-06-01")?.getTime() !== new Date(2026, 5, 1).getTime()) {
  throw new Error("自定义范围解析应与 diaryTemplate 本地日界一致");
}

console.log("卡片回顾筛选纯函数测试通过");
