import { useWorkspaceViewMotion } from "../hooks/useWorkspaceViewMotion";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useCreateNote,
  useDeleteTemplate,
  useScrollProgress,
  useTagStyle,
  useTemplates,
  useUpsertTemplate,
} from "../hooks";
import {
  EDITOR_MODE_OPTIONS,
  KIND_LABELS,
  KIND_OPTIONS,
  type EditorMode,
  type GridDensity,
} from "../lib/constants";
import { normalizeTags } from "../lib/format";
import { createDefaultTableDocument, serializeTableDocument } from "../lib/tableDoc";
import type { NoteKind, NoteSummary, NoteTemplate } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  ArrowLeftIcon,
  CardIcon,
  CopyIcon,
  DocumentIcon,
  EditIcon,
  ExternalLinkIcon,
  GridCompactIcon,
  LayoutGridIcon,
  PanelLeftIcon,
  PlusIcon,
  SaveIcon,
  SearchIcon,
  SpinnerIcon,
  TableIcon,
  TrashIcon,
  XIcon,
} from "./Icons";
import { MarkdownPreview } from "./MarkdownPreview";
import { ScrollProgressBar } from "./ScrollProgressBar";
import {
  ensureTableTemplateContent,
  TableTemplateEditor,
  TableTemplatePreview,
} from "./TableTemplateComponents";
import { TagInput } from "./TagInput";

interface TemplatesViewProps {
  notesById: Map<string, NoteSummary>;
  gridDensity: GridDensity;
  onGridDensityChange: (density: GridDensity) => void;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  onCreatedNote: (noteId: string) => void;
  onNavigateNote: (noteId: string) => void;
}

type TemplateKindFilter = "all" | NoteKind;

const TEMPLATE_KIND_SEGMENTS: { value: TemplateKindFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "card", label: KIND_LABELS.card },
  { value: "long", label: KIND_LABELS.long },
  { value: "table", label: KIND_LABELS.table },
];

function KindIcon({ kind, size = 12 }: { kind: NoteKind; size?: number }): JSX.Element {
  if (kind === "card") {
    return <CardIcon size={size} />;
  }
  if (kind === "table") {
    return <TableIcon size={size} />;
  }
  return <DocumentIcon size={size} />;
}

function isLikelyTableJson(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      Array.isArray((parsed as { columns?: unknown }).columns)
    );
  } catch {
    return false;
  }
}

/** 独立「模板」工作区：支持网格浏览、自定义新建/编辑（含表格可视化配置）、复制、删除与直接复用。 */
export function TemplatesView({
  notesById,
  gridDensity,
  onGridDensityChange,
  isFocusMode,
  onToggleFocusMode,
  onCreatedNote,
  onNavigateNote,
}: TemplatesViewProps): JSX.Element {
  const templatesQuery = useTemplates(true);
  const upsertMutation = useUpsertTemplate();
  const deleteMutation = useDeleteTemplate();
  const createNoteMutation = useCreateNote();
  const { getTagPillProps } = useTagStyle();

  const [kindFilter, setKindFilter] = useState<TemplateKindFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<NoteTemplate | null>(null);
  const [menuState, setMenuState] = useState<{
    template: NoteTemplate;
    x: number;
    y: number;
  } | null>(null);

  // 编辑态（editingOpen === true 时显示全宽编辑器）
  const [editingOpen, setEditingOpen] = useState(false);
  const [editingFileName, setEditingFileName] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftKind, setDraftKind] = useState<NoteKind>("card");
  const [draftTags, setDraftTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [draftContent, setDraftContent] = useState("");
  // D7 模式简化：模板编辑器同为编辑/预览两态（旧三分栏已移除）
  const [markdownMode, setMarkdownMode] = useState<EditorMode>("edit");
  const markdownModeRef = useRef<HTMLDivElement>(null);
  useWorkspaceViewMotion(markdownModeRef, markdownMode);
  /** 类型从 card/long 暂切到 table 时保留原 Markdown，切回时恢复 */
  const markdownBufferRef = useRef("");

  const scrollRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const templates = useMemo(() => templatesQuery.data ?? [], [templatesQuery.data]);

  const filteredTemplates = useMemo(() => {
    const keyword = searchQuery.trim().toLowerCase();
    return templates.filter((tpl) => {
      if (kindFilter !== "all" && tpl.kind !== kindFilter) {
        return false;
      }
      if (keyword === "") {
        return true;
      }
      return (
        tpl.name.toLowerCase().includes(keyword) ||
        tpl.tags.some((t) => t.toLowerCase().includes(keyword)) ||
        (tpl.kind !== "table" && tpl.content.toLowerCase().includes(keyword))
      );
    });
  }, [templates, kindFilter, searchQuery]);

  const scrollProgress = useScrollProgress(
    scrollRef,
    `${filteredTemplates.length}:${gridDensity}:${templatesQuery.isLoading}`,
  );

  // 右键菜单外部点击 / Esc 关闭
  useEffect(() => {
    if (!menuState) {
      return;
    }
    const handleOutside = (event: MouseEvent) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        !menuRef.current.contains(event.target)
      ) {
        setMenuState(null);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuState(null);
      }
    };
    window.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleKey);
    };
  }, [menuState]);

  const openNewEditor = (kind: NoteKind) => {
    setActionError(null);
    setStatusMessage(null);
    setEditingFileName(null);
    setDraftName(
      kind === "table"
        ? "新建表格模板"
        : kind === "long"
          ? "新建长笔记模板"
          : "新建卡片模板",
    );
    setDraftKind(kind);
    setDraftTags([]);
    setTagDraft("");
    markdownBufferRef.current = "";
    setDraftContent(
      kind === "table" ? serializeTableDocument(createDefaultTableDocument()) : "",
    );
    setMarkdownMode("edit");
    setEditingOpen(true);
  };

  const openEditEditor = (tpl: NoteTemplate) => {
    setActionError(null);
    setStatusMessage(null);
    setEditingFileName(tpl.fileName);
    setDraftName(tpl.name);
    setDraftKind(tpl.kind);
    setDraftTags(tpl.tags);
    setTagDraft("");
    markdownBufferRef.current = tpl.kind === "table" ? "" : tpl.content;
    setDraftContent(
      tpl.kind === "table" ? ensureTableTemplateContent(tpl.content) : tpl.content,
    );
    setMarkdownMode("edit");
    setEditingOpen(true);
  };

  const handleSwitchDraftKind = (nextKind: NoteKind) => {
    if (nextKind === draftKind) {
      return;
    }
    if (nextKind === "table") {
      if (!isLikelyTableJson(draftContent)) {
        markdownBufferRef.current = draftContent;
        setDraftContent(serializeTableDocument(createDefaultTableDocument()));
      }
    } else if (draftKind === "table") {
      setDraftContent(markdownBufferRef.current);
    }
    setDraftKind(nextKind);
  };

  const handleSaveTemplate = useCallback(async () => {
    const cleanName = draftName.trim();
    if (cleanName === "" || upsertMutation.isPending) {
      setActionError("模板名称不能为空");
      return;
    }
    setActionError(null);
    setStatusMessage(null);
    const normalizedContent =
      draftKind === "table" ? ensureTableTemplateContent(draftContent) : draftContent;
    try {
      const saved = await upsertMutation.mutateAsync({
        fileName: editingFileName,
        name: cleanName,
        kind: draftKind,
        tags: normalizeTags(draftTags),
        content: normalizedContent,
      });
      setEditingFileName(saved.fileName);
      setDraftName(saved.name);
      setStatusMessage("模板已保存");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "保存模板失败");
    }
  }, [draftName, draftKind, draftTags, draftContent, editingFileName, upsertMutation]);

  // 编辑态支持 Ctrl+S 保存
  useEffect(() => {
    if (!editingOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void handleSaveTemplate();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [editingOpen, handleSaveTemplate]);

  const handleUseTemplate = async (tpl: {
    name: string;
    kind: NoteKind;
    tags: string[];
    content: string;
  }) => {
    if (createNoteMutation.isPending) {
      return;
    }
    setActionError(null);
    try {
      const content =
        tpl.kind === "table" ? ensureTableTemplateContent(tpl.content) : tpl.content;
      const created = await createNoteMutation.mutateAsync({
        kind: tpl.kind,
        title: tpl.name.trim() || KIND_LABELS[tpl.kind],
        content,
        tags: tpl.tags,
      });
      onCreatedNote(created.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "使用模板创建失败");
    }
  };

  const handleDuplicateTemplate = async (tpl: NoteTemplate) => {
    if (upsertMutation.isPending) {
      return;
    }
    setActionError(null);
    try {
      await upsertMutation.mutateAsync({
        fileName: null,
        name: `${tpl.name} 副本`,
        kind: tpl.kind,
        tags: tpl.tags,
        content: tpl.content,
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "复制模板失败");
    }
  };

  const handleConfirmDelete = async () => {
    const target = pendingDelete;
    if (!target || deleteMutation.isPending) {
      return;
    }
    setActionError(null);
    try {
      await deleteMutation.mutateAsync(target.fileName);
      if (editingOpen && editingFileName === target.fileName) {
        setEditingOpen(false);
        setEditingFileName(null);
      }
      setPendingDelete(null);
    } catch (err) {
      setPendingDelete(null);
      setActionError(err instanceof Error ? err.message : "删除模板失败");
    }
  };

  const gridColsClass =
    gridDensity === "compact"
      ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3"
      : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-4";

  // =========================================================================
  // 视图 2：全宽自定义模板编辑器（新建 / 编辑）
  // =========================================================================
  if (editingOpen) {
    const editingTargetMeta =
      editingFileName !== null
        ? templates.find((item) => item.fileName === editingFileName) ?? null
        : null;

    return (
      <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={onToggleFocusMode}
              title={isFocusMode ? "展开侧栏" : "收起侧栏"}
              aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
              className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <PanelLeftIcon size={16} />
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingOpen(false);
                setActionError(null);
                setStatusMessage(null);
              }}
              title="返回模板列表"
              aria-label="返回模板列表"
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
            >
              <ArrowLeftIcon size={15} />
              <span>返回模板列表</span>
            </button>
            <CopyIcon size={15} className="shrink-0 text-accent" />
            <h2 className="truncate text-sm font-semibold text-fg">
              {editingFileName === null ? "新建模板" : `编辑模板 · ${draftName || editingFileName}`}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {actionError ? (
              <span className="text-xs text-danger" role="alert">
                {actionError}
              </span>
            ) : statusMessage ? (
              <span className="text-xs text-success">{statusMessage}</span>
            ) : null}

            <button
              type="button"
              disabled={createNoteMutation.isPending}
              onClick={() =>
                void handleUseTemplate({
                  name: draftName.trim() || KIND_LABELS[draftKind],
                  kind: draftKind,
                  tags: normalizeTags(draftTags),
                  content: draftContent,
                })
              }
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
            >
              <ExternalLinkIcon size={13} />
              <span>使用此模板新建</span>
            </button>

            {editingFileName !== null ? (
              <button
                type="button"
                disabled={deleteMutation.isPending}
                onClick={() =>
                  setPendingDelete(
                    editingTargetMeta ?? {
                      fileName: editingFileName,
                      name: draftName || editingFileName,
                      kind: draftKind,
                      tags: draftTags,
                      content: draftContent,
                    },
                  )
                }
                title="删除模板"
                aria-label="删除模板"
                className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-danger-soft hover:text-danger disabled:opacity-40"
              >
                <TrashIcon size={14} />
              </button>
            ) : null}

            <button
              type="button"
              disabled={draftName.trim() === "" || upsertMutation.isPending}
              onClick={() => void handleSaveTemplate()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {upsertMutation.isPending ? <SpinnerIcon size={13} /> : <SaveIcon size={13} />}
              <span>{upsertMutation.isPending ? "保存中…" : "保存模板"}</span>
            </button>
          </div>
        </header>

        {/* 元信息配置：名称 + 类型 + 默认标签 */}
        <div className="shrink-0 space-y-3 border-b border-border-subtle bg-list/60 px-6 py-4">
          <div className="flex flex-wrap items-center gap-4">
            <div className="flex min-w-[240px] flex-1 items-center gap-2">
              <label
                htmlFor="tpl-editor-name"
                className="shrink-0 text-xs font-medium text-fg-secondary"
              >
                模板名称
              </label>
              <input
                id="tpl-editor-name"
                type="text"
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
                placeholder="输入模板名称…"
                className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm font-medium text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-fg-secondary">模板类型</span>
              <div
                role="group"
                aria-label="模板类型"
                className="inline-flex rounded-md border border-border bg-subtle p-0.5"
              >
                {KIND_OPTIONS.map((opt) => {
                  const active = draftKind === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => handleSwitchDraftKind(opt.value)}
                      className={`inline-flex items-center gap-1 rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                        active
                          ? "bg-elevated text-fg shadow-sm"
                          : "text-fg-muted hover:text-fg"
                      }`}
                    >
                      <KindIcon kind={opt.value} size={12} />
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {draftKind !== "table" ? (
              <div
                role="group"
                aria-label="模板正文模式"
                className="inline-flex rounded-md border border-border bg-subtle p-0.5"
              >
                {EDITOR_MODE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setMarkdownMode(opt.value)}
                    className={`rounded-[5px] px-2 py-1 text-xs transition-colors ${
                      markdownMode === opt.value
                        ? "bg-elevated font-medium text-fg shadow-sm"
                        : "text-fg-muted hover:text-fg"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="flex items-center gap-2 rounded-lg border border-border-subtle bg-canvas px-3 py-2">
            <span className="shrink-0 text-[11px] font-medium text-fg-muted">默认标签</span>
            <div className="min-w-0 flex-1">
              <TagInput
                tags={draftTags}
                onTagsChange={setDraftTags}
                draft={tagDraft}
                onDraftChange={setTagDraft}
              />
            </div>
          </div>
        </div>

        {/* 模板内容编辑区 */}
        {draftKind === "table" ? (
          <TableTemplateEditor content={draftContent} onChange={setDraftContent} />
        ) : (
          <div ref={markdownModeRef} className="flex min-h-0 flex-1 overflow-hidden">
            {markdownMode !== "preview" ? (
              <div className="flex min-h-0 flex-1 flex-col">
                <textarea
                  value={draftContent}
                  onChange={(event) => setDraftContent(event.target.value)}
                  placeholder="在此编写模板初始 Markdown 内容（支持标题、列表、占位提示等）…"
                  aria-label="模板 Markdown 正文"
                  className="scrollable h-full w-full flex-1 resize-none bg-canvas p-6 font-mono text-sm leading-relaxed text-fg placeholder:text-fg-muted focus:outline-none"
                />
              </div>
            ) : null}
            {markdownMode !== "edit" ? (
              <div
                className="scrollable min-h-0 flex-1 overflow-y-auto bg-canvas p-6"
                style={{ scrollbarGutter: "stable" }}
              >
                <div className="mx-auto max-w-3xl markdown-prose--card">
                  {draftContent.trim() === "" ? (
                    <p className="text-xs italic text-fg-muted">（暂无内容，左侧输入即可实时预览）</p>
                  ) : (
                    <MarkdownPreview
                      content={draftContent}
                      notesById={notesById}
                      onNavigateNote={onNavigateNote}
                    />
                  )}
                </div>
              </div>
            ) : null}
          </div>
        )}

        <ConfirmDialog
          isOpen={pendingDelete !== null}
          title={`删除模板「${pendingDelete?.name ?? ""}」？`}
          description="将删除模板文件本身，已用该模板创建的笔记与表格不受影响。此操作不可撤销。"
          isLoading={deleteMutation.isPending}
          onClose={() => setPendingDelete(null)}
          actions={[
            { label: "取消", variant: "ghost", onClick: () => setPendingDelete(null) },
            { label: "确认删除", variant: "danger", onClick: () => void handleConfirmDelete() },
          ]}
        />
      </section>
    );
  }

  // =========================================================================
  // 视图 1：模板网格总览
  // =========================================================================
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4">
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
          <CopyIcon size={16} className="text-accent" />
          <h1 className="truncate text-sm font-semibold text-fg">模板</h1>
          <span className="rounded-full bg-subtle px-2 py-0.5 text-[11px] font-medium tabular-nums text-fg-secondary">
            {filteredTemplates.length} / {templates.length}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <div
            role="group"
            aria-label="网格密度"
            className="inline-flex rounded-md border border-border bg-subtle p-0.5"
          >
            <button
              type="button"
              onClick={() => onGridDensityChange("comfortable")}
              title="舒适密度"
              aria-label="舒适密度"
              aria-pressed={gridDensity === "comfortable"}
              className={`rounded-[5px] p-1 transition-colors ${
                gridDensity === "comfortable"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              <LayoutGridIcon size={14} />
            </button>
            <button
              type="button"
              onClick={() => onGridDensityChange("compact")}
              title="紧凑密度"
              aria-label="紧凑密度"
              aria-pressed={gridDensity === "compact"}
              className={`rounded-[5px] p-1 transition-colors ${
                gridDensity === "compact"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              <GridCompactIcon size={14} />
            </button>
          </div>

          <button
            type="button"
            onClick={() =>
              openNewEditor(kindFilter === "all" ? "card" : kindFilter)
            }
            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90"
          >
            <PlusIcon size={13} />
            <span>新建模板</span>
          </button>
        </div>
      </header>

      {/* 搜索与类型分段工具条 */}
      <div className="shrink-0 border-b border-border-subtle bg-list/60 px-6 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-60">
              <SearchIcon
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="搜索模板名称、标签或内容…"
                aria-label="搜索模板"
                className="w-full rounded-md border border-border bg-elevated py-1 pl-8 pr-7 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
              {searchQuery.trim() !== "" ? (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="清空搜索"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                >
                  <XIcon size={12} />
                </button>
              ) : null}
            </div>

            <div
              role="group"
              aria-label="按类型筛选模板"
              className="inline-flex rounded-md border border-border bg-elevated p-0.5"
            >
              {TEMPLATE_KIND_SEGMENTS.map((seg) => (
                <button
                  key={seg.value}
                  type="button"
                  onClick={() => setKindFilter(seg.value)}
                  className={`rounded-[5px] px-2.5 py-0.5 text-xs transition-colors ${
                    kindFilter === seg.value
                      ? "bg-subtle font-medium text-fg"
                      : "text-fg-secondary hover:text-fg"
                  }`}
                >
                  {seg.label}
                </button>
              ))}
            </div>
          </div>

          {actionError ? (
            <span className="text-xs text-danger" role="alert">
              {actionError}
            </span>
          ) : null}
        </div>
      </div>

      <ScrollProgressBar
        progress={scrollProgress.progress}
        scrollable={scrollProgress.scrollable}
        onSeek={scrollProgress.seekTo}
        label="模板列表滚动进度"
      />

      {/* 模板网格内容区 */}
      <div
        ref={scrollRef}
        onScroll={scrollProgress.handleScroll}
        className="scrollable flex-1 overflow-y-auto p-6"
        style={{ scrollbarGutter: "stable" }}
      >
        {templatesQuery.isLoading ? (
          <div className={`grid ${gridColsClass}`}>
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="h-44 animate-pulse rounded-lg border border-border-subtle bg-list p-4"
              />
            ))}
          </div>
        ) : templatesQuery.error ? (
          <div className="mx-auto max-w-lg rounded-lg border border-danger/30 bg-danger-soft p-4 text-sm text-danger">
            加载模板失败：
            {templatesQuery.error instanceof Error
              ? templatesQuery.error.message
              : "未知错误"}
          </div>
        ) : templates.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div className="-mt-20 max-w-md text-center">
              <CopyIcon size={36} className="mx-auto text-fg-muted" />
              <p className="mt-3 text-sm font-medium text-fg">
                还没有自定义模板
              </p>
              <p className="mt-1 text-xs leading-relaxed text-fg-muted">
                为常用的卡片、长笔记或结构化表格创建模板，后续新建时一键套用；也可以从已有笔记/表格顶栏「存为模板」。
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => openNewEditor("card")}
                  className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm hover:opacity-90"
                >
                  <CardIcon size={13} />
                  <span>新建卡片模板</span>
                </button>
                <button
                  type="button"
                  onClick={() => openNewEditor("long")}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg"
                >
                  <DocumentIcon size={13} />
                  <span>新建长笔记模板</span>
                </button>
                <button
                  type="button"
                  onClick={() => openNewEditor("table")}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg"
                >
                  <TableIcon size={13} />
                  <span>新建表格模板</span>
                </button>
              </div>
            </div>
          </div>
        ) : filteredTemplates.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div className="-mt-20 text-center">
              <p className="text-sm text-fg-secondary">没有匹配的模板</p>
              <button
                type="button"
                onClick={() => {
                  setKindFilter("all");
                  setSearchQuery("");
                }}
                className="mt-3 rounded-md border border-border bg-elevated px-3.5 py-1.5 text-xs font-medium text-fg hover:bg-hover"
              >
                重置筛选
              </button>
            </div>
          </div>
        ) : (
          <div className={`grid ${gridColsClass}`}>
            {filteredTemplates.map((tpl) => {
              const isCard = tpl.kind === "card";
              const isTable = tpl.kind === "table";
              const isCompact = gridDensity === "compact";

              return (
                <div
                  key={tpl.fileName}
                  role="button"
                  tabIndex={0}
                  onClick={() => openEditEditor(tpl)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setMenuState({
                      template: tpl,
                      x: Math.min(event.clientX, window.innerWidth - 196),
                      y: Math.min(event.clientY, window.innerHeight - 170),
                    });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      openEditEditor(tpl);
                    }
                  }}
                  className={`group flex cursor-pointer flex-col justify-between rounded-lg border border-border bg-elevated text-left shadow-sm transition-all hover:border-accent/50 hover:shadow-md ${
                    isCompact ? "p-3.5" : "p-4"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                          isCard
                            ? "bg-card-soft text-card"
                            : isTable
                              ? "bg-table-soft text-table"
                              : "bg-long-soft text-long"
                        }`}
                      >
                        <KindIcon kind={tpl.kind} size={11} />
                        {KIND_LABELS[tpl.kind]}
                      </span>
                    </div>

                    <h2
                      className={`mt-2 line-clamp-1 font-semibold leading-snug text-fg group-hover:text-accent ${
                        isCompact ? "text-[13px]" : "text-sm"
                      }`}
                      title={tpl.name}
                    >
                      {tpl.name}
                    </h2>

                    <div
                      className={`mt-2 overflow-hidden rounded-md border border-border-subtle bg-canvas p-2.5 ${
                        isCompact ? "h-32" : "h-44"
                      }`}
                    >
                      {isTable ? (
                        <TableTemplatePreview
                          content={tpl.content}
                          maxRows={isCompact ? 3 : 4}
                          maxCols={isCompact ? 3 : 4}
                          compact={isCompact}
                        />
                      ) : tpl.content.trim() === "" ? (
                        <div className="flex h-full items-center justify-center text-center">
                          <span className="text-[11px] italic text-fg-muted">
                            （空模板内容）
                          </span>
                        </div>
                      ) : (
                        <div className="markdown-prose--card h-full overflow-hidden">
                          <MarkdownPreview
                            content={tpl.content}
                            notesById={notesById}
                            onNavigateNote={onNavigateNote}
                          />
                        </div>
                      )}
                    </div>

                    {tpl.tags.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {tpl.tags.slice(0, 4).map((tag) => {
                          const pill = getTagPillProps(tag);
                          return (
                            <span
                              key={tag}
                              style={pill.style}
                              className={`inline-block max-w-[100px] truncate rounded-full border px-1.5 py-0 text-[10px] ${pill.className}`}
                            >
                              #{tag}
                            </span>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>

                  {/* 底栏操作：使用模板 + 编辑/复制/删除 */}
                  <div className="mt-3 flex items-center justify-between gap-2 border-t border-border-subtle pt-2.5">
                    <button
                      type="button"
                      disabled={createNoteMutation.isPending}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleUseTemplate(tpl);
                      }}
                      className="inline-flex items-center gap-1 rounded-md bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent hover:text-accent-fg disabled:opacity-50"
                    >
                      <PlusIcon size={12} />
                      <span>使用模板</span>
                    </button>

                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          openEditEditor(tpl);
                        }}
                        title={`编辑模板「${tpl.name}」`}
                        aria-label={`编辑模板「${tpl.name}」`}
                        className="rounded p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                      >
                        <EditIcon size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleDuplicateTemplate(tpl);
                        }}
                        title={`复制模板「${tpl.name}」`}
                        aria-label={`复制模板「${tpl.name}」`}
                        className="rounded p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                      >
                        <CopyIcon size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={(event) => {
                          event.stopPropagation();
                          setPendingDelete(tpl);
                        }}
                        title={`删除模板「${tpl.name}」`}
                        aria-label={`删除模板「${tpl.name}」`}
                        className="rounded p-1.5 text-fg-muted transition-colors hover:bg-danger-soft hover:text-danger"
                      >
                        <TrashIcon size={13} />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 右键菜单 */}
      {menuState ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="模板操作"
          className="fixed z-50 w-44 rounded-lg border border-border bg-elevated p-1 shadow-lg"
          style={{ left: menuState.x, top: menuState.y }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = menuState.template;
              setMenuState(null);
              void handleUseTemplate(target);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <ExternalLinkIcon size={13} />
            <span>使用此模板新建</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = menuState.template;
              setMenuState(null);
              openEditEditor(target);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <EditIcon size={13} />
            <span>编辑模板</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = menuState.template;
              setMenuState(null);
              void handleDuplicateTemplate(target);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <CopyIcon size={13} />
            <span>复制模板</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = menuState.template;
              setMenuState(null);
              setPendingDelete(target);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-danger transition-colors hover:bg-danger-soft"
          >
            <TrashIcon size={13} />
            <span>删除模板</span>
          </button>
        </div>
      ) : null}

      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={`删除模板「${pendingDelete?.name ?? ""}」？`}
        description="将删除模板文件本身，已用该模板创建的笔记与表格不受影响。此操作不可撤销。"
        isLoading={deleteMutation.isPending}
        onClose={() => setPendingDelete(null)}
        actions={[
          { label: "取消", variant: "ghost", onClick: () => setPendingDelete(null) },
          { label: "确认删除", variant: "danger", onClick: () => void handleConfirmDelete() },
        ]}
      />
    </div>
  );
}
