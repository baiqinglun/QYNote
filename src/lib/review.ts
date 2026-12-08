// 卡片回顾视图的筛选与随机纯函数（任务 12-08 design.md §1）：
// - resolveRangeDays：把翻看范围（预设档位 / 自定义起止）解析为本地时区毫秒区间；
//   预设档位相对 today 滚动（一周=7 天、一月=30 天、三月=90 天、一年=365 天），
//   自定义含头含尾、起止倒置自动交换；日期解析沿用 diaryTemplate 的本地日界惯例；
// - applyReviewFilter：createdAt 落区间 + 标签任一命中（OR）+ 类型筛选；
// - pickRandomIndex：[0, count) 内排除 previous 的均匀随机（随机翻卡不连续重复）；
// - loadReviewFilter / saveReviewFilter：localStorage 持久化（storage 注入便于测试，
//   同 canvasViewportStorage 模式；解析失败 / 非法值回退默认）。
// 所有时间计算不依赖当前系统时间——today 由调用方注入，测试可复现。

import { parseDiaryDate } from "./diaryTemplate";
import type { NoteGridItem, NoteKind } from "./types";

/** 预设时间档位（相对今天滚动） */
export type ReviewRangePreset = "1w-1m" | "1m-3m" | "3m-1y" | "before-1y";

/**
 * 翻看时间范围：预设档位或自定义起止。
 * 自定义 start/end 为 "YYYY-MM-DD"（含头含尾）。
 */
export type ReviewRange =
  | { type: "preset"; preset: ReviewRangePreset }
  | { type: "custom"; start: string; end: string };

export interface ReviewFilter {
  range: ReviewRange;
  /** 标签多选，任一命中即通过（OR）；空数组 = 不过滤标签 */
  tags: string[];
  kind: NoteKind | "all";
}

/** 解析出的本地时区毫秒区间（含头含尾；before-1y 的 startMs 为 -Infinity） */
export interface ReviewRangeDays {
  startMs: number;
  endMs: number;
}

const PRESET_VALUES: readonly string[] = ["1w-1m", "1m-3m", "3m-1y", "before-1y"];

const KIND_VALUES: readonly string[] = ["card", "long", "table"];

/** 预设档位中文标签（筛选栏下拉与筛选摘要共用） */
export const REVIEW_PRESET_OPTIONS: { value: ReviewRangePreset; label: string }[] = [
  { value: "1w-1m", label: "一周前～一月前" },
  { value: "1m-3m", label: "一月前～三月前" },
  { value: "3m-1y", label: "三月前～一年前" },
  { value: "before-1y", label: "一年前以前" },
];

/** 默认预设档位（一月前～三月前） */
export const DEFAULT_REVIEW_PRESET: ReviewRangePreset = "1m-3m";

/** 默认筛选：一月前～三月前 + 不过滤标签 + 全部类型（design.md §1） */
export const DEFAULT_REVIEW_FILTER: ReviewFilter = {
  range: { type: "preset", preset: DEFAULT_REVIEW_PRESET },
  tags: [],
  kind: "all",
};

/** 是否与默认筛选完全一致（重置按钮禁用态） */
export function isDefaultReviewFilter(filter: ReviewFilter): boolean {
  if (filter.kind !== DEFAULT_REVIEW_FILTER.kind || filter.tags.length > 0) {
    return false;
  }
  const { range } = filter;
  return range.type === "preset" && range.preset === DEFAULT_REVIEW_PRESET;
}

export const REVIEW_FILTER_STORAGE_KEY = "qynote.review.filter";

/** today 往前推 days 天的本地零点（Date 自动归一化跨月 / 跨年） */
function daysAgoStart(today: Date, days: number): Date {
  return new Date(today.getFullYear(), today.getMonth(), today.getDate() - days);
}

/** today 往前推 days 天的本地当日末尾（23:59:59.999） */
function daysAgoEnd(today: Date, days: number): Date {
  return new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - days,
    23,
    59,
    59,
    999,
  );
}

/**
 * 把翻看范围解析为本地时区毫秒区间（含头含尾）。
 * - preset 相对 today 滚动：1w-1m = [today-30d 00:00, today-7d 23:59:59.999]；
 *   before-1y = [-Infinity, today-365d 23:59:59.999]；
 * - custom 按本地日界解析（沿用 diaryTemplate 惯例）；起止倒置自动交换；
 *   任一端不是合法日期返回 null（调用方按无结果处理）。
 */
export function resolveRangeDays(range: ReviewRange, today: Date): ReviewRangeDays | null {
  if (range.type === "preset") {
    switch (range.preset) {
      case "1w-1m":
        return {
          startMs: daysAgoStart(today, 30).getTime(),
          endMs: daysAgoEnd(today, 7).getTime(),
        };
      case "1m-3m":
        return {
          startMs: daysAgoStart(today, 90).getTime(),
          endMs: daysAgoEnd(today, 30).getTime(),
        };
      case "3m-1y":
        return {
          startMs: daysAgoStart(today, 365).getTime(),
          endMs: daysAgoEnd(today, 90).getTime(),
        };
      case "before-1y":
        return {
          startMs: Number.NEGATIVE_INFINITY,
          endMs: daysAgoEnd(today, 365).getTime(),
        };
    }
  }
  const start = parseDiaryDate(range.start);
  const end = parseDiaryDate(range.end);
  if (start === null || end === null) {
    return null;
  }
  const [from, to] = start.getTime() <= end.getTime() ? [start, end] : [end, start];
  return {
    startMs: new Date(from.getFullYear(), from.getMonth(), from.getDate()).getTime(),
    endMs: new Date(
      to.getFullYear(),
      to.getMonth(),
      to.getDate(),
      23,
      59,
      59,
      999,
    ).getTime(),
  };
}

/**
 * 客户端过滤卡片集：createdAt（RFC3339 → Date.parse）落区间 + 标签 OR 命中 + kind。
 * range 无法解析（非法自定义日期）返回空集；createdAt 不可解析的条目排除。
 */
export function applyReviewFilter(
  items: NoteGridItem[],
  filter: ReviewFilter,
  today: Date,
): NoteGridItem[] {
  const days = resolveRangeDays(filter.range, today);
  if (days === null) {
    return [];
  }
  return items.filter((item) => {
    const createdAt = Date.parse(item.createdAt);
    if (!Number.isFinite(createdAt) || createdAt < days.startMs || createdAt > days.endMs) {
      return false;
    }
    if (filter.kind !== "all" && item.kind !== filter.kind) {
      return false;
    }
    if (filter.tags.length > 0 && !filter.tags.some((tag) => item.tags.includes(tag))) {
      return false;
    }
    return true;
  });
}

/**
 * [0, count) 内排除 previous 的均匀随机：
 * count <= 1（含非法值）→ 0；previous 不是区间内整数时不排除、直接均匀取。
 */
export function pickRandomIndex(count: number, previous: number): number {
  if (count <= 1) {
    return 0;
  }
  if (!Number.isInteger(previous) || previous < 0 || previous >= count) {
    return Math.floor(Math.random() * count);
  }
  const index = Math.floor(Math.random() * (count - 1));
  return index >= previous ? index + 1 : index;
}

/** 当前卡片集的标签去重集（保持首见顺序；空串剔除）——筛选栏标签 chips 的选项来源 */
export function collectReviewTags(items: NoteGridItem[]): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of items) {
    for (const tag of item.tags) {
      if (tag !== "" && !seen.has(tag)) {
        seen.add(tag);
        tags.push(tag);
      }
    }
  }
  return tags;
}

/** 范围的人类可读描述（筛选摘要用）：预设 → 中文标签；自定义 → "start ~ end" */
export function describeReviewRange(range: ReviewRange): string {
  if (range.type === "preset") {
    const option = REVIEW_PRESET_OPTIONS.find((item) => item.value === range.preset);
    return option?.label ?? "";
  }
  return `${range.start} ~ ${range.end}`;
}

function isReviewRangePreset(value: string): value is ReviewRangePreset {
  return PRESET_VALUES.includes(value);
}

function isNoteKind(value: string): value is NoteKind {
  return KIND_VALUES.includes(value);
}

/** 校验持久化 JSON 的 range 字段；非法（含倒置 / 非法日期的 custom）返回 null */
function normalizeReviewRange(value: unknown): ReviewRange | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "preset" && typeof record.preset === "string") {
    return isReviewRangePreset(record.preset) ? { type: "preset", preset: record.preset } : null;
  }
  if (record.type === "custom" && typeof record.start === "string" && typeof record.end === "string") {
    const start = parseDiaryDate(record.start);
    const end = parseDiaryDate(record.end);
    if (start === null || end === null || start.getTime() > end.getTime()) {
      return null;
    }
    return { type: "custom", start: record.start, end: record.end };
  }
  return null;
}

/**
 * 归一化持久化值：任一字段非法（range / tags / kind）整体回退默认筛选
 * （design.md §1：解析失败 / 非法值回退默认）。
 */
export function normalizeReviewFilter(value: unknown): ReviewFilter {
  if (typeof value !== "object" || value === null) {
    return DEFAULT_REVIEW_FILTER;
  }
  const record = value as Record<string, unknown>;
  const range = normalizeReviewRange(record.range);
  const tags =
    Array.isArray(record.tags) && record.tags.every((tag) => typeof tag === "string" && tag !== "")
      ? record.tags
      : null;
  let kind: NoteKind | "all" | null = null;
  if (typeof record.kind === "string") {
    if (record.kind === "all") {
      kind = "all";
    } else if (isNoteKind(record.kind)) {
      kind = record.kind;
    }
  }
  if (range === null || tags === null || kind === null) {
    return DEFAULT_REVIEW_FILTER;
  }
  return { range, tags, kind };
}

/** 读取持久化筛选（storage 注入；损坏 JSON / 缺键 / 异常均回退默认） */
export function loadReviewFilter(storage: Storage): ReviewFilter {
  try {
    const raw = storage.getItem(REVIEW_FILTER_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_REVIEW_FILTER;
    }
    return normalizeReviewFilter(JSON.parse(raw));
  } catch {
    return DEFAULT_REVIEW_FILTER;
  }
}

/** 持久化筛选（storage 注入；本地存储不可用时静默跳过，会话内筛选仍有效） */
export function saveReviewFilter(storage: Storage, filter: ReviewFilter): void {
  try {
    storage.setItem(REVIEW_FILTER_STORAGE_KEY, JSON.stringify(filter));
  } catch {
    // 忽略写入异常
  }
}
