// 画布工具条（自 CanvasView 拆出防膨胀，任务 12-01-canvas-whiteboard design.md §5.2）：
// 既有部分（外观与功能不变）：标题 / 保存状态 / 缩放比例 / 回到内容 / 从库中添加 /
// 新建组框 / 清理失效项；追加部分：白板四模式组（选择 / 画笔 / 橡皮 / 文字，
// 当前态 ring 高亮）、撤销 / 重做、pen / eraser 激活时浮出的画笔属性浮层
// （黑 / 灰 + 标签色板圆点，粗细三档圆点预览）。

import { useEffect, useMemo, useRef, useState } from "react";
import type { NoteGridItem } from "../lib/types";
import { TAG_COLOR_OPTIONS } from "../lib/tagStyle";
import type { PenWidthLevel, ShapeKind, StrokeTool } from "../hooks/useStrokes";
import {
  ArrowLeftIcon,
  ArrowUpRightIcon,
  CanvasIcon,
  CardIcon,
  CircleIcon,
  DiamondIcon,
  DocumentIcon,
  EraserIcon,
  FitIcon,
  GroupPlusIcon,
  LineIcon,
  MousePointer2Icon,
  PanelLeftIcon,
  PenIcon,
  PlusIcon,
  RedoIcon,
  SearchIcon,
  SquareIcon,
  TableIcon,
  TriangleIcon,
  TypeIcon,
  UndoIcon,
  XIcon,
} from "./Icons";

interface CanvasToolbarProps {
  /** 画布名（标题与空态/错误文案使用；列表未就绪时回退「画布」） */
  canvasName: string | null;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  /** 返回画布网格列表（多画布列表视图入口） */
  onBackToList?: () => void;
  /** 画布项数量徽标 */
  itemCount: number;
  /** items 或 strokes 任一在保存中即显示 */
  isSaving: boolean;
  /** items 保存错误消息（null = 无） */
  saveError: string | null;
  /** 笔画保存错误消息（null = 无） */
  strokesSaveError: string | null;
  /** items 加载错误消息（null = 无） */
  loadErrorMessage: string | null;
  /** 当前缩放比例（百分比显示） */
  scale: number;
  /** 失效项数量（> 0 显示清理按钮） */
  staleCount: number;
  onFit: () => void;
  onCreateGroup: () => void;
  onCleanupStale: () => void;
  /** 库内全部笔记候选（网格视图同源） */
  libraryNotes: NoteGridItem[];
  /** 已在画布上的笔记 id（候选排除） */
  onCanvasNoteIds: Set<string>;
  onAddFromLibrary: (note: NoteGridItem) => Promise<void> | void;
  // ---- 白板模式（design.md §5.1/§5.2）----
  tool: StrokeTool;
  onToolChange: (tool: StrokeTool) => void;
  shapeKind: ShapeKind;
  onShapeKindChange: (kind: ShapeKind) => void;
  penColor: string;
  onPenColorChange: (color: string) => void;
  penWidthLevel: PenWidthLevel;
  onPenWidthChange: (level: PenWidthLevel) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}

interface ToolbarIconButtonProps {
  icon: JSX.Element;
  label: string;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
}

/** 画布工具条图标按钮：title 与 aria-label 必填（对齐 NavigationRail 的 RailIconButton）。 */
function ToolbarIconButton({
  icon,
  label,
  onClick,
  pressed,
  disabled,
}: ToolbarIconButtonProps): JSX.Element {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      className={`rounded-md p-1.5 transition-colors ${
        disabled
          ? "cursor-not-allowed text-fg-muted/40"
          : pressed
            ? "bg-accent-soft text-accent"
            : "text-fg-muted hover:bg-hover hover:text-fg"
      }`}
    >
      {icon}
    </button>
  );
}

/** 画笔预设色：黑 / 灰（PRD D3，默认黑）+ 标签色板色 */
const PEN_PRESET_COLORS: { label: string; value: string }[] = [
  { label: "黑", value: "#1f2937" },
  { label: "灰", value: "#6b7280" },
];

/** 粗细三档圆点预览直径（px） */
const PEN_WIDTH_DOT_SIZES: Record<PenWidthLevel, number> = {
  1: 4,
  2: 7,
  3: 10,
};

/** 形状工具选项 */
const SHAPE_OPTIONS: { value: ShapeKind; label: string; icon: JSX.Element }[] = [
  { value: "rect", label: "矩形", icon: <SquareIcon size={15} /> },
  { value: "ellipse", label: "椭圆", icon: <CircleIcon size={15} /> },
  { value: "diamond", label: "菱形", icon: <DiamondIcon size={15} /> },
  { value: "triangle", label: "三角形", icon: <TriangleIcon size={15} /> },
  { value: "line", label: "直线", icon: <LineIcon size={15} /> },
  { value: "arrow", label: "箭头", icon: <ArrowUpRightIcon size={15} /> },
];

/** 画布工具条：标题区 + 动作区（含白板模式组与画笔属性浮层）。 */
export function CanvasToolbar({
  canvasName,
  isFocusMode,
  onToggleFocusMode,
  onBackToList,
  itemCount,
  isSaving,
  saveError,
  strokesSaveError,
  loadErrorMessage,
  scale,
  staleCount,
  onFit,
  onCreateGroup,
  onCleanupStale,
  libraryNotes,
  onCanvasNoteIds,
  onAddFromLibrary,
  tool,
  onToolChange,
  shapeKind,
  onShapeKindChange,
  penColor,
  onPenColorChange,
  penWidthLevel,
  onPenWidthChange,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
}: CanvasToolbarProps): JSX.Element {
  const pickerRef = useRef<HTMLDivElement>(null);
  const [addPickerOpen, setAddPickerOpen] = useState(false);
  const [addQuery, setAddQuery] = useState("");

  // 保存 / 加载状态文案：items 与 strokes 任一出错即提示，title 合并明细
  const hasSaveError = saveError !== null || strokesSaveError !== null;
  const saveErrorDetail = [
    saveError ? `画布「${canvasName ?? ""}」保存失败：${saveError}` : null,
    strokesSaveError ? `笔画保存失败：${strokesSaveError}` : null,
  ]
    .filter(Boolean)
    .join("；");

  // ---------------------------------------------------------------------------
  // 「从库中添加」候选：卡片列表（含标签，支持标题/标签搜索），与网格视图同源
  // ---------------------------------------------------------------------------
  const addCandidates = useMemo(() => {
    const keyword = addQuery.trim().toLowerCase();
    return libraryNotes
      .filter((note) => !onCanvasNoteIds.has(note.id))
      .filter((note) =>
        keyword === ""
          ? true
          : note.title.toLowerCase().includes(keyword) ||
            note.tags.some((tag) => tag.toLowerCase().includes(keyword)),
      )
      .slice(0, 50);
  }, [libraryNotes, onCanvasNoteIds, addQuery]);

  // Esc 关闭弹层（输入框聚焦时不抢，搜索框自带 Esc 关闭）
  useEffect(() => {
    if (!addPickerOpen) {
      return;
    }
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      setAddPickerOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [addPickerOpen]);

  // 点击浮层外部关闭
  useEffect(() => {
    if (!addPickerOpen) {
      return;
    }
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        pickerRef.current &&
        event.target instanceof Node &&
        !pickerRef.current.contains(event.target)
      ) {
        setAddPickerOpen(false);
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    return () => window.removeEventListener("mousedown", handleOutsideClick);
  }, [addPickerOpen]);

  const penPopoverOpen = tool === "pen" || tool === "shape" || tool === "eraser";
  const activeShape =
    SHAPE_OPTIONS.find((item) => item.value === shapeKind) ?? SHAPE_OPTIONS[0]!;

  const modes: { value: StrokeTool; label: string; buttonLabel: string; icon: JSX.Element }[] = [
    { value: "select", label: "选择", buttonLabel: "选择模式", icon: <MousePointer2Icon size={15} /> },
    { value: "pen", label: "画笔", buttonLabel: "画笔模式", icon: <PenIcon size={15} /> },
    {
      value: "shape",
      label: `形状（${activeShape.label}）`,
      buttonLabel: `形状模式（当前：${activeShape.label}）`,
      icon: activeShape.icon,
    },
    { value: "eraser", label: "橡皮", buttonLabel: "橡皮模式", icon: <EraserIcon size={15} /> },
    { value: "text", label: "文字", buttonLabel: "文字模式", icon: <TypeIcon size={15} /> },
  ];

  return (
    <header className="z-20 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-subtle bg-canvas px-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <button
          type="button"
          onClick={onToggleFocusMode}
          title={isFocusMode ? "展开侧栏" : "收起侧栏"}
          aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
          className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <PanelLeftIcon size={16} />
        </button>
        {onBackToList ? (
          <ToolbarIconButton
            icon={<ArrowLeftIcon size={15} />}
            label="返回画布列表"
            onClick={onBackToList}
          />
        ) : null}
        <CanvasIcon size={16} className="text-accent" />
        <h1 className="text-sm font-semibold text-fg">{canvasName ?? "画布"}</h1>
        <span className="rounded-full bg-subtle px-2 py-0.5 text-[11px] font-medium tabular-nums text-fg-secondary">
          {itemCount}
        </span>
        {isSaving ? (
          <span className="text-[11px] text-fg-muted">保存中…</span>
        ) : null}
        {hasSaveError ? (
          <span
            title={saveErrorDetail}
            className="truncate text-[11px] text-danger"
          >
            保存失败
          </span>
        ) : null}
        {loadErrorMessage && !isSaving ? (
          <span
            title={`画布「${canvasName ?? ""}」加载失败：${loadErrorMessage}`}
            className="truncate text-[11px] text-danger"
          >
            加载失败
          </span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {/* 白板模式组（design.md §5.2）：当前模式 ring 高亮；pen/eraser 浮出属性浮层 */}
        <div className="relative flex items-center gap-1">
          {modes.map((mode) => (
            <ToolbarIconButton
              key={mode.value}
              icon={mode.icon}
              label={mode.buttonLabel}
              onClick={() => onToolChange(mode.value)}
              pressed={tool === mode.value}
            />
          ))}

          {/* 画笔 / 形状属性浮层：形状选择器（shape 模式）+ 颜色 + 粗细三档 */}
          {penPopoverOpen ? (
            <div
              role="group"
              aria-label={tool === "shape" ? "形状属性" : "画笔属性"}
              className="absolute right-0 top-full z-30 mt-1.5 w-60 rounded-lg border border-border bg-elevated p-2.5 shadow-lg"
            >
              {tool === "shape" ? (
                <div className="mb-2.5">
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <p className="text-[11px] font-medium text-fg-muted">形状</p>
                    <span className="text-[10px] text-fg-muted">按住 Shift 正形/对齐</span>
                  </div>
                  <div role="radiogroup" aria-label="选择形状" className="grid grid-cols-6 gap-1">
                    {SHAPE_OPTIONS.map((opt) => {
                      const active = shapeKind === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          title={opt.label}
                          aria-label={opt.label}
                          onClick={() => onShapeKindChange(opt.value)}
                          className={`flex h-7 items-center justify-center rounded-md transition-colors ${
                            active
                              ? "bg-accent-soft text-accent"
                              : "text-fg-muted hover:bg-hover hover:text-fg"
                          }`}
                        >
                          {opt.icon}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
              <p className="mb-1.5 text-[11px] font-medium text-fg-muted">颜色</p>
              <div className="grid grid-cols-7 gap-1.5">
                {PEN_PRESET_COLORS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    role="radio"
                    aria-checked={penColor === preset.value}
                    title={preset.label}
                    aria-label={preset.label}
                    onClick={() => onPenColorChange(preset.value)}
                    className="flex h-6 w-6 items-center justify-center rounded-full transition-transform hover:scale-110"
                  >
                    <span
                      aria-hidden="true"
                      className={`block h-4 w-4 rounded-full border ${
                        penColor === preset.value
                          ? "ring-2 ring-accent ring-offset-1"
                          : "border-border"
                      }`}
                      style={{ backgroundColor: preset.value }}
                    />
                  </button>
                ))}
                {TAG_COLOR_OPTIONS.map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    role="radio"
                    aria-checked={penColor === option.swatch}
                    title={option.label}
                    aria-label={option.label}
                    onClick={() => onPenColorChange(option.swatch)}
                    className="flex h-6 w-6 items-center justify-center rounded-full transition-transform hover:scale-110"
                  >
                    <span
                      aria-hidden="true"
                      className={`block h-4 w-4 rounded-full border ${
                        penColor === option.swatch
                          ? "ring-2 ring-accent ring-offset-1"
                          : "border-border"
                      }`}
                      style={{ backgroundColor: option.swatch }}
                    />
                  </button>
                ))}
              </div>
              <p className="mb-1.5 mt-2.5 text-[11px] font-medium text-fg-muted">粗细</p>
              <div className="flex items-center gap-1">
                {([1, 2, 3] as PenWidthLevel[]).map((level) => (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={penWidthLevel === level}
                    title={level === 1 ? "细" : level === 2 ? "中" : "粗"}
                    aria-label={level === 1 ? "细" : level === 2 ? "中" : "粗"}
                    onClick={() => onPenWidthChange(level)}
                    className={`flex h-8 flex-1 items-center justify-center rounded-md transition-colors ${
                      penWidthLevel === level
                        ? "bg-accent-soft"
                        : "hover:bg-hover"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`block rounded-full ${
                        penWidthLevel === level ? "bg-accent" : "bg-fg-muted"
                      }`}
                      style={{
                        width: PEN_WIDTH_DOT_SIZES[level],
                        height: PEN_WIDTH_DOT_SIZES[level],
                      }}
                    />
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        {/* 撤销 / 重做（会话内笔画操作栈，PRD D6） */}
        <ToolbarIconButton
          icon={<UndoIcon size={15} />}
          label="撤销 (Ctrl+Z)"
          onClick={onUndo}
          disabled={!canUndo}
        />
        <ToolbarIconButton
          icon={<RedoIcon size={15} />}
          label="重做 (Ctrl+Y)"
          onClick={onRedo}
          disabled={!canRedo}
        />

        <span aria-hidden="true" className="mx-1 h-5 w-px bg-border-subtle" />

        <span
          className="mr-1 tabular-nums text-xs text-fg-muted"
          title="缩放（滚轮，10%–300%）"
        >
          {Math.round(scale * 100)}%
        </span>
        <ToolbarIconButton icon={<FitIcon size={15} />} label="回到内容" onClick={onFit} />

        {/* 从库中添加：轻量搜索弹层（参照 LinkPickerPopover 定位与关闭模式） */}
        <div ref={pickerRef} className="relative">
          <ToolbarIconButton
            icon={<PlusIcon size={15} />}
            label="从库中添加"
            onClick={() => setAddPickerOpen((prev) => !prev)}
            pressed={addPickerOpen}
          />
          {addPickerOpen ? (
            <div
              role="dialog"
              aria-label="从库中添加笔记"
              className="absolute right-0 top-full z-30 mt-1.5 w-72 rounded-lg border border-border bg-elevated shadow-lg"
            >
              <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
                <SearchIcon size={14} className="text-fg-muted" />
                <input
                  autoFocus
                  type="text"
                  value={addQuery}
                  onChange={(event) => setAddQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setAddPickerOpen(false);
                    }
                  }}
                  placeholder="搜索标题或标签…"
                  aria-label="搜索要添加到画布的笔记"
                  className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-muted focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setAddPickerOpen(false)}
                  aria-label="关闭添加面板"
                  className="rounded p-0.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <XIcon size={13} />
                </button>
              </div>
              <div
                className="scrollable max-h-64 overflow-y-auto p-1.5"
                style={{ scrollbarGutter: "stable" }}
              >
                {addCandidates.length === 0 ? (
                  <p className="px-2.5 py-4 text-center text-xs text-fg-muted">
                    {libraryNotes.length === 0
                      ? "库中还没有笔记"
                      : "没有可添加的笔记（均已在画布或无匹配）"}
                  </p>
                ) : (
                  <ul className="space-y-0.5">
                    {addCandidates.map((note) => (
                      <li key={note.id}>
                        <button
                          type="button"
                          onClick={() => void onAddFromLibrary(note)}
                          className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
                        >
                          {note.kind === "card" ? (
                            <CardIcon size={13} className="shrink-0 text-card" />
                          ) : note.kind === "table" ? (
                            <TableIcon size={13} className="shrink-0 text-table" />
                          ) : (
                            <DocumentIcon size={13} className="shrink-0 text-long" />
                          )}
                          <span className="min-w-0 flex-1 truncate">{note.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : null}
        </div>

        <ToolbarIconButton
          icon={<GroupPlusIcon size={15} />}
          label="新建组框"
          onClick={onCreateGroup}
        />
        {staleCount > 0 ? (
          <ToolbarIconButton
            icon={<EraserIcon size={15} />}
            label={`清理失效项（${staleCount}）`}
            onClick={onCleanupStale}
          />
        ) : null}
      </div>
    </header>
  );
}
