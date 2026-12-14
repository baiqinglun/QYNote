import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatFullLocalTime } from "../lib/format";
import type { KindFilter, WorkspaceSection } from "../lib/constants";
import type { SavedFilter } from "../lib/noteFilters";
import type { NoteKind, SyncProgressEvent, TodoItem } from "../lib/types";
import { useDiaryList } from "../hooks/useDiary";
import { useTodos } from "../hooks/useTodos";
import { useSyncNow, useSyncProgress, useSyncStatus } from "../hooks/useSync";
import type { ThemeMode } from "../hooks/useTheme";
import { CalendarWidget } from "./diary/CalendarWidget";
import {
  BrandMark,
  CardIcon,
  CanvasIcon,
  ChevronDownIcon,
  CopyIcon,
  DiagramIcon,
  DiaryIcon,
  DrawioIcon,
  DocumentIcon,
  EditIcon,
  FilterIcon,
  FolderIcon,
  LayoutGridIcon,
  MoonIcon,
  PipelineIcon,
  PlusIcon,
  RefreshIcon,
  ReviewIcon,
  SettingsIcon,
  SketchIcon,
  SparklesIcon,
  SunIcon,
  TableIcon,
  TagIcon,
  TodoIcon,
  TrashIcon,
  UploadIcon,
} from "./Icons";

export interface LibraryCounts {
  total: number;
  card: number;
  long: number;
  table: number;
  draft: number;
  archived: number;
}

interface NavigationRailProps {
  activeSection: WorkspaceSection;
  onSelectSection: (section: WorkspaceSection) => void;
  kindFilter: KindFilter;
  onKindFilter: (filter: KindFilter) => void;
  counts: LibraryCounts;
  resourceCount: number;
  templatesCount: number;
  tagsCount: number;
  pipelinesCount: number;
  canvasesCount: number;
  flowchartsCount: number;
  sketchesCount: number;
  drawiosCount: number;
  /** 是否渲染底部日历（桌面 rail 专用，移动端 CompactDialog 不放，v1） */
  showCalendar: boolean;
  /** 日历点击日期：切换到日记视图并定位该日期（无则进入新建态） */
  onDiaryDateSelect: (date: string) => void;
  onCreateCanvas: () => void;
  savedFilters: SavedFilter[];
  activeFilterId: string | null;
  onSelectFilter: (id: string) => void;
  onCreateFilter: () => void;
  onEditFilter: (filter: SavedFilter) => void;
  onDeleteFilter: (filter: SavedFilter) => void;
  onCreateNote: (kind: NoteKind) => void;
  onCreateFlowchart: () => void;
  onCreateSketch: () => void;
  onCreateDrawio: () => void;
  /** 打开模板选择对话框（「+」菜单「从模板新建…」入口） */
  onOpenTemplates: () => void;
  onOpenImport: (mode: "card" | "long" | "auto") => void;
  /** 打开流程管道执行对话框（「↑导入」菜单「流程管道…」入口） */
  onOpenPipeline: () => void;
  isCreating: boolean;
  theme: ThemeMode;
  aiPanelOpen: boolean;
  onToggleAiPanel: () => void;
  onToggleTheme: () => void;
  onConfigureSync: () => void;
  onSyncError: (message: string) => void;
  onShowSettings: () => void;
  onGoHome: () => void;
}

interface NavItemProps {
  active: boolean;
  label: string;
  /** 计数仅在激活项显示，避免常驻数字堆叠。 */
  count?: number;
  title?: string;
  icon: JSX.Element;
  onClick: () => void;
  onCreate?: () => void;
}

function NavItem({ active, label, count, title, icon, onClick, onCreate }: NavItemProps): JSX.Element {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const dismiss = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenu(null); triggerRef.current?.focus(); } };
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", escape, true);
    return () => { window.removeEventListener("pointerdown", dismiss); window.removeEventListener("keydown", escape, true); };
  }, [menu]);
  return (
    <>
    <button
      ref={triggerRef}
      type="button"
      onClick={onClick}
      onContextMenu={onCreate ? (event) => {
        event.preventDefault();
        const bounds = event.currentTarget.getBoundingClientRect();
        const x = event.clientX || bounds.right;
        const y = event.clientY || bounds.top;
        setMenu({ x: Math.max(4, Math.min(x, window.innerWidth - 168)), y: Math.max(4, Math.min(y, window.innerHeight - 48)) });
      } : undefined}
      title={title}
      aria-current={active ? "page" : undefined}
      className="workspace-rail__item flex min-h-9 w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[13px]"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span aria-hidden="true" className={active ? "text-accent" : "text-fg-muted"}>{icon}</span>
        <span className="truncate">{label}</span>
      </span>
      {active && typeof count === "number" ? (
        <span className="workspace-rail__count ml-2 inline-flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums text-fg-secondary">{count}</span>
      ) : null}
    </button>
    {menu && onCreate && createPortal(<div ref={menuRef} role="menu" aria-label={`${label}操作`} className="fixed z-[100] w-40 rounded-lg border border-border bg-elevated p-1 shadow-lg" style={{ left: menu.x, top: menu.y }}>
      <button type="button" role="menuitem" className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-xs text-fg hover:bg-hover" onClick={() => { setMenu(null); onCreate(); }}><PlusIcon size={14} />新建{label}</button>
    </div>, triggerRef.current?.closest("dialog[open]") ?? document.body)}
    </>
  );
}

interface RailIconButtonProps {
  icon: JSX.Element;
  /** 同时作为 title 与 aria-label，图标按钮必填。 */
  label: string;
  onClick: () => void;
  disabled?: boolean;
  /** 开关型按钮（如 AI 助手）传入以渲染激活态。 */
  pressed?: boolean;
}

/** 导航栏图标按钮：title 与 aria-label 必填，保持可达性。 */
function RailIconButton({
  icon,
  label,
  onClick,
  disabled = false,
  pressed,
}: RailIconButtonProps): JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      className={`rounded-md p-1.5 transition-colors disabled:opacity-50 ${
        pressed
          ? "bg-accent-soft text-accent"
          : "text-fg-muted hover:bg-hover hover:text-fg"
      }`}
    >
      {icon}
    </button>
  );
}

interface RailMenuItemOption {
  key: string;
  label: string;
  icon: JSX.Element;
  onSelect: () => void;
}

interface RailMenuProps {
  /** 同时作为触发按钮的 title 与 aria-label。 */
  label: string;
  icon: JSX.Element;
  items: RailMenuItemOption[];
  variant?: "primary" | "secondary";
  disabled?: boolean;
}

/** 导航栏图标下拉菜单：定位与关闭模式参照 LinkPickerPopover（Esc / 点击外部关闭）。 */
function RailMenu({
  label,
  icon,
  items,
  variant = "secondary",
  disabled = false,
}: RailMenuProps): JSX.Element {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsOpen(false);
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  const triggerClass =
    variant === "primary"
      ? "flex w-full items-center justify-center gap-1 rounded-md bg-accent px-2 py-1.5 text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"
      : "flex w-full items-center justify-center gap-1 rounded-md border border-border bg-elevated px-2 py-1.5 text-fg transition-colors hover:bg-hover disabled:opacity-50";

  return (
    <div ref={containerRef} className="relative min-w-0 flex-1">
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        title={label}
        aria-label={label}
        disabled={disabled}
        className={triggerClass}
      >
        {icon}
        <ChevronDownIcon size={11} className="opacity-70" />
      </button>

      {isOpen ? (
        <div
          role="menu"
          aria-label={label}
          className="absolute left-0 top-full z-30 mt-1.5 w-40 rounded-lg border border-border bg-elevated p-1 shadow-lg"
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                item.onSelect();
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
            >
              {item.icon}
              <span className="truncate">{item.label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

interface FilterNavItemProps {
  filter: SavedFilter;
  active: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

/** 左侧边栏筛选器项：点击应用筛选，悬停/聚焦显示编辑与删除按钮。 */
function FilterNavItem({
  filter,
  active,
  onSelect,
  onEdit,
  onDelete,
}: FilterNavItemProps): JSX.Element {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect();
        }
      }}
      title={filter.name}
      aria-current={active ? "page" : undefined}
      className={`group flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] transition-colors ${
        active
          ? "bg-elevated font-medium text-fg shadow-sm ring-1 ring-border"
          : "text-fg-secondary hover:bg-hover hover:text-fg"
      }`}
    >
      <span className={active ? "text-accent" : "text-fg-muted"}>
        <FilterIcon size={15} />
      </span>
      <span className="min-w-0 flex-1 truncate">{filter.name}</span>
      <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
        <button
          type="button"
          title={`编辑筛选器「${filter.name}」`}
          aria-label={`编辑筛选器「${filter.name}」`}
          onClick={(event) => {
            event.stopPropagation();
            onEdit();
          }}
          className="rounded p-0.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <EditIcon size={12} />
        </button>
        <button
          type="button"
          title={`删除筛选器「${filter.name}」`}
          aria-label={`删除筛选器「${filter.name}」`}
          onClick={(event) => {
            event.stopPropagation();
            onDelete();
          }}
          className="rounded p-0.5 text-fg-muted transition-colors hover:bg-hover hover:text-danger"
        >
          <TrashIcon size={12} />
        </button>
      </span>
    </div>
  );
}

function QuickSyncButton({ onConfigure, onError }: { onConfigure: () => void; onError: (message: string) => void }): JSX.Element {
  const status = useSyncStatus();
  const sync = useSyncNow();
  const latestProgress = useSyncProgress(true);
  const [priorProgress, setPriorProgress] = useState<SyncProgressEvent | null>(null);
  const progress = latestProgress === priorProgress ? null : latestProgress;
  const tooltipId = useId();
  const [tooltipDismissed, setTooltipDismissed] = useState(false);
  const completed = progress?.stage === "done" ? progress : null;
  const failed = progress?.stage === "error";
  const activeProgress = completed || failed ? null : progress;
  const running = !completed && !failed && (sync.isPending || status.data?.running === true || activeProgress !== null);
  const lastRun = status.data?.lastRun;
  const report = completed ?? lastRun?.report;
  const error = !running
    ? sync.error?.message ?? (progress?.stage === "error" ? progress.detail : status.error?.message)
    : undefined;
  const label = running ? "正在同步" : status.data?.configured ? "立即同步" : "配置云同步";

  return (
    <div
      className="group relative"
      onMouseEnter={() => setTooltipDismissed(false)}
      onFocus={() => setTooltipDismissed(false)}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !tooltipDismissed) {
          event.stopPropagation();
          setTooltipDismissed(true);
        }
      }}
    >
      <button
        type="button"
        aria-label={label}
        aria-describedby={tooltipId}
        aria-busy={running}
        aria-disabled={running || status.isLoading}
        className="flex rounded-md p-1.5 text-fg-muted hover:bg-hover hover:text-fg aria-disabled:opacity-70"
        onClick={() => {
          if (running || status.isLoading) return;
          if (status.isError) {
            onError(status.error.message);
          } else if (status.data?.configured) {
            setPriorProgress(latestProgress);
            sync.mutate(undefined, { onError: (error) => onError(error.message) });
          } else {
            onConfigure();
          }
        }}
      >
        <RefreshIcon size={15} className={running ? "animate-spin motion-reduce:animate-none" : ""} />
      </button>
      <div
        id={tooltipId}
        role="tooltip"
        className={`invisible absolute right-0 top-full z-40 w-40 pt-1 ${tooltipDismissed ? "" : "group-hover:visible group-focus-within:visible"}`}
      >
        <div className="max-h-56 space-y-1 overflow-y-auto break-words rounded-md border border-border bg-elevated p-2 text-xs text-fg shadow-lg">
          <p className="font-medium">{status.isLoading ? "正在读取同步状态…" : error ? "同步失败" : completed ? "同步完成" : label}</p>
          {running && <p className="text-fg-secondary">{activeProgress?.detail ?? "正在准备同步…"}</p>}
          {error && <p className="text-danger">{error}</p>}
          {report ? (
            <>
              {!completed && lastRun && <p className="text-fg-muted">上次成功 · {formatFullLocalTime(lastRun.finishedAt)}</p>}
              <p className="text-fg-secondary">上传 {report.uploaded} · 下载 {report.downloaded}<br />冲突 {report.conflicts} · 删除 {report.deleted}</p>
            </>
          ) : !running && status.data?.configured ? (
            <p className="text-fg-muted">暂无成功同步记录</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** 左栏导航：品牌标题、新建/导入下拉、视图与筛选器分组、底部功能图标区。 */
export function NavigationRail({
  activeSection,
  onSelectSection,
  kindFilter,
  onKindFilter,
  counts,
  resourceCount,
  templatesCount,
  tagsCount,
  pipelinesCount,
  canvasesCount,
  flowchartsCount,
  sketchesCount,
  drawiosCount,
  showCalendar,
  onDiaryDateSelect,
  onCreateCanvas,
  savedFilters,
  activeFilterId,
  onSelectFilter,
  onCreateFilter,
  onEditFilter,
  onDeleteFilter,
  onCreateNote,
  onCreateFlowchart,
  onCreateSketch,
  onCreateDrawio,
  onOpenTemplates,
  onOpenImport,
  onOpenPipeline,
  isCreating,
  theme,
  aiPanelOpen,
  onToggleAiPanel,
  onToggleTheme,
  onConfigureSync,
  onSyncError,
  onShowSettings,
  onGoHome,
}: NavigationRailProps): JSX.Element {
  const isNoteView = activeSection === "notes";
  const isDirectNoteView = isNoteView && activeFilterId === null;
  const diaryListQuery = useDiaryList();
  /** 日历标记点数据源：有日记的日期集合（保存/删除后随列表失效自动刷新） */
  const diaryEntries = useMemo(() => {
    const map = new Map<string, true>();
    for (const item of diaryListQuery.data ?? []) {
      map.set(item.entryDate, true);
    }
    return map;
  }, [diaryListQuery.data]);
  /** 日历待办色块数据源：rail 常驻日历，todos 查询始终开启（保存后随缓存即时更新） */
  const todosQuery = useTodos();
  /** 该日待办列表（键 YYYY-MM-DD；无日期待办不进日历） */
  const todosByDate = useMemo(() => {
    const map = new Map<string, TodoItem[]>();
    for (const todo of todosQuery.data ?? []) {
      if (todo.date === null) {
        continue;
      }
      const list = map.get(todo.date);
      if (list !== undefined) {
        list.push(todo);
      } else {
        map.set(todo.date, [todo]);
      }
    }
    return map;
  }, [todosQuery.data]);
  return (
    <nav
      aria-label="笔记库导航"
      className="workspace-rail flex h-full w-52 shrink-0 flex-col border-r border-border bg-rail select-none"
    >
      {/* 品牌与主题切换 */}
      <div className="flex h-12 items-center justify-between border-b border-border-subtle px-3">
        <button
          type="button"
          onClick={onGoHome}
          title="回到工作区总览"
          className="flex items-center gap-2 rounded-md px-1 py-1 text-left transition-colors hover:bg-hover"
        >
          <BrandMark size={20} className="text-accent" />
          <span className="text-sm font-semibold tracking-tight text-fg">QYNote</span>
        </button>
        <div className="flex items-center gap-1">
          <QuickSyncButton onConfigure={onConfigureSync} onError={onSyncError} />
          <button
            type="button"
            onClick={onToggleTheme}
            title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            {theme === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
          </button>
        </div>
      </div>

      {/* 快捷新建与导入：图标下拉 */}
      <div className="flex gap-1.5 border-b border-border-subtle p-3">
        <RailMenu
          label="新建"
          variant="primary"
          disabled={isCreating}
          icon={<PlusIcon size={15} />}
          items={[
            {
              key: "card",
              label: "新建卡片",
              icon: <CardIcon size={13} className="text-card" />,
              onSelect: () => onCreateNote("card"),
            },
            {
              key: "long",
              label: "新建长笔记",
              icon: <DocumentIcon size={13} className="text-long" />,
              onSelect: () => onCreateNote("long"),
            },
            {
              key: "table",
              label: "新建表格",
              icon: <TableIcon size={13} className="text-table" />,
              onSelect: () => onCreateNote("table"),
            },
            {
              key: "canvas",
              label: "新建画布",
              icon: <CanvasIcon size={13} className="text-accent" />,
              onSelect: onCreateCanvas,
            },
            {
              key: "flowchart",
              label: "新建流程图",
              icon: <DiagramIcon size={13} className="text-accent" />,
              onSelect: onCreateFlowchart,
            },
            {
              key: "sketch",
              label: "新建手绘",
              icon: <SketchIcon size={13} className="text-accent" />,
              onSelect: onCreateSketch,
            },
            {
              key: "template",
              label: "从模板新建…",
              icon: <CopyIcon size={13} className="text-fg-muted" />,
              onSelect: onOpenTemplates,
            },
          ]}
        />
        <RailMenu
          label="导入"
          icon={<UploadIcon size={15} />}
          items={[
            {
              key: "card",
              label: "导入卡片",
              icon: <UploadIcon size={13} className="text-fg-muted" />,
              onSelect: () => onOpenImport("card"),
            },
            {
              key: "long",
              label: "导入笔记",
              icon: <UploadIcon size={13} className="text-fg-muted" />,
              onSelect: () => onOpenImport("long"),
            },
            {
              key: "pipeline",
              label: "流程管道…",
              icon: <PipelineIcon size={13} className="text-fg-muted" />,
              onSelect: onOpenPipeline,
            },
          ]}
        />
      </div>

      {/* 视图与筛选重置 */}
      <div
        className="scrollable flex-1 overflow-y-auto px-2.5 py-3"
        style={{ scrollbarGutter: "stable" }}
      >
        <div className="space-y-0.5">
          <NavItem
            active={isDirectNoteView && kindFilter === "all"}
            label="全部"
            title="显示全部卡片、长笔记、表格、画布、流程图、手绘与 DrawIO"
            count={counts.total + canvasesCount + flowchartsCount + sketchesCount + drawiosCount}
            icon={<LayoutGridIcon size={15} />}
            onClick={() => onKindFilter("all")}
          />
          <NavItem
            active={isDirectNoteView && kindFilter === "card"}
            label="卡片"
            count={counts.card}
            icon={<CardIcon size={15} />}
            onClick={() => onKindFilter("card")}
            onCreate={() => onCreateNote("card")}
          />
          <NavItem
            active={isDirectNoteView && kindFilter === "long"}
            label="长笔记"
            count={counts.long}
            icon={<DocumentIcon size={15} />}
            onClick={() => onKindFilter("long")}
            onCreate={() => onCreateNote("long")}
          />
          <NavItem
            active={isDirectNoteView && kindFilter === "table"}
            label="表格"
            count={counts.table}
            icon={<TableIcon size={15} />}
            onClick={() => onKindFilter("table")}
            onCreate={() => onCreateNote("table")}
          />
          <NavItem
            active={isDirectNoteView && kindFilter === "canvas"}
            label="画布"
            count={canvasesCount}
            icon={<CanvasIcon size={15} />}
            onClick={() => onKindFilter("canvas")}
            onCreate={onCreateCanvas}
          />
          <NavItem
            active={isDirectNoteView && kindFilter === "sketch"}
            label="手绘"
            count={sketchesCount}
            icon={<SketchIcon size={15} />}
            onClick={() => onKindFilter("sketch")}
            onCreate={onCreateSketch}
          />
          <NavItem
            active={isDirectNoteView && kindFilter === "drawio"}
            label="DrawIO"
            title="离线 drawio 图表：新建空白图或导入 .drawio 文件编辑"
            count={drawiosCount}
            icon={<DrawioIcon size={15} />}
            onClick={() => onKindFilter("drawio")}
            onCreate={onCreateDrawio}
          />
          <NavItem
            active={isDirectNoteView && kindFilter === "flowchart"}
            label="流程图"
            count={flowchartsCount}
            icon={<DiagramIcon size={15} />}
            onClick={() => onKindFilter("flowchart")}
            onCreate={onCreateFlowchart}
          />
        </div>

        <div className="mx-1.5 my-2 h-px bg-border-subtle" aria-hidden="true" />

        <div className="space-y-0.5">
          <NavItem
            active={activeSection === "resources"}
            label="资料库"
            count={resourceCount}
            icon={<FolderIcon size={15} />}
            onClick={() => onSelectSection("resources")}
          />
          <NavItem
            active={activeSection === "templates"}
            label="模板"
            title="查看与自定义笔记、表格模板"
            count={templatesCount}
            icon={<CopyIcon size={15} />}
            onClick={() => onSelectSection("templates")}
          />
          <NavItem
            active={activeSection === "tags"}
            label="标签"
            title="查看、重命名、合并与删除标签"
            count={tagsCount}
            icon={<TagIcon size={15} />}
            onClick={() => onSelectSection("tags")}
          />
          <NavItem
            active={activeSection === "pipelines"}
            label="管道"
            title="管理流程管道"
            count={pipelinesCount}
            icon={<PipelineIcon size={15} />}
            onClick={() => onSelectSection("pipelines")}
          />
          <NavItem
            active={activeSection === "diary"}
            label="日记"
            title="按日期写日记；左下角日历可定位有日记的日期"
            icon={<DiaryIcon size={15} />}
            onClick={() => onSelectSection("diary")}
          />
          <NavItem
            active={activeSection === "todos"}
            label="待办"
            title="四象限待办清单；左下角日历显示待办色块"
            icon={<TodoIcon size={15} />}
            onClick={() => onSelectSection("todos")}
          />
          <NavItem
            active={activeSection === "review"}
            label="回顾"
            title="按创建时间范围与标签翻看旧笔记卡片"
            icon={<ReviewIcon size={15} />}
            onClick={() => onSelectSection("review")}
          />
        </div>

        <div className="mx-1.5 my-2 h-px bg-border-subtle" aria-hidden="true" />

        {/* 已保存筛选器分组：点击即筛选，支持改名/改规则与删除 */}
        <div>
          <div className="px-2.5 pb-1">
            <span className="text-[11px] font-medium tracking-wide text-fg-muted">
              筛选器
            </span>
          </div>
          {savedFilters.length > 0 ? (
            <div className="space-y-0.5">
              {savedFilters.map((filter) => (
                <FilterNavItem
                  key={filter.id}
                  filter={filter}
                  active={isNoteView && activeFilterId === filter.id}
                  onSelect={() => onSelectFilter(filter.id)}
                  onEdit={() => onEditFilter(filter)}
                  onDelete={() => onDeleteFilter(filter)}
                />
              ))}
            </div>
          ) : null}
          <div className="mt-0.5 px-1">
            <RailIconButton
              icon={<PlusIcon size={13} />}
              label="新建筛选器"
              onClick={onCreateFilter}
            />
          </div>
        </div>
      </div>

      {/* 底部固定区：当月日历（滚动列表之下、页脚图标之上；仅桌面 rail，v1） */}
      {showCalendar ? (
        <CalendarWidget entries={diaryEntries} onSelectDate={onDiaryDateSelect} todosByDate={todosByDate} />
      ) : null}

      {/* 底部：库状态与功能图标区 */}
      <div className="flex items-center justify-between border-t border-border-subtle px-2.5 py-1.5">
        <span title="本地安全库" className="ml-1.5 flex items-center">
          <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden="true" />
          <span className="sr-only">本地安全库</span>
        </span>
        <div className="flex items-center gap-0.5">
          <RailIconButton
            icon={<SparklesIcon size={15} />}
            label="AI 助手"
            onClick={onToggleAiPanel}
            pressed={aiPanelOpen}
          />
          <RailIconButton
            icon={<SettingsIcon size={15} />}
            label="偏好设置"
            onClick={onShowSettings}
          />
        </div>
      </div>
    </nav>
  );
}
