import {
  applyDiaryTemplate,
  formatDiaryDate,
  formatDiaryTime,
  formatDiaryWeekday,
  parseDiaryDate,
} from "./diaryTemplate";

// 日期构造全部走本地时区分量（new Date(y, m, d, ...)），断言与运行时区无关。

// formatDiaryDate：本地 YYYY-MM-DD，单位补零
if (formatDiaryDate(new Date(2026, 0, 5)) !== "2026-01-05") throw new Error("单月单日应补零为两位");
if (formatDiaryDate(new Date(2026, 11, 7)) !== "2026-12-07") throw new Error("年月日应按 YYYY-MM-DD 输出");
if (formatDiaryDate(new Date(2026, 8, 30)) !== "2026-09-30") throw new Error("九月应补零为 09");

// formatDiaryWeekday：星期日..星期六（按本地 getDay）
if (formatDiaryWeekday(new Date(2026, 11, 6)) !== "星期日") throw new Error("2026-12-06 应为星期日");
if (formatDiaryWeekday(new Date(2026, 11, 7)) !== "星期一") throw new Error("2026-12-07 应为星期一");
if (formatDiaryWeekday(new Date(2026, 11, 12)) !== "星期六") throw new Error("2026-12-12 应为星期六");

// formatDiaryTime：24 小时制 HH:mm，补零
if (formatDiaryTime(new Date(2026, 11, 7, 9, 5)) !== "09:05") throw new Error("时分应补零为两位");
if (formatDiaryTime(new Date(2026, 11, 7, 23, 59)) !== "23:59") throw new Error("23:59 应原样输出");
if (formatDiaryTime(new Date(2026, 11, 7, 0, 0)) !== "00:00") throw new Error("零点应输出 00:00");

// parseDiaryDate：合法日期按本地分量还原（round-trip），非法形态返回 null
const parsed = parseDiaryDate("2026-12-07");
if (parsed === null || formatDiaryDate(parsed) !== "2026-12-07") {
  throw new Error("合法日期应能 round-trip 还原");
}
if (parseDiaryDate("2026-13-40") !== null) throw new Error("月份越界应拒绝");
if (parseDiaryDate("2026-02-30") !== null) throw new Error("非真实日期应拒绝");
if (parseDiaryDate("abc") !== null) throw new Error("非日期串应拒绝");
if (parseDiaryDate("") !== null) throw new Error("空串应拒绝");
if (parseDiaryDate("2026/12/07") !== null) throw new Error("非连字符分隔应拒绝");
if (parseDiaryDate("2026-12-7") !== null) throw new Error("单位数日应拒绝");
if (parseDiaryDate("../escape") !== null) throw new Error("路径形态应拒绝");

// applyDiaryTemplate：三类占位符全部替换
const applied = applyDiaryTemplate(
  "# {{date}} {{weekday}}\n\n开始于 {{time}}",
  new Date(2026, 11, 7, 21, 8),
  new Date(2026, 11, 7, 8, 30),
);
if (applied !== "# 2026-12-07 星期一\n\n开始于 08:30") {
  throw new Error("date/weekday/time 占位符应全部替换（time 用 now 而非 date 的时分）");
}

// 重复出现全部替换
if (applyDiaryTemplate("{{date}} 又 {{date}}", new Date(2026, 11, 7)) !== "2026-12-07 又 2026-12-07") {
  throw new Error("重复占位符应全部替换");
}
if (applyDiaryTemplate("{{weekday}}{{weekday}}", new Date(2026, 11, 7)) !== "星期一星期一") {
  throw new Error("重复 weekday 应全部替换");
}

// 未知占位符原样保留
if (applyDiaryTemplate("{{mood}} {{weather}} {{date}}", new Date(2026, 11, 7)) !== "{{mood}} {{weather}} 2026-12-07") {
  throw new Error("未知占位符应原样保留");
}
// 相似形态不误替换：{{dates}}、{{ date }}、单花括号
if (applyDiaryTemplate("{{dates}} {{ date }} {date}", new Date(2026, 11, 7)) !== "{{dates}} {{ date }} {date}") {
  throw new Error("仅精确匹配 {{date}}，相似形态不得误替换");
}
// 空模板与无占位符模板原样返回
if (applyDiaryTemplate("", new Date(2026, 11, 7)) !== "") throw new Error("空模板应返回空串");
if (applyDiaryTemplate("无占位符正文", new Date(2026, 11, 7)) !== "无占位符正文") {
  throw new Error("无占位符模板应原样返回");
}
// now 缺省时 time 取当前时刻（只断言格式，不断言具体值）
if (!/^\d{2}:\d{2}$/.test(applyDiaryTemplate("{{time}}", new Date(2026, 11, 7)))) {
  throw new Error("now 缺省时 time 应输出 HH:mm 格式");
}

console.log("日记模板占位符替换测试通过");
