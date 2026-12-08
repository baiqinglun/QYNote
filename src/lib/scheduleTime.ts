// 定时调度的时间计算（纯函数，design.md §3 前端镜像 + §9.4 时间窗快捷项）：
// - nextScheduleTime 与后端 jobs/engine.rs 的 next_slot 同款语义：
//   计算严格晚于 after 的下一个触发时刻（本地时区），供 ScheduleDialog「下次运行时间」预览；
// - periodWindow 供运行对话框的手动时间窗快捷项（今天/昨天/本周/上周，周一起始）。
// 所有函数不依赖当前系统时间——now/after 由调用方注入，测试可复现。

import { formatDiaryDate } from "./diaryTemplate";

/** 参与时间计算的调度字段（TriggerSchedule 的子集，表单草稿也可直接传入） */
export interface ScheduleTimeSpec {
  triggerKind: "daily" | "weekly";
  /** 本地 "HH:MM" */
  timeOfDay: string;
  /** 仅 weekly：0=周一 … 6=周日 */
  weekday: number | null;
}

/** "HH:MM" → { hour, minute }；格式或范围非法返回 null */
export function parseTimeOfDay(time: string): { hour: number; minute: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(time);
  const hourText = match?.[1];
  const minuteText = match?.[2];
  if (hourText === undefined || minuteText === undefined) {
    return null;
  }
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (hour > 23 || minute > 59) {
    return null;
  }
  return { hour, minute };
}

/**
 * 计算严格晚于 after 的下一个触发时刻（本地时区，后端 next_slot 同款语义）。
 * - daily：每天 timeOfDay 触发一次；
 * - weekly：每周 weekday 的 timeOfDay 触发一次（weekday 0=周一 … 6=周日）。
 * 输入非法（时刻格式错 / weekly 缺 weekday / weekday 越界）返回 null。
 */
export function nextScheduleTime(spec: ScheduleTimeSpec, after: Date): Date | null {
  const time = parseTimeOfDay(spec.timeOfDay);
  if (time === null) {
    return null;
  }
  if (spec.triggerKind === "weekly") {
    const weekday = spec.weekday;
    if (weekday === null || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
      return null;
    }
    // JS getDay() 0=周日；换算为 0=周一 … 6=周日 与后端 weekday 对齐
    const todayIndex = (after.getDay() + 6) % 7;
    const dayDelta = (weekday - todayIndex + 7) % 7;
    const candidate = new Date(
      after.getFullYear(),
      after.getMonth(),
      after.getDate() + dayDelta,
      time.hour,
      time.minute,
    );
    if (candidate.getTime() > after.getTime()) {
      return candidate;
    }
    // 本周槽位已过：顺延到下周同一天
    return new Date(
      after.getFullYear(),
      after.getMonth(),
      after.getDate() + dayDelta + 7,
      time.hour,
      time.minute,
    );
  }
  const sameDay = new Date(
    after.getFullYear(),
    after.getMonth(),
    after.getDate(),
    time.hour,
    time.minute,
  );
  if (sameDay.getTime() > after.getTime()) {
    return sameDay;
  }
  return new Date(
    after.getFullYear(),
    after.getMonth(),
    after.getDate() + 1,
    time.hour,
    time.minute,
  );
}

/** 本地 Date → "YYYY-MM-DD HH:mm"（调度预览 / 触发记录槽位展示用） */
export function formatScheduleDateTime(date: Date): string {
  return `${formatDiaryDate(date)} ${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`;
}

/** weekday 数字 → 汉字（0=一 … 6=日）；越界返回 undefined */
const WEEKDAY_CHARS: readonly string[] = ["一", "二", "三", "四", "五", "六", "日"];

/** weekday 下拉选项（0=周一 … 6=周日；ScheduleDialog 表单与触发规则描述共用，避免漂移） */
export const WEEKDAY_OPTIONS: readonly { value: number; label: string }[] = WEEKDAY_CHARS.map(
  (char, index) => ({ value: index, label: `周${char}` }),
);

/** weekday 数字 → 中文短标签（0=周一 … 6=周日）；越界返回空串 */
export function formatWeekdayLabel(weekday: number): string {
  const char = WEEKDAY_CHARS[weekday];
  return char === undefined ? "" : `周${char}`;
}

/** 调度触发规则的一句话描述（列表行 / 表单摘要共用） */
export function describeScheduleTime(spec: ScheduleTimeSpec & { dayOffset?: number }): string {
  if (spec.triggerKind === "weekly") {
    const char = spec.weekday !== null ? WEEKDAY_CHARS[spec.weekday] : undefined;
    return `${char !== undefined ? `每周${char}` : "每周??"} ${spec.timeOfDay} · 归纳上一周`;
  }
  const offset = spec.dayOffset ?? -1;
  const offsetText =
    offset === 0
      ? "归纳当日"
      : offset === -1
        ? "归纳上一日"
        : offset < 0
          ? `归纳前 ${-offset} 日`
          : `目标日在触发日后 ${offset} 天`;
  return `每天 ${spec.timeOfDay} · ${offsetText}`;
}

/** 手动时间窗快捷项（运行对话框 collect-period 管道） */
export type PeriodWindowPreset = "today" | "yesterday" | "thisWeek" | "lastWeek";

/** 本地自然日的周一（0=周一基准），用于本周/上周窗口 */
function mondayOf(date: Date): Date {
  const dayIndex = (date.getDay() + 6) % 7;
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - dayIndex);
}

/**
 * 快捷时间窗（本地自然日，含头含尾，"YYYY-MM-DD"）：
 * - today / yesterday：单日窗口；
 * - thisWeek：本周一至本周日；lastWeek：上周一至上周日。
 */
export function periodWindow(
  preset: PeriodWindowPreset,
  now: Date,
): { windowStartDate: string; windowEndDate: string } {
  const dayMs = 86_400_000;
  if (preset === "today") {
    const text = formatDiaryDate(now);
    return { windowStartDate: text, windowEndDate: text };
  }
  if (preset === "yesterday") {
    const yesterday = new Date(now.getTime() - dayMs);
    const text = formatDiaryDate(yesterday);
    return { windowStartDate: text, windowEndDate: text };
  }
  const monday = mondayOf(now);
  const range =
    preset === "thisWeek"
      ? { start: monday, end: new Date(monday.getTime() + 6 * dayMs) }
      : {
          start: new Date(monday.getTime() - 7 * dayMs),
          end: new Date(monday.getTime() - dayMs),
        };
  return {
    windowStartDate: formatDiaryDate(range.start),
    windowEndDate: formatDiaryDate(range.end),
  };
}
