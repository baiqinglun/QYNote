import {
  describeScheduleTime,
  formatScheduleDateTime,
  formatWeekdayLabel,
  nextScheduleTime,
  parseTimeOfDay,
  periodWindow,
} from "./scheduleTime";

// 日期构造全部走本地时区分量（new Date(y, m, d, ...)），断言与运行时区无关。

// parseTimeOfDay：合法 "HH:MM" 还原；越界/形态非法拒绝
if (parseTimeOfDay("09:05") === null || parseTimeOfDay("09:05")!.hour !== 9) {
  throw new Error("09:05 应解析出 hour=9");
}
if (parseTimeOfDay("23:59") === null || parseTimeOfDay("23:59")!.minute !== 59) {
  throw new Error("23:59 应为合法上界");
}
if (parseTimeOfDay("24:00") !== null) throw new Error("24 点应拒绝");
if (parseTimeOfDay("09:60") !== null) throw new Error("60 分应拒绝");
if (parseTimeOfDay("9:05") !== null) throw new Error("单位数时应拒绝");
if (parseTimeOfDay("") !== null) throw new Error("空串应拒绝");
if (parseTimeOfDay("abc") !== null) throw new Error("非时刻串应拒绝");

// nextScheduleTime（daily）：当日时刻未到 → 当日；已过 → 明日（跨月/跨年边界）
const base = new Date(2026, 11, 7, 8, 0);
const daily = { triggerKind: "daily" as const, timeOfDay: "09:00", weekday: null };
const dailyNext = nextScheduleTime(daily, base);
if (dailyNext === null || formatScheduleDateTime(dailyNext) !== "2026-12-07 09:00") {
  throw new Error("daily 时刻未到应返回当日 09:00");
}
const dailyAfter = new Date(2026, 11, 7, 9, 0);
const dailyTomorrow = nextScheduleTime(daily, dailyAfter);
if (dailyTomorrow === null || formatScheduleDateTime(dailyTomorrow) !== "2026-12-08 09:00") {
  throw new Error("daily 时刻恰等到应严格顺延到次日");
}
const monthEnd = new Date(2026, 11, 31, 10, 0);
const dailyNewYear = nextScheduleTime(daily, monthEnd);
if (dailyNewYear === null || formatScheduleDateTime(dailyNewYear) !== "2027-01-01 09:00") {
  throw new Error("daily 跨年应进位到 2027-01-01");
}

// nextScheduleTime（daily）：恰好等于槽位不算「晚于」，应取下一槽
const exactSlot = new Date(2026, 11, 7, 9, 0);
const dailyExact = nextScheduleTime(daily, exactSlot);
if (dailyExact === null || formatScheduleDateTime(dailyExact) !== "2026-12-08 09:00") {
  throw new Error("after 恰为槽位时应顺延一天（严格晚于）");
}

// nextScheduleTime（weekly）：0=周一基准；本周未来 → 本周；已过 → 下周
const weeklyFri = { triggerKind: "weekly" as const, timeOfDay: "18:00", weekday: 4 };
// 2026-12-07 为周一
const weeklyThisWeek = nextScheduleTime(weeklyFri, new Date(2026, 11, 7, 8, 0));
if (weeklyThisWeek === null || formatScheduleDateTime(weeklyThisWeek) !== "2026-12-11 18:00") {
  throw new Error("周一上午预览周五 18:00 应得本周五 2026-12-11");
}
const weeklyPast = nextScheduleTime(weeklyFri, new Date(2026, 11, 11, 18, 0));
if (weeklyPast === null || formatScheduleDateTime(weeklyPast) !== "2026-12-18 18:00") {
  throw new Error("周五 18:00 整等应顺延到下周五");
}
const weeklySunday = nextScheduleTime(weeklyFri, new Date(2026, 11, 13, 20, 0));
if (weeklySunday === null || formatScheduleDateTime(weeklySunday) !== "2026-12-18 18:00") {
  throw new Error("周日晚上应跳到下周五（跨周边界）");
}
// 当天且时刻未到 → 今天
const weeklyToday = nextScheduleTime(weeklyFri, new Date(2026, 11, 11, 9, 0));
if (weeklyToday === null || formatScheduleDateTime(weeklyToday) !== "2026-12-11 18:00") {
  throw new Error("周五上午应返回当日 18:00");
}
// 周日（weekday=6）当天时刻未到
const weeklySundaySlot = { triggerKind: "weekly" as const, timeOfDay: "22:00", weekday: 6 };
const weeklySunToday = nextScheduleTime(weeklySundaySlot, new Date(2026, 11, 13, 8, 0));
if (weeklySunToday === null || formatScheduleDateTime(weeklySunToday) !== "2026-12-13 22:00") {
  throw new Error("周日上午应返回当日 22:00");
}

// nextScheduleTime：非法输入拒绝
if (nextScheduleTime({ triggerKind: "daily", timeOfDay: "99:00", weekday: null }, base) !== null) {
  throw new Error("非法时刻应返回 null");
}
if (nextScheduleTime({ triggerKind: "weekly", timeOfDay: "09:00", weekday: null }, base) !== null) {
  throw new Error("weekly 缺 weekday 应返回 null");
}
if (nextScheduleTime({ triggerKind: "weekly", timeOfDay: "09:00", weekday: 7 }, base) !== null) {
  throw new Error("weekday=7 越界应返回 null");
}

// formatScheduleDateTime / formatWeekdayLabel
if (formatScheduleDateTime(new Date(2026, 0, 3, 7, 5)) !== "2026-01-03 07:05") {
  throw new Error("日期时间应补零为 YYYY-MM-DD HH:mm");
}
if (formatWeekdayLabel(0) !== "周一" || formatWeekdayLabel(6) !== "周日") {
  throw new Error("weekday 标签应按 0=周一..6=周日");
}
if (formatWeekdayLabel(9) !== "") throw new Error("weekday 越界应返回空串");

// describeScheduleTime
if (describeScheduleTime({ triggerKind: "daily", timeOfDay: "09:00", weekday: null, dayOffset: -1 }) !== "每天 09:00 · 归纳上一日") {
  throw new Error("daily 默认偏移 -1 应描述为归纳上一日");
}
if (describeScheduleTime({ triggerKind: "daily", timeOfDay: "09:00", weekday: null, dayOffset: -3 }) !== "每天 09:00 · 归纳前 3 日") {
  throw new Error("daily 偏移 -3 应描述为归纳前 3 日");
}
if (describeScheduleTime({ triggerKind: "daily", timeOfDay: "21:30", weekday: null, dayOffset: 0 }) !== "每天 21:30 · 归纳当日") {
  throw new Error("daily 偏移 0 应描述为归纳当日");
}
if (describeScheduleTime({ triggerKind: "weekly", timeOfDay: "18:00", weekday: 4 }) !== "每周五 18:00 · 归纳上一周") {
  throw new Error("weekly 应描述为每周五 18:00 · 归纳上一周");
}

// periodWindow：今天/昨天/本周/上周（周一为一周起点；2026-12-07 为周一）
const now = new Date(2026, 11, 9, 10, 30); // 周三
if (JSON.stringify(periodWindow("today", now)) !== JSON.stringify({ windowStartDate: "2026-12-09", windowEndDate: "2026-12-09" })) {
  throw new Error("today 应为单日窗口 2026-12-09");
}
if (JSON.stringify(periodWindow("yesterday", now)) !== JSON.stringify({ windowStartDate: "2026-12-08", windowEndDate: "2026-12-08" })) {
  throw new Error("yesterday 应为单日窗口 2026-12-08");
}
if (JSON.stringify(periodWindow("thisWeek", now)) !== JSON.stringify({ windowStartDate: "2026-12-07", windowEndDate: "2026-12-13" })) {
  throw new Error("thisWeek 应为本周一至本周日 2026-12-07..13");
}
if (JSON.stringify(periodWindow("lastWeek", now)) !== JSON.stringify({ windowStartDate: "2026-11-30", windowEndDate: "2026-12-06" })) {
  throw new Error("lastWeek 应为上周一至上周日 2026-11-30..12-06");
}
// 周日取上周窗口不跨错周（2026-12-13 为周日）
const sunday = new Date(2026, 11, 13);
if (JSON.stringify(periodWindow("lastWeek", sunday)) !== JSON.stringify({ windowStartDate: "2026-11-30", windowEndDate: "2026-12-06" })) {
  throw new Error("周日看 lastWeek 仍应为刚结束的上一周");
}

console.log("定时调度时间计算测试通过");
