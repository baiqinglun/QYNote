import { registerExitFlush } from "../../lib/autoSave";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  useDiaryEntry,
  useDiarySaveMutation,
  useDiaryTemplates,
  useDiaryTemplatesDeleteMutation,
  useDiaryTemplatesRenameMutation,
  useDiaryTemplatesSaveMutation,
  useDialogFocus,
  useNotes,
} from "../../hooks";
import {
  applyDiaryTemplate,
  formatDiaryDate,
  formatDiaryWeekday,
  parseDiaryDate,
} from "../../lib/diaryTemplate";
import { formatFullLocalTime } from "../../lib/format";
import type { EditorMode } from "../../lib/constants";
import type { DiaryTemplate, NoteSummary } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { CmEditor } from "../editor/CmEditor";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CopyIcon,
  DiaryIcon,
  EditIcon,
  EyeIcon,
  PanelLeftIcon,
  SpinnerIcon,
  TrashIcon,
} from "../Icons";
import { MarkdownPreview } from "../MarkdownPreview";

/** 防抖自动保存间隔（design.md §3.3：file 域无版本冲突面，无 baseVersion） */
const AUTO_SAVE_DEBOUNCE_MS = 800;

interface DiaryViewProps {
  /** App 层外部定位日期（日历点击 / 日记导航）；变化时优先于内部日期游标 */
  focusDate: string | null;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  /** 预览中的笔记引用跳转（App 层 requestAction({ type: "select" }) 接线） */
  onNavigateNote: (id: string) => void;
}

/** 待落盘的编辑内容快照：携带目标日期，切日期 / 卸载 flush 时仍写对文件 */
interface DiaryPendingSave {
  date: string;
  content: string;
}

/** 保存基线（最近一次装载 / 保存成功的内容），用于空转去重 */
interface DiaryBaseline {
  date: string;
  content: string;
}

/** 模板编辑表单态：oldName null = 新建，有值 = 编辑（改名走 rename，正文走 save） */
interface DiaryTemplateEditing {
  oldName: string | null;
  originalContent: string;
  nameDraft: string;
  contentDraft: string;
}

/**
 * 日记视图：一天一篇（YYYY-MM-DD.md）。顶栏日期切换 + 编辑/预览 + 防抖自动保存；
 * 打开无内容日期时提供模板选择条；模板管理弹层覆盖列表/新建/编辑/改名/删除。
 */
export function DiaryView({
  focusDate,
  isFocusMode,
  onToggleFocusMode,
  onNavigateNote,
}: DiaryViewProps): JSX.Element {
  const [activeDate, setActiveDate] = useState<string>(() => focusDate ?? formatDiaryDate(new Date()));
  const [content, setContent] = useState("");
  const [mode, setMode] = useState<EditorMode>("edit");
  const [isEntryLoaded, setIsEntryLoaded] = useState(false);
  const [entryExists, setEntryExists] = useState(false);
  const [blankPicked, setBlankPicked] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);

  const entryQuery = useDiaryEntry(activeDate);
  const templatesQuery = useDiaryTemplates();
  const saveMutation = useDiarySaveMutation();
  const notesQuery = useNotes();

  const notesById = useMemo(() => {
    const map = new Map<string, NoteSummary>();
    for (const note of notesQuery.data ?? []) {
      map.set(note.id, note);
    }
    return map;
  }, [notesQuery.data]);

  // ---------------------------------------------------------------------------
  // 装载与保存：每日期只应用一次服务端数据；编辑进防抖队列（800ms）串行落盘。
  // pending 携带日期快照，切日期 / 卸载 flush 时仍写对文件（对齐 useSketches 模式）。
  // ---------------------------------------------------------------------------
  const activeDateRef = useRef(activeDate);
  useEffect(() => {
    activeDateRef.current = activeDate;
  }, [activeDate]);

  const loadedDateRef = useRef<string | null>(null);
  const pendingRef = useRef<DiaryPendingSave | null>(null);
  const baselineRef = useRef<DiaryBaseline>({ date: "", content: "" });
  const saveTimerRef = useRef<number | null>(null);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());

  // 服务端数据 → 本地正文：仅在「新日期首次装载」时应用，保存触发的 refetch 不回灌
  useEffect(() => {
    const data = entryQuery.data;
    if (!data || data.entryDate !== activeDate) {
      return;
    }
    if (loadedDateRef.current === activeDate) {
      return;
    }
    loadedDateRef.current = activeDate;
    pendingRef.current = null;
    baselineRef.current = { date: activeDate, content: data.content };
    setContent(data.content);
    setEntryExists(data.exists);
    setIsEntryLoaded(true);
    setBlankPicked(false);
    setSaveError(null);
  }, [entryQuery.data, activeDate]);

  const flushPendingSave = useCallback((): Promise<void> => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingRef.current;
    if (pending === null) {
      return Promise.resolve();
    }
    pendingRef.current = null;
    const run = async (): Promise<void> => {
      // 基线去重：与最近装载 / 保存内容一致不写盘（空白且无文件时不造空文件）
      if (
        pending.date === baselineRef.current.date &&
        pending.content === baselineRef.current.content
      ) {
        return;
      }
      try {
        await saveMutation.mutateAsync({ entryDate: pending.date, content: pending.content });
        baselineRef.current = { date: pending.date, content: pending.content };
        if (pending.date === activeDateRef.current) {
          setEntryExists(true);
          setSaveError(null);
        }
      } catch (err) {
        // 保存失败恢复待重试（有更新的编辑时以新编辑为准）
        if (pendingRef.current === null) {
          pendingRef.current = pending;
        }
        if (pending.date === activeDateRef.current) {
          setSaveError(err instanceof Error ? err.message : "保存日记失败");
        }
      }
    };
    const previous = saveChainRef.current;
    const chained = previous.then(run, run);
    saveChainRef.current = chained.catch(() => {});
    return chained;
  }, [saveMutation]);

  /** 排空待保存队列（切日期 / 卸载前调用） */
  const flushAllPending = useCallback(async (): Promise<void> => {
    await saveChainRef.current;
    for (let guard = 0; guard < 10; guard += 1) {
      if (pendingRef.current === null) {
        break;
      }
      const current = pendingRef.current;
      await flushPendingSave();
      if (current === pendingRef.current) throw new Error("日记未保存");
    }
    if (pendingRef.current) throw new Error("日记仍有未保存内容");
  }, [flushPendingSave]);

  const flushAllRef = useRef(flushAllPending);
  useEffect(() => {
    flushAllRef.current = flushAllPending;
  }, [flushAllPending]);

  useEffect(() => registerExitFlush(() => flushAllRef.current()), []);

  // 卸载 flush（切换 section 即 DiaryView 卸载，对齐 SketchView 模式）
  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void flushAllRef.current().catch(() => {});
    };
  }, []);

  const handleContentChange = useCallback(
    (next: string) => {
      setContent(next);
      pendingRef.current = { date: activeDateRef.current, content: next };
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void flushPendingSave();
      }, AUTO_SAVE_DEBOUNCE_MS);
    },
    [flushPendingSave],
  );

  // ---------------------------------------------------------------------------
  // 日期游标：内部切换（‹ › / 今天）与外部定位（focusDate，外部优先）
  // ---------------------------------------------------------------------------
  const changeDate = useCallback(
    (next: string) => {
      if (next === activeDateRef.current) {
        return;
      }
      void (async () => {
        try { await flushAllPending(); } catch { return; }
        loadedDateRef.current = null;
        pendingRef.current = null;
        setContent("");
        setEntryExists(false);
        setIsEntryLoaded(false);
        setBlankPicked(false);
        setSaveError(null);
        setActiveDate(next);
      })();
    },
    [flushAllPending],
  );

  const appliedFocusRef = useRef<string | null>(focusDate);
  useEffect(() => {
    if (focusDate === null || focusDate === appliedFocusRef.current) {
      return;
    }
    appliedFocusRef.current = focusDate;
    changeDate(focusDate);
  }, [focusDate, changeDate]);

  const shiftDay = useCallback(
    (delta: number) => {
      const date = parseDiaryDate(activeDateRef.current);
      if (date === null) {
        return;
      }
      date.setDate(date.getDate() + delta);
      changeDate(formatDiaryDate(date));
    },
    [changeDate],
  );

  const weekdayLabel = useMemo(() => {
    const date = parseDiaryDate(activeDate);
    return date === null ? "" : formatDiaryWeekday(date);
  }, [activeDate]);

  // ---------------------------------------------------------------------------
  // 模板选择条：该日无内容（不存在且未起笔）时展示「空白 + 全部日记模板」
  // ---------------------------------------------------------------------------
  const templates = useMemo(() => templatesQuery.data ?? [], [templatesQuery.data]);
  const showTemplateBar =
    isEntryLoaded && !entryExists && !blankPicked && content === "" && mode === "edit";

  const handleApplyTemplate = useCallback(
    (template: DiaryTemplate | null) => {
      const date = parseDiaryDate(activeDateRef.current);
      if (date === null) {
        return;
      }
      setBlankPicked(true);
      if (template === null) {
        return; // 空白：仅收起选择条，首键入再进入保存流程
      }
      handleContentChange(applyDiaryTemplate(template.content, date, new Date()));
    },
    [handleContentChange],
  );

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* 顶栏：折叠导航 + 日期导航 + 今天 + 模式切换 + 模板管理 + 保存状态 */}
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
        <DiaryIcon size={16} className="shrink-0 text-accent" />
        <button
          type="button"
          onClick={() => shiftDay(-1)}
          title="前一天"
          aria-label="前一天"
          className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <ArrowLeftIcon size={14} />
        </button>
        <span className="shrink-0 text-sm font-semibold tabular-nums text-fg" title={`${activeDate} ${weekdayLabel}`}>
          {activeDate}
        </span>
        <span className="shrink-0 text-xs text-fg-muted">{weekdayLabel}</span>
        <button
          type="button"
          onClick={() => shiftDay(1)}
          title="后一天"
          aria-label="后一天"
          className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <ArrowRightIcon size={14} />
        </button>
        <button
          type="button"
          onClick={() => changeDate(formatDiaryDate(new Date()))}
          title="回到今天"
          className="shrink-0 rounded-md border border-border px-2 py-1 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
        >
          今天
        </button>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {saveMutation.isPending ? (
            <span className="text-[11px] text-fg-muted">保存中…</span>
          ) : null}
          {saveError ? (
            <span className="truncate text-[11px] text-danger" title={saveError} role="alert">
              保存失败
            </span>
          ) : null}
          <div className="flex items-center overflow-hidden rounded-md border border-border">
            <button
              type="button"
              onClick={() => setMode("edit")}
              aria-pressed={mode === "edit"}
              title="编辑"
              className={`flex items-center gap-1 px-2 py-1 text-xs transition-colors ${
                mode === "edit"
                  ? "bg-accent-soft text-accent"
                  : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <EditIcon size={12} />
              <span>编辑</span>
            </button>
            <button
              type="button"
              onClick={() => setMode("preview")}
              aria-pressed={mode === "preview"}
              title="预览"
              className={`flex items-center gap-1 px-2 py-1 text-xs transition-colors ${
                mode === "preview"
                  ? "bg-accent-soft text-accent"
                  : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <EyeIcon size={12} />
              <span>预览</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => setManagerOpen(true)}
            title="管理日记模板"
            className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <CopyIcon size={12} />
            <span>模板管理</span>
          </button>
        </div>
      </header>

      {/* 模板选择条：仅当该日无内容且处于编辑态 */}
      {showTemplateBar ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-list/40 px-4 py-2">
          <span className="text-xs text-fg-muted">
            {entryQuery.isLoading ? "正在读取…" : `新建 ${activeDate} 的日记，选择起始模板：`}
          </span>
          {!entryQuery.isLoading ? (
            <>
              <button
                type="button"
                onClick={() => handleApplyTemplate(null)}
                className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
              >
                空白
              </button>
              {templates.map((template) => (
                <button
                  key={template.name}
                  type="button"
                  onClick={() => handleApplyTemplate(template)}
                  title="套用该模板（替换 {{date}}/{{weekday}}/{{time}} 占位符）"
                  className="max-w-[10rem] truncate rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
                >
                  {template.name}
                </button>
              ))}
            </>
          ) : null}
        </div>
      ) : null}

      {/* 正文：编辑（CodeMirror）/ 预览（MarkdownPreview）两态互斥 */}
      {mode === "edit" ? (
        <div className="flex min-h-0 w-full flex-1 flex-col">
          <CmEditor
            value={content}
            onChange={handleContentChange}
            notesById={notesById}
            onNavigateNote={onNavigateNote}
          />
        </div>
      ) : (
        <div
          className="scrollable min-h-0 flex-1 overflow-y-auto py-5"
          style={{ scrollbarGutter: "stable" }}
        >
          <div className="mx-auto w-full max-w-3xl px-6">
            <MarkdownPreview content={content} notesById={notesById} onNavigateNote={onNavigateNote} />
          </div>
        </div>
      )}

      <DiaryTemplateManagerDialog isOpen={managerOpen} onClose={() => setManagerOpen(false)} />
    </section>
  );
}

// ---------------------------------------------------------------------------
// 模板管理弹层：列表 / 新建 / 编辑（改名+正文）/ 删除，对话框模式照
// AddWebResourceDialog（isOpen/onClose、useDialogFocus、Esc、行内错误）。
// ---------------------------------------------------------------------------

interface DiaryTemplateManagerDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

function DiaryTemplateManagerDialog({
  isOpen,
  onClose,
}: DiaryTemplateManagerDialogProps): JSX.Element | null {
  const titleId = useId();
  const templatesQuery = useDiaryTemplates();
  const saveMutation = useDiaryTemplatesSaveMutation();
  const renameMutation = useDiaryTemplatesRenameMutation();
  const deleteMutation = useDiaryTemplatesDeleteMutation();
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const [editing, setEditing] = useState<DiaryTemplateEditing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<DiaryTemplate | null>(null);
  const wasOpenRef = useRef(false);

  const busy =
    saveMutation.isPending || renameMutation.isPending || deleteMutation.isPending;

  // 仅在「关闭 → 打开」翻转时重置表单，不中断进行中的编辑
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      setEditing(null);
      setError(null);
      setPendingDelete(null);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  // Esc 关闭（二次确认弹层打开或保存中时不关主弹层）
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !busy && pendingDelete === null) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, busy, pendingDelete, onClose]);

  if (!isOpen) {
    return null;
  }

  const templates = templatesQuery.data ?? [];

  const handleStartCreate = () => {
    setError(null);
    setEditing({ oldName: null, originalContent: "", nameDraft: "", contentDraft: "" });
  };

  const handleStartEdit = (template: DiaryTemplate) => {
    setError(null);
    setEditing({
      oldName: template.name,
      originalContent: template.content,
      nameDraft: template.name,
      contentDraft: template.content,
    });
  };

  const handleSave = async () => {
    if (editing === null || busy) {
      return;
    }
    const name = editing.nameDraft.trim();
    if (name === "") {
      setError("模板名不能为空");
      return;
    }
    setError(null);
    try {
      if (editing.oldName === null) {
        // 新建：重名由后端 -2 去重，返回最终名
        await saveMutation.mutateAsync({ name, content: editing.contentDraft });
      } else {
        // 编辑已有模板：先改名（冲突自动 -2，返回最终名），再处理正文
        let finalName = editing.oldName;
        if (name !== editing.oldName) {
          const renamed = await renameMutation.mutateAsync({ name: editing.oldName, newName: name });
          finalName = renamed.name;
        }
        if (editing.contentDraft !== editing.originalContent) {
          // 编辑保存三步（后端 save 恒 -2 去重、无原地覆盖命令）：
          // 1. 新内容先落盘（现名被占用，被去重到 <名>-2）；
          const saved = await saveMutation.mutateAsync({ name: finalName, content: editing.contentDraft });
          if (saved.name !== finalName) {
            // 2. 删旧名文件（旧内容；新内容此时已安全存在）；
            await deleteMutation.mutateAsync(finalName);
            // 3. 把 -2 文件改回现名（现名已空闲，rename 返回最终名）。
            await renameMutation.mutateAsync({ name: saved.name, newName: finalName });
          }
        }
      }
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存模板失败");
    }
  };

  const handleConfirmDelete = async () => {
    if (pendingDelete === null || deleteMutation.isPending) {
      return;
    }
    try {
      await deleteMutation.mutateAsync(pendingDelete.name);
      setPendingDelete(null);
    } catch (err) {
      setPendingDelete(null);
      setError(err instanceof Error ? err.message : "删除模板失败");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
        onClick={busy ? undefined : onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
      >
        {/* 弹窗头部 */}
        <div className="shrink-0 border-b border-border-subtle px-5 py-3.5">
          <h2 id={titleId} className="flex items-center gap-1.5 text-base font-semibold text-fg">
            <DiaryIcon size={16} className="text-accent" />
            <span>日记模板管理</span>
          </h2>
          <p className="mt-0.5 text-xs text-fg-muted">
            新建日记时可选的起始模板，支持 {"{{date}}"} / {"{{weekday}}"} / {"{{time}}"} 占位符
          </p>
        </div>

        {/* 主体：列表或编辑表单 */}
        {editing === null ? (
          <>
            <div
              className="scrollable flex-1 space-y-2 overflow-y-auto p-4"
              style={{ scrollbarGutter: "stable" }}
            >
              <button
                type="button"
                onClick={handleStartCreate}
                className="flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-border px-3 py-2 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
              >
                <span aria-hidden="true" className="text-sm leading-none">+</span>
                <span>新建模板</span>
              </button>
              {templatesQuery.isLoading ? (
                <div className="flex items-center justify-center gap-2 py-6 text-sm text-fg-muted">
                  <SpinnerIcon size={14} />
                  <span>正在读取模板…</span>
                </div>
              ) : templates.length === 0 ? (
                <p className="py-6 text-center text-sm text-fg-muted">
                  暂无日记模板，新建一个作为日记的起始内容
                </p>
              ) : (
                templates.map((template) => (
                  <div
                    key={template.name}
                    className="flex items-center gap-2 rounded-md border border-border-subtle bg-canvas px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm text-fg" title={template.name}>
                        {template.name}
                      </p>
                      <p className="text-[11px] text-fg-muted">
                        {formatFullLocalTime(new Date(template.updatedAt).toISOString())}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleStartEdit(template)}
                      title={`编辑「${template.name}」`}
                      className="shrink-0 rounded p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                    >
                      <EditIcon size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        setPendingDelete(template);
                      }}
                      title={`删除「${template.name}」`}
                      aria-label={`删除模板「${template.name}」`}
                      className="shrink-0 rounded p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-danger"
                    >
                      <TrashIcon size={13} />
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="flex shrink-0 items-center justify-end border-t border-border-subtle bg-list/70 px-5 py-3">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
              >
                关闭
              </button>
            </div>
          </>
        ) : (
          <>
            <div
              className="scrollable flex-1 space-y-4 overflow-y-auto p-5"
              style={{ scrollbarGutter: "stable" }}
            >
              <div>
                <label
                  htmlFor={`${titleId}-name`}
                  className="mb-1 block text-xs font-medium text-fg-secondary"
                >
                  模板名 <span className="text-danger">*</span>
                </label>
                <input
                  id={`${titleId}-name`}
                  type="text"
                  value={editing.nameDraft}
                  onChange={(event) => {
                    setEditing((prev) => (prev === null ? prev : { ...prev, nameDraft: event.target.value }));
                    setError(null);
                  }}
                  placeholder="如：晨间复盘"
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
                />
              </div>
              <div>
                <label
                  htmlFor={`${titleId}-content`}
                  className="mb-1 block text-xs font-medium text-fg-secondary"
                >
                  模板内容（Markdown）
                </label>
                <textarea
                  id={`${titleId}-content`}
                  rows={10}
                  value={editing.contentDraft}
                  onChange={(event) => {
                    setEditing((prev) => (prev === null ? prev : { ...prev, contentDraft: event.target.value }));
                    setError(null);
                  }}
                  placeholder={"# {{date}} {{weekday}}\n\n开始于 {{time}}\n\n- "}
                  className="w-full resize-none rounded-md border border-border bg-elevated px-2.5 py-1.5 font-mono text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
                />
                <p className="mt-1 text-[11px] text-fg-muted">
                  占位符在套用时替换：{"{{date}}"} → 当天日期、{"{{weekday}}"} → 中文星期、{"{{time}}"} → 创建时刻
                </p>
              </div>
              {error ? (
                <p
                  className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
                  role="alert"
                >
                  {error}
                </p>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle bg-list/70 px-5 py-3">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setEditing(null);
                  setError(null);
                }}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                disabled={editing.nameDraft.trim() === "" || busy}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {busy ? (
                  <>
                    <SpinnerIcon size={13} />
                    <span>正在保存…</span>
                  </>
                ) : (
                  <span>保存模板</span>
                )}
              </button>
            </div>
          </>
        )}
      </div>

      {/* 删除二次确认（嵌套于管理弹层之上，Esc 仅关确认层） */}
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title="删除日记模板"
        description={
          pendingDelete === null
            ? ""
            : `删除日记模板「${pendingDelete.name}」？删除后不可恢复。`
        }
        isLoading={deleteMutation.isPending}
        onClose={() => setPendingDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingDelete(null),
          },
          {
            label: "删除",
            variant: "danger",
            onClick: () => void handleConfirmDelete(),
          },
        ]}
      />
    </div>
  );
}
