import { useCallback, useEffect, useMemo, useState } from "react";
import { useNoteCards, useTagStyle } from "../../hooks";
import { KIND_LABELS, KIND_OPTIONS } from "../../lib/constants";
import { formatDiaryDate } from "../../lib/diaryTemplate";
import {
  applyReviewFilter,
  collectReviewTags,
  DEFAULT_REVIEW_FILTER,
  describeReviewRange,
  isDefaultReviewFilter,
  loadReviewFilter,
  pickRandomIndex,
  REVIEW_PRESET_OPTIONS,
  resolveRangeDays,
  saveReviewFilter,
  type ReviewFilter,
  type ReviewRange,
  type ReviewRangePreset,
} from "../../lib/review";
import type { NoteGridItem, NoteKind } from "../../lib/types";
import { ArrowLeftIcon, ArrowRightIcon, PanelLeftIcon, RefreshIcon, ReviewIcon } from "../Icons";

/** 类型筛选下拉选项（全部 + 三种笔记类型），value → label 映射驱动受控 select */
const KIND_FILTER_OPTIONS: { value: NoteKind | "all"; label: string }[] = [
  { value: "all", label: "全部类型" },
  ...KIND_OPTIONS,
];

const KIND_VALUE_SET = new Map<string, NoteKind | "all">(
  KIND_FILTER_OPTIONS.map((option) => [option.value, option.value]),
);

const PRESET_VALUE_SET = new Map<string, ReviewRangePreset>(
  REVIEW_PRESET_OPTIONS.map((option) => [option.value, option.value]),
);

interface ReviewViewProps {
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  /** 点击卡片进入笔记编辑：App 层 requestAction({ type: "select", id }) 接线（镜像 diary→notes 链路） */
  onOpenNote: (id: string) => void;
}

/**
 * 回顾视图（flomo 每日回顾形态）：按创建时间范围 + 标签 + 类型筛选旧笔记卡片，
 * 一屏一张随机/顺序翻看，点击卡片进入该笔记编辑。
 * 筛选条件持久化 localStorage（qynote.review.filter），重进视图保留；
 * 纯函数逻辑（区间解析 / 过滤 / 随机）在 src/lib/review.ts，本组件只做状态与呈现。
 */
export function ReviewView({ isFocusMode, onToggleFocusMode, onOpenNote }: ReviewViewProps): JSX.Element {
  const { getTagPillProps } = useTagStyle();
  const cardsQuery = useNoteCards();
  /** 全量卡片集：过滤数据源 + 标签选项来源（kind=all 全集，避免先选标签后被 kind 收缩） */
  const allCards = useMemo(() => cardsQuery.data ?? [], [cardsQuery.data]);

  const [filter, setFilter] = useState<ReviewFilter>(() => loadReviewFilter(window.localStorage));

  // 筛选条件持久化：变化即写盘（本地存储不可用时静默跳过）
  useEffect(() => {
    saveReviewFilter(window.localStorage, filter);
  }, [filter]);

  /** 档位语义相对今天滚动；视图每次挂载取一次（长时间驻留跨天需重进视图刷新） */
  const today = useMemo(() => new Date(), []);

  const filtered = useMemo(
    () => applyReviewFilter(allCards, filter, today),
    [allCards, filter, today],
  );
  const tagOptions = useMemo(() => collectReviewTags(allCards), [allCards]);

  // 结果集变化（筛选调整 / 数据刷新）→ 游标复位并随机起点（PRD：默认随机起点、变化时复位）
  const [cursor, setCursor] = useState(0);
  useEffect(() => {
    if (filtered.length === 0) {
      setCursor(0);
      return;
    }
    setCursor(pickRandomIndex(filtered.length, -1));
  }, [filtered]);

  // 渲染期兜底：结果集收缩的同一帧内游标可能越界，钳制到合法区间（effect 随后复位）
  const safeCursor = filtered.length === 0 ? 0 : Math.min(cursor, filtered.length - 1);
  const current: NoteGridItem | null = filtered.length === 0 ? null : filtered[safeCursor] ?? null;

  const updateFilter = useCallback((patch: Partial<ReviewFilter>) => {
    setFilter((prev) => ({ ...prev, ...patch }));
  }, []);

  const setRange = useCallback(
    (range: ReviewRange) => updateFilter({ range }),
    [updateFilter],
  );

  const handlePresetChange = useCallback(
    (value: string) => {
      if (value === "custom") {
        setRange({ type: "custom", start: "", end: "" });
        return;
      }
      const preset = PRESET_VALUE_SET.get(value);
      if (preset !== undefined) {
        setRange({ type: "preset", preset });
      }
    },
    [setRange],
  );

  /** 自定义起止：保持另一端不变；起止倒置由 resolveRangeDays 自动交换 */
  const handleCustomDateChange = useCallback(
    (field: "start" | "end", value: string) => {
      const base = filter.range.type === "custom" ? filter.range : { start: "", end: "" };
      setRange({ type: "custom", start: field === "start" ? value : base.start, end: field === "end" ? value : base.end });
    },
    [filter.range, setRange],
  );

  const handleKindChange = useCallback(
    (value: string) => {
      const kind = KIND_VALUE_SET.get(value);
      if (kind !== undefined) {
        updateFilter({ kind });
      }
    },
    [updateFilter],
  );

  const toggleTag = useCallback((tag: string) => {
    setFilter((prev) => ({
      ...prev,
      tags: prev.tags.includes(tag) ? prev.tags.filter((item) => item !== tag) : [...prev.tags, tag],
    }));
  }, []);

  const resetFilters = useCallback(() => {
    setFilter(DEFAULT_REVIEW_FILTER);
  }, []);

  const goPrev = useCallback(() => {
    setCursor((prev) => Math.max(0, prev - 1));
  }, []);

  const goNext = useCallback(() => {
    setCursor((prev) => prev + 1);
  }, []);

  /** 随机换一张：排除当前卡（含随机起点），从不重复连续两张 */
  const handleRandom = useCallback(() => {
    const count = filtered.length;
    if (count === 0) return;
    setCursor((prev) => pickRandomIndex(count, Math.min(prev, count - 1)));
  }, [filtered.length]);

  // 上/下到头禁用（PRD 二选一选定禁用式）；随机在单张结果时禁用
  const prevDisabled = filtered.length === 0 || safeCursor <= 0;
  const nextDisabled = filtered.length === 0 || safeCursor >= filtered.length - 1;
  const randomDisabled = filtered.length <= 1;

  // 自定义起止尚未选全 / 含非法日期：区间无法解析，按无结果提示
  const customInvalid =
    filter.range.type === "custom" && resolveRangeDays(filter.range, today) === null;

  const rangeSummary = describeReviewRange(filter.range);
  const filterSummary = `${rangeSummary} · ${filter.kind === "all" ? "全部类型" : KIND_LABELS[filter.kind]} · ${
    filter.tags.length > 0 ? `标签 ${filter.tags.join(" / ")}` : "全部标签"
  }`;

  const openCurrent = useCallback(() => {
    if (current !== null) {
      onOpenNote(current.id);
    }
  }, [current, onOpenNote]);

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* 顶栏：折叠导航 + 标题 + 筛选摘要（与日记视图同构） */}
      <header className="z-20 flex h-12 shrink-0 items-center gap-1.5 border-b border-border-subtle bg-canvas px-4">
        <button
          type="button"
          onClick={onToggleFocusMode}
          title={isFocusMode ? "展开侧栏" : "收起侧栏"}
          aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
          className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <PanelLeftIcon size={16} />
        </button>
        <ReviewIcon size={16} className="shrink-0 text-accent" />
        <h2 className="shrink-0 text-sm font-semibold text-fg">回顾</h2>
        <span className="ml-auto min-w-0 truncate text-xs text-fg-muted" title={filterSummary}>
          {filterSummary}
        </span>
      </header>

      {/* 筛选栏：范围档位 / 自定义起止 + 类型 */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-border-subtle bg-list/40 px-4 py-2">
        <label htmlFor="review-range-select" className="shrink-0 text-xs text-fg-muted">
          时间范围
        </label>
        <select
          id="review-range-select"
          value={filter.range.type === "preset" ? filter.range.preset : "custom"}
          onChange={(event) => handlePresetChange(event.target.value)}
          className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
        >
          {REVIEW_PRESET_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
          <option value="custom">自定义起止</option>
        </select>
        {filter.range.type === "custom" ? (
          <span className="flex shrink-0 items-center gap-1.5">
            <input
              type="date"
              value={filter.range.start}
              onChange={(event) => handleCustomDateChange("start", event.target.value)}
              aria-label="起始日期"
              className={`rounded-md border bg-elevated px-2 py-1 text-xs text-fg focus:outline-none ${
                customInvalid && filter.range.start === "" ? "border-danger/50" : "border-border"
              }`}
            />
            <span aria-hidden="true" className="text-xs text-fg-muted">
              ~
            </span>
            <input
              type="date"
              value={filter.range.end}
              onChange={(event) => handleCustomDateChange("end", event.target.value)}
              aria-label="截止日期"
              className={`rounded-md border bg-elevated px-2 py-1 text-xs text-fg focus:outline-none ${
                customInvalid && filter.range.end === "" ? "border-danger/50" : "border-border"
              }`}
            />
            {customInvalid ? (
              <span className="text-xs text-danger" role="alert">
                请选择完整的起止日期
              </span>
            ) : null}
          </span>
        ) : null}
        <label htmlFor="review-kind-select" className="ml-2 shrink-0 text-xs text-fg-muted">
          类型
        </label>
        <select
          id="review-kind-select"
          value={filter.kind}
          onChange={(event) => handleKindChange(event.target.value)}
          className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
        >
          {KIND_FILTER_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={resetFilters}
          disabled={isDefaultReviewFilter(filter)}
          className="shrink-0 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
        >
          重置
        </button>
      </div>

      {/* 标签多选 chips：选项 = 全量卡片集 tags 去重；选中任一即要求卡片含该标签（OR） */}
      {tagOptions.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-border-subtle px-4 py-2">
          <span className="mr-0.5 shrink-0 text-xs text-fg-muted">标签</span>
          {tagOptions.map((tag) => {
            const active = filter.tags.includes(tag);
            const pill = getTagPillProps(tag, { active, interactive: true });
            return (
              <button
                key={tag}
                type="button"
                onClick={() => toggleTag(tag)}
                aria-pressed={active}
                title={active ? `取消筛选标签「${tag}」` : `筛选含标签「${tag}」的卡片`}
                style={pill.style}
                className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${pill.className}`}
              >
                #{tag}
              </button>
            );
          })}
          {filter.tags.length > 0 ? (
            <button
              type="button"
              onClick={() => updateFilter({ tags: [] })}
              className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              清除标签筛选
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 卡片舞台 / 空态 */}
      {cardsQuery.isLoading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-fg-muted" role="status">
          正在读取笔记卡片…
        </div>
      ) : current === null ? (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <div className="-mt-24 max-w-sm px-6 text-center">
            <ReviewIcon size={28} className="mx-auto text-fg-muted" aria-hidden="true" />
            {allCards.length === 0 ? (
              <>
                <p className="mt-3 text-sm font-medium text-fg">还没有笔记卡片</p>
                <p className="mt-1 text-xs leading-relaxed text-fg-muted">
                  先在「全部」或「卡片」视图中创建笔记，再回到这里翻看旧卡片。
                </p>
              </>
            ) : (
              <>
                <p className="mt-3 text-sm font-medium text-fg">当前筛选没有符合条件的卡片</p>
                <p className="mt-1 text-xs leading-relaxed text-fg-muted">
                  试试放宽时间范围、减少标签或切换类型。
                </p>
                <button
                  type="button"
                  onClick={resetFilters}
                  className="mt-3 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
                >
                  重置筛选条件
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="flex min-h-0 flex-1 items-center justify-center px-4 py-4 sm:px-8">
            <div
              role="button"
              tabIndex={0}
              onClick={openCurrent}
              onKeyDown={(event) => {
                if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                  event.preventDefault();
                  openCurrent();
                }
              }}
              aria-label={`打开笔记「${current.title}」`}
              title="点击卡片打开笔记编辑"
              className="flex max-h-full w-full max-w-2xl cursor-pointer flex-col overflow-y-auto rounded-xl border border-border bg-elevated p-5 text-left shadow-sm transition-[border-color,box-shadow] duration-150 hover:border-accent/50 hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent sm:p-6"
            >
              <div className="flex shrink-0 items-center justify-between gap-2">
                <span
                  role="img"
                  aria-label={KIND_LABELS[current.kind]}
                  title={KIND_LABELS[current.kind]}
                  className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-medium ${
                    current.kind === "card"
                      ? "bg-card-soft text-card"
                      : current.kind === "table"
                        ? "bg-table-soft text-table"
                        : "bg-long-soft text-long"
                  }`}
                >
                  {KIND_LABELS[current.kind]}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-fg-muted">
                  {formatDiaryDate(new Date(current.createdAt))} 创建
                </span>
              </div>
              <h3 className="mt-3 break-words text-lg font-semibold leading-snug text-fg sm:text-xl" title={current.title}>
                {current.title}
              </h3>
              {current.excerpt !== "" ? (
                <p className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-fg-secondary line-clamp-6">
                  {current.excerpt}
                </p>
              ) : (
                <p className="mt-3 text-sm italic text-fg-muted">（无正文摘录）</p>
              )}
              {current.tags.length > 0 ? (
                <div className="mt-4 flex flex-wrap gap-1.5">
                  {current.tags.map((tag) => {
                    const pill = getTagPillProps(tag);
                    return (
                      <span
                        key={tag}
                        style={pill.style}
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${pill.className}`}
                      >
                        #{tag}
                      </span>
                    );
                  })}
                </div>
              ) : null}
              <p className="mt-4 shrink-0 text-[11px] text-fg-muted">点击卡片打开笔记编辑</p>
            </div>
          </div>

          {/* 底部控制条：上一张 · 第 x/N · 下一张 · 随机换一张 */}
          <div className="flex shrink-0 items-center justify-center gap-2 border-t border-border-subtle bg-canvas px-4 py-2.5">
            <button
              type="button"
              onClick={goPrev}
              disabled={prevDisabled}
              aria-label="上一张"
              title="上一张"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ArrowLeftIcon size={13} />
              <span>上一张</span>
            </button>
            <span
              className="min-w-[6rem] text-center text-xs tabular-nums text-fg-muted"
              aria-live="polite"
            >
              第 {safeCursor + 1} / {filtered.length} 张
            </span>
            <button
              type="button"
              onClick={goNext}
              disabled={nextDisabled}
              aria-label="下一张"
              title="下一张"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span>下一张</span>
              <ArrowRightIcon size={13} />
            </button>
            <button
              type="button"
              onClick={handleRandom}
              disabled={randomDisabled}
              aria-label="随机换一张"
              title="随机换一张（不会连续重复）"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
            >
              <RefreshIcon size={13} />
              <span>随机换一张</span>
            </button>
          </div>
        </>
      )}
    </section>
  );
}
