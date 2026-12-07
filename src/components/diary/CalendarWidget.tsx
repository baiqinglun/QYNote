import { useMemo, useState } from "react";
import { CalendarIcon, ChevronDownIcon, ChevronRightIcon } from "../Icons";
import { formatDiaryDate } from "../../lib/diaryTemplate";
import { pickPriorityTodoType, todoTypeColor } from "../../lib/todoColors";
import type { TodoItem, TodoType } from "../../lib/types";

/** 折叠状态本地记忆键（不入库，前端持久化即可，PRD FR2） */
const CALENDAR_EXPANDED_STORAGE_KEY = "qynote.diary.calendarExpanded";

/** 周一起始的星期表头（一..日） */
const WEEKDAY_HEADERS: readonly string[] = ["一", "二", "三", "四", "五", "六", "日"];

/** 读取折叠状态；无记录或 localStorage 不可用时默认展开 */
function readExpanded(): boolean {
  try {
    const raw = window.localStorage.getItem(CALENDAR_EXPANDED_STORAGE_KEY);
    return raw === null ? true : raw === "1";
  } catch {
    return true;
  }
}

function writeExpanded(expanded: boolean): void {
  try {
    window.localStorage.setItem(CALENDAR_EXPANDED_STORAGE_KEY, expanded ? "1" : "0");
  } catch {
    // 持久化失败仅影响记忆，不阻断交互
  }
}

interface CalendarCell {
  dateStr: string;
  day: number;
  isToday: boolean;
  hasEntry: boolean;
  /** 该日待办条数（无待办为 0） */
  todoCount: number;
  /** 待办色块颜色：该日未完成待办按象限序取最高优先级类型；全部完成回退取首项类型 */
  todoType: TodoType | null;
  /** 该日待办是否全部完成（色块降透明度显示） */
  allTodosDone: boolean;
}

interface CalendarWidgetProps {
  /** 有日记的日期集合（diary_list 派生；键为 YYYY-MM-DD） */
  entries: Map<string, true>;
  /** 点击日期：切换到日记视图并定位该日期（无则进入新建态） */
  onSelectDate: (date: string) => void;
  /** 该日待办列表（键 YYYY-MM-DD，NavigationRail 由 todos 查询派生）；缺省不显示待办色块 */
  todosByDate?: Map<string, TodoItem[]>;
}

/** 导航栏左下角紧凑月历：周一起始、今日高亮、有日记日期标记点、待办小色块、翻月与折叠记忆。 */
export function CalendarWidget({ entries, onSelectDate, todosByDate }: CalendarWidgetProps): JSX.Element {
  const today = new Date();
  const [cursor, setCursor] = useState<{ year: number; month: number }>(() => ({
    year: today.getFullYear(),
    month: today.getMonth(),
  }));
  const [expanded, setExpanded] = useState<boolean>(readExpanded);
  const todayStr = formatDiaryDate(today);

  /** 当月网格：周一起始，前导空位补 null 占位（noUncheckedIndexedAccess 用 index 访问） */
  const cells = useMemo<(CalendarCell | null)[]>(() => {
    const firstWeekday = (new Date(cursor.year, cursor.month, 1).getDay() + 6) % 7;
    const dayCount = new Date(cursor.year, cursor.month + 1, 0).getDate();
    const list: (CalendarCell | null)[] = [];
    for (let index = 0; index < firstWeekday; index += 1) {
      list.push(null);
    }
    for (let day = 1; day <= dayCount; day += 1) {
      const dateStr = formatDiaryDate(new Date(cursor.year, cursor.month, day));
      const dayTodos = todosByDate?.get(dateStr) ?? [];
      const openTypes = dayTodos.filter((todo) => !todo.done).map((todo) => todo.type);
      const todoType =
        pickPriorityTodoType(openTypes) ??
        pickPriorityTodoType(dayTodos.map((todo) => todo.type));
      list.push({
        dateStr,
        day,
        isToday: dateStr === todayStr,
        hasEntry: entries.has(dateStr),
        todoCount: dayTodos.length,
        todoType,
        allTodosDone: dayTodos.length > 0 && dayTodos.every((todo) => todo.done),
      });
    }
    return list;
  }, [cursor, entries, todosByDate, todayStr]);

  const shiftMonth = (delta: number) => {
    setCursor((prev) => {
      const shifted = new Date(prev.year, prev.month + delta, 1);
      return { year: shifted.getFullYear(), month: shifted.getMonth() };
    });
  };

  const toggleExpanded = () => {
    setExpanded((prev) => {
      writeExpanded(!prev);
      return !prev;
    });
  };

  return (
    <div className="border-t border-border-subtle px-2.5 py-2">
      {/* 标题行：展开时为 翻月‹ + 月份 + 翻月› + 收起；折叠时为「日历」+ 展开箭头 */}
      <div className="flex items-center gap-1">
        {expanded ? (
          <>
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              title="上个月"
              aria-label="上个月"
              className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <ChevronRightIcon size={12} className="rotate-180" />
            </button>
            <span
              className="min-w-0 flex-1 truncate text-center text-xs font-medium text-fg-secondary"
              title={`${cursor.year}年${cursor.month + 1}月`}
            >
              {cursor.year}年{cursor.month + 1}月
            </span>
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              title="下个月"
              aria-label="下个月"
              className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <ChevronRightIcon size={12} />
            </button>
            <button
              type="button"
              onClick={toggleExpanded}
              title="收起日历"
              aria-label="收起日历"
              aria-expanded={expanded}
              className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <ChevronDownIcon size={12} />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={toggleExpanded}
            title="展开日历"
            aria-label="展开日历"
            aria-expanded={expanded}
            className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <CalendarIcon size={13} />
            <span>日历</span>
            <ChevronRightIcon size={12} className="ml-auto" />
          </button>
        )}
      </div>

      {expanded ? (
        <>
          <div className="mt-1.5 grid grid-cols-7 text-center text-[10px] leading-none text-fg-muted">
            {WEEKDAY_HEADERS.map((label) => (
              <span key={label} className="py-1" aria-hidden="true">
                {label}
              </span>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-y-0.5 text-center text-[11px]">
            {cells.map((cell, index) =>
              cell === null ? (
                <span key={`blank-${index}`} aria-hidden="true" />
              ) : (
                <button
                  key={cell.dateStr}
                  type="button"
                  onClick={() => onSelectDate(cell.dateStr)}
                  title={
                    `${cell.dateStr}${cell.hasEntry ? "（有日记）" : ""}` +
                    `${cell.todoCount > 0 ? `，${cell.todoCount} 项待办` : ""}`
                  }
                  aria-label={`${cell.dateStr}${cell.hasEntry ? "（有日记）" : ""}${
                    cell.todoCount > 0 ? `，${cell.todoCount} 项待办` : ""
                  }${cell.isToday ? "，今天" : ""}`}
                  aria-current={cell.isToday ? "date" : undefined}
                  className={`relative mx-auto flex h-6 w-6 items-center justify-center rounded-full transition-colors ${
                    cell.isToday
                      ? "bg-accent-soft font-medium text-accent ring-1 ring-accent"
                      : "text-fg-secondary hover:bg-hover hover:text-fg"
                  }`}
                >
                  {cell.day}
                  {cell.hasEntry || cell.todoCount > 0 ? (
                    /* 标记行：日记点与待办色块并排在数字下方（bottom-[2px] 保证整体留在圆形格内，互不重叠） */
                    <span
                      aria-hidden="true"
                      className="absolute bottom-[2px] left-1/2 flex -translate-x-1/2 items-center gap-[2px]"
                    >
                      {cell.hasEntry ? (
                        <span
                          className={`h-1 w-1 rounded-full ${
                            cell.isToday ? "bg-accent" : "bg-accent/80"
                          }`}
                        />
                      ) : null}
                      {cell.todoType !== null ? (
                        <span
                          className={`h-1.5 w-1.5 rounded-[1px] ${todoTypeColor(cell.todoType)} ${
                            cell.allTodosDone ? "opacity-50" : ""
                          }`}
                        />
                      ) : null}
                      {cell.todoCount > 1 ? (
                        <span className="text-[8px] leading-none tabular-nums text-fg-muted">
                          {cell.todoCount}
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </button>
              ),
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
