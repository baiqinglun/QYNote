// 日记模板占位符替换（纯前端，design.md §3.2）：
// {{date}} → YYYY-MM-DD（套用目标日期）、{{weekday}} → 星期日..星期六（中文）、
// {{time}} → HH:mm（创建时刻，本地时区）。未知占位符原样保留，重复出现全部替换。

/** 星期中文显示名（getDay() 0=星期日） */
const WEEKDAY_LABELS: readonly string[] = [
  "星期日",
  "星期一",
  "星期二",
  "星期三",
  "星期四",
  "星期五",
  "星期六",
];

function padTwo(value: number): string {
  return String(value).padStart(2, "0");
}

/** 本地日期 → `YYYY-MM-DD`（日记文件名 / 日历定位共用同一格式） */
export function formatDiaryDate(date: Date): string {
  const year = date.getFullYear();
  const month = padTwo(date.getMonth() + 1);
  const day = padTwo(date.getDate());
  return `${year}-${month}-${day}`;
}

/** `YYYY-MM-DD` → 本地 Date（按日历分量构造，避免 UTC 解析偏移）；非法返回 null */
export function parseDiaryDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const yearText = match?.[1];
  const monthText = match?.[2];
  const dayText = match?.[3];
  if (yearText === undefined || monthText === undefined || dayText === undefined) {
    return null;
  }
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (year === 0 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const date = new Date(year, month - 1, day);
  // 构造回读校验（2 月 30 日等非真实日期会被 Date 进位到下个月）
  if (
    date.getFullYear() !== year ||
    date.getMonth() + 1 !== month ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

/** 本地日期 → 中文星期（星期日..星期六） */
export function formatDiaryWeekday(date: Date): string {
  const label = WEEKDAY_LABELS[date.getDay()];
  return label ?? "";
}

/** 本地时刻 → `HH:mm`（24 小时制） */
export function formatDiaryTime(moment: Date): string {
  const hours = padTwo(moment.getHours());
  const minutes = padTwo(moment.getMinutes());
  return `${hours}:${minutes}`;
}

/**
 * 套用日记模板：替换全部 `{{date}}` / `{{weekday}}` / `{{time}}` 占位符。
 * `date` 为日记所属日期（date/weekday 的来源）；`now` 为替换时刻（缺省取当前时间，
 * 仅 time 占位符使用，测试注入用）。未知占位符（如 `{{mood}}`）原样保留。
 */
export function applyDiaryTemplate(template: string, date: Date, now?: Date): string {
  const moment = now ?? new Date();
  return template
    .replace(/\{\{date\}\}/g, formatDiaryDate(date))
    .replace(/\{\{weekday\}\}/g, formatDiaryWeekday(date))
    .replace(/\{\{time\}\}/g, formatDiaryTime(moment));
}
