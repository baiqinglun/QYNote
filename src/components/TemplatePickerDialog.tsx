import { useWorkspaceViewMotion } from "../hooks/useWorkspaceViewMotion";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  useCreateNote,
  useDeleteTemplate,
  useDialogFocus,
  useTemplates,
  useUpsertTemplate,
} from "../hooks";
import { KIND_LABELS, KIND_OPTIONS } from "../lib/constants";
import { createDefaultTableDocument, serializeTableDocument } from "../lib/tableDoc";
import type { NoteKind, NoteSummary, NoteTemplate } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  CardIcon,
  DocumentIcon,
  EditIcon,
  ExternalLinkIcon,
  PlusIcon,
  SpinnerIcon,
  TableIcon,
  TrashIcon,
  XIcon,
} from "./Icons";
import { MarkdownPreview } from "./MarkdownPreview";
import {
  ensureTableTemplateContent,
  TableTemplatePreview,
} from "./TableTemplateComponents";

interface TemplatePickerDialogProps {
  isOpen: boolean;
  /** 预览中笔记链接渲染所需（模板正文一般无内链，透传保持一致行为） */
  notesById: Map<string, NoteSummary>;
  initialKindFilter?: "all" | NoteKind;
  onManageInWorkspace?: () => void;
  onClose: () => void;
  /** 从模板创建成功后回调：App 走既有选中链路打开新笔记（保留未保存保护） */
  onCreated: (noteId: string) => void;
  /** 预览中笔记链接点击（App 决定是否先关弹层再跳转） */
  onNavigateNote: (id: string) => void;
}

type PickerMode = "select" | "manage";

function KindBadge({ template }: { template: NoteTemplate }): JSX.Element {
  const isCard = template.kind === "card";
  const isTable = template.kind === "table";
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
        isCard
          ? "bg-card-soft text-card"
          : isTable
            ? "bg-table-soft text-table"
            : "bg-long-soft text-long"
      }`}
    >
      {isCard ? (
        <CardIcon size={10} />
      ) : isTable ? (
        <TableIcon size={10} />
      ) : (
        <DocumentIcon size={10} />
      )}
      {KIND_LABELS[template.kind]}
    </span>
  );
}

/**
 * 模板对话框（选择 / 管理双态，弹层骨架参照 ImportNotesDialog）：
 * - 选择态：左列表（名称+类型徽标+标签）右 Markdown 预览；底部标题输入 + 「使用模板」；
 *   使用 = 组装一次 create_note（复用 useCreateNote，含 ai-memory 与列表刷新）。
 * - 管理态：新建空白模板（名称输入）、行内重命名、删除（ConfirmDialog）。
 */
export function TemplatePickerDialog({
  isOpen,
  notesById,
  initialKindFilter = "all",
  onManageInWorkspace,
  onClose,
  onCreated,
  onNavigateNote,
}: TemplatePickerDialogProps): JSX.Element | null {
  const titleId = useId();
  const templatesQuery = useTemplates(isOpen);
  const createMutation = useCreateNote();
  const upsertMutation = useUpsertTemplate();
  const deleteMutation = useDeleteTemplate();
  /** 焦点管理：打开时移入弹层、关闭时归还（与 ConfirmDialog 同款） */
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const templates = useMemo(() => templatesQuery.data ?? [], [templatesQuery.data]);

  const [mode, setMode] = useState<PickerMode>("select");
  const modeContentRef = useRef<HTMLDivElement>(null);
  useWorkspaceViewMotion(modeContentRef, mode);
  const [kindFilter, setKindFilter] = useState<"all" | NoteKind>(initialKindFilter);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  // 管理态局部状态：新建表单 / 行内重命名 / 删除确认
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<NoteKind>("card");
  const [renamingFile, setRenamingFile] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [pendingDelete, setPendingDelete] = useState<NoteTemplate | null>(null);
  /** 重命名提交中标记：blur 与 Enter 双触发时去重 */
  const committingRenameRef = useRef(false);

  const filteredTemplates = useMemo(
    () =>
      kindFilter === "all"
        ? templates
        : templates.filter((template) => template.kind === kindFilter),
    [templates, kindFilter],
  );

  // 每次打开重置弹层局部状态
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setMode("select");
    setKindFilter(initialKindFilter);
    setSelectedFile(null);
    setTitleDraft("");
    setActionError(null);
    setCreating(false);
    setNewName("");
    setNewKind(initialKindFilter === "all" ? "card" : initialKindFilter);
    setRenamingFile(null);
    setRenameDraft("");
    setPendingDelete(null);
  }, [isOpen, initialKindFilter]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      // 删除确认框打开时 Esc 交给 ConfirmDialog 自身处理（只关确认框，不关本弹层）
      if (event.key === "Escape" && !createMutation.isPending && pendingDelete === null) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, createMutation.isPending, pendingDelete, onClose]);

  const selected = useMemo(
    () => templates.find((template) => template.fileName === selectedFile) ?? null,
    [templates, selectedFile],
  );

  if (!isOpen) {
    return null;
  }

  const isBusy = createMutation.isPending || upsertMutation.isPending || deleteMutation.isPending;

  const handleSelect = (template: NoteTemplate) => {
    setSelectedFile(template.fileName);
    setTitleDraft(template.name);
  };

  /** 使用模板 = 组装一次 create_note（零后端新逻辑，design.md §4） */
  const handleUseTemplate = async () => {
    if (!selected || createMutation.isPending) {
      return;
    }
    const title = titleDraft.trim() !== "" ? titleDraft.trim() : selected.name;
    const content =
      selected.kind === "table"
        ? ensureTableTemplateContent(selected.content)
        : selected.content;
    setActionError(null);
    try {
      const created = await createMutation.mutateAsync({
        kind: selected.kind,
        title,
        content,
        tags: selected.tags,
      });
      onClose();
      onCreated(created.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "创建笔记失败");
    }
  };

  const handleCreateTemplate = async () => {
    const name = newName.trim();
    if (name === "" || upsertMutation.isPending) {
      return;
    }
    setActionError(null);
    try {
      const saved = await upsertMutation.mutateAsync({
        fileName: null,
        name,
        kind: newKind,
        tags: [],
        content:
          newKind === "table"
            ? serializeTableDocument(createDefaultTableDocument())
            : "",
      });
      setCreating(false);
      setNewName("");
      setMode("select");
      setKindFilter("all");
      setSelectedFile(saved.fileName);
      setTitleDraft(saved.name);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "新建模板失败");
    }
  };

  const startRename = (template: NoteTemplate) => {
    setRenamingFile(template.fileName);
    setRenameDraft(template.name);
  };

  const cancelRename = () => {
    setRenamingFile(null);
    setRenameDraft("");
  };

  const commitRename = async () => {
    if (committingRenameRef.current) {
      return;
    }
    const file = renamingFile;
    const name = renameDraft.trim();
    cancelRename();
    const target = templates.find((template) => template.fileName === file);
    if (!target || file === null || name === "" || name === target.name) {
      return;
    }
    committingRenameRef.current = true;
    setActionError(null);
    try {
      const saved = await upsertMutation.mutateAsync({
        fileName: file,
        name,
        kind: target.kind,
        tags: target.tags,
        content: target.content,
      });
      if (selectedFile === file) {
        setSelectedFile(saved.fileName);
        setTitleDraft(saved.name);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "重命名失败");
    } finally {
      committingRenameRef.current = false;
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
      if (selectedFile === target.fileName) {
        setSelectedFile(null);
        setTitleDraft("");
      }
      setPendingDelete(null);
    } catch (err) {
      setPendingDelete(null);
      setActionError(err instanceof Error ? err.message : "删除模板失败");
    }
  };

  const renderTemplateList = (manage: boolean) => (
    <ul className="scrollable flex h-full flex-col gap-1 overflow-y-auto p-1.5" style={{ scrollbarGutter: "stable" }}>
      {filteredTemplates.length === 0 ? (
        <li className="px-2 py-6 text-center text-xs text-fg-muted">
          当前类型下暂无模板
        </li>
      ) : null}
      {filteredTemplates.map((template) => {
        const active = template.fileName === selectedFile;
        const renaming = renamingFile === template.fileName;
        if (renaming) {
          return (
            <li key={template.fileName}>
              <div className="flex items-center gap-1.5 rounded-md bg-elevated px-2 py-1.5 ring-1 ring-accent">
                <input
                  type="text"
                  value={renameDraft}
                  autoFocus
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onBlur={() => void commitRename()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void commitRename();
                    } else if (event.key === "Escape") {
                      // 阻止冒泡到 window：Esc 只取消重命名，不关闭整个弹层
                      event.preventDefault();
                      event.stopPropagation();
                      cancelRename();
                    }
                  }}
                  aria-label="模板名称"
                  className="min-w-0 flex-1 bg-transparent text-xs text-fg focus:outline-none"
                />
              </div>
            </li>
          );
        }
        if (manage) {
          return (
            <li
              key={template.fileName}
              className={`group flex items-center gap-1.5 rounded-md px-2 py-1.5 transition-colors ${
                active ? "bg-elevated ring-1 ring-border" : "hover:bg-hover"
              }`}
            >
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg" title={template.name}>
                    {template.name}
                  </span>
                  <KindBadge template={template} />
                </div>
                {template.tags.length > 0 ? (
                  <span className="truncate text-[10px] text-fg-muted">
                    {template.tags.map((tag) => `#${tag}`).join(" ")}
                  </span>
                ) : null}
              </div>
              <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                <button
                  type="button"
                  title={`重命名「${template.name}」`}
                  aria-label={`重命名模板「${template.name}」`}
                  onClick={() => startRename(template)}
                  className="rounded p-0.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <EditIcon size={12} />
                </button>
                <button
                  type="button"
                  title={`删除模板「${template.name}」`}
                  aria-label={`删除模板「${template.name}」`}
                  onClick={() => setPendingDelete(template)}
                  className="rounded p-0.5 text-fg-muted transition-colors hover:bg-hover hover:text-danger"
                >
                  <TrashIcon size={12} />
                </button>
              </span>
            </li>
          );
        }
        return (
          <li key={template.fileName}>
            <button
              type="button"
              onClick={() => handleSelect(template)}
              aria-pressed={active}
              className={`flex w-full flex-col items-start gap-1 rounded-md px-2 py-1.5 text-left transition-colors ${
                active
                  ? "bg-elevated ring-1 ring-accent/60"
                  : "hover:bg-hover"
              }`}
            >
              <span className="flex w-full min-w-0 items-center gap-1.5">
                <span className={`min-w-0 flex-1 truncate text-xs font-medium ${active ? "text-fg" : "text-fg-secondary"}`} title={template.name}>
                  {template.name}
                </span>
                <KindBadge template={template} />
              </span>
              {template.tags.length > 0 ? (
                <span className="w-full truncate text-[10px] text-fg-muted">
                  {template.tags.map((tag) => `#${tag}`).join(" ")}
                </span>
              ) : null}
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-black/45 backdrop-blur-[1px]"
        onClick={isBusy ? undefined : onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
      >
        {/* 弹窗头部：标题 + 模式切换 + 关闭 */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
          <div className="flex items-center gap-3">
            <h2 id={titleId} className="text-base font-semibold text-fg">
              模板
            </h2>
            <div
              role="tablist"
              aria-label="模板模式"
              className="inline-flex rounded-md border border-border bg-subtle p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === "select"}
                onClick={() => {
                  setMode("select");
                  setCreating(false);
                  setNewName("");
                }}
                className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                  mode === "select" ? "bg-elevated text-fg shadow-sm" : "text-fg-muted hover:text-fg"
                }`}
              >
                使用
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === "manage"}
                onClick={() => setMode("manage")}
                className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                  mode === "manage" ? "bg-elevated text-fg shadow-sm" : "text-fg-muted hover:text-fg"
                }`}
              >
                管理
              </button>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {onManageInWorkspace ? (
              <button
                type="button"
                disabled={isBusy}
                onClick={onManageInWorkspace}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
              >
                <ExternalLinkIcon size={12} />
                <span>自定义编辑…</span>
              </button>
            ) : null}
            <button
              type="button"
              disabled={isBusy}
              onClick={onClose}
              aria-label="关闭模板弹窗"
              title="关闭模板弹窗"
              className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              <XIcon size={16} />
            </button>
          </div>
        </div>

        <div ref={modeContentRef} className="flex min-h-0 flex-1 flex-col">
          {/* 主体内容 */}
          {templatesQuery.isLoading ? (
            <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-fg-muted">
              <SpinnerIcon size={15} />
              <span>正在加载模板…</span>
            </div>
          ) : templatesQuery.error ? (
            <div className="flex flex-1 items-center justify-center p-8">
              <p className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
                模板加载失败：{templatesQuery.error.message}
              </p>
            </div>
          ) : templates.length === 0 ? (
            /* 空态：引导创建第一个模板（creating 时内联名称输入） */
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <p className="text-sm font-medium text-fg">还没有模板——新建第一个模板</p>
              <p className="max-w-xs text-xs leading-relaxed text-fg-muted">
                从常用笔记「存为模板」，或直接新建空白模板；模板以 Markdown 文件存于模板目录，可同步跨设备。
              </p>
              {creating ? (
                <div className="flex flex-col items-center gap-2">
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={newName}
                      autoFocus
                      onChange={(event) => setNewName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void handleCreateTemplate();
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          setCreating(false);
                          setNewName("");
                        }
                      }}
                      placeholder="新模板名称"
                      aria-label="新模板名称"
                      className="w-52 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={newName.trim() === "" || upsertMutation.isPending}
                      onClick={() => void handleCreateTemplate()}
                      className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
                    >
                      {upsertMutation.isPending ? <SpinnerIcon size={12} /> : <PlusIcon size={12} />}
                      <span>创建</span>
                    </button>
                  </div>
                  <div className="inline-flex rounded-md border border-border bg-subtle p-0.5">
                    {KIND_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setNewKind(opt.value)}
                        className={`rounded-[5px] px-2 py-0.5 text-[11px] transition-colors ${
                          newKind === opt.value
                            ? "bg-elevated font-medium text-fg shadow-sm"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setMode("manage");
                    setCreating(true);
                    setNewName("");
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90"
                >
                  <PlusIcon size={13} />
                  <span>新建模板</span>
                </button>
              )}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 gap-4 overflow-hidden p-5">
              {/* 左列表 */}
              <div className="flex w-60 shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-canvas">
                {/* 类型筛选条 */}
                <div
                  role="group"
                  aria-label="按类型筛选模板"
                  className="grid shrink-0 grid-cols-4 gap-0.5 border-b border-border-subtle bg-subtle/60 p-1"
                >
                  {(
                    [
                      { value: "all", label: "全部" },
                      ...KIND_OPTIONS,
                    ] as const
                  ).map((item) => {
                    const active = kindFilter === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() => setKindFilter(item.value)}
                        className={`rounded py-0.5 text-[11px] transition-colors ${
                          active
                            ? "bg-elevated font-medium text-fg shadow-xs"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
                {mode === "manage" ? (
                  <div className="shrink-0 border-b border-border-subtle p-1.5">
                    {creating ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={newName}
                            autoFocus
                            onChange={(event) => setNewName(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                void handleCreateTemplate();
                              } else if (event.key === "Escape") {
                                event.preventDefault();
                                event.stopPropagation();
                                setCreating(false);
                                setNewName("");
                              }
                            }}
                            placeholder="新模板名称"
                            aria-label="新模板名称"
                            className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
                          />
                          <button
                            type="button"
                            disabled={newName.trim() === "" || upsertMutation.isPending}
                            onClick={() => void handleCreateTemplate()}
                            aria-label="创建空白模板"
                            title="创建空白模板"
                            className="rounded-md bg-accent p-1 text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-40"
                          >
                            {upsertMutation.isPending ? <SpinnerIcon size={12} /> : <PlusIcon size={12} />}
                          </button>
                        </div>
                        <div className="grid grid-cols-3 gap-1">
                          {KIND_OPTIONS.map((opt) => (
                            <button
                              key={opt.value}
                              type="button"
                              onClick={() => setNewKind(opt.value)}
                              className={`rounded border py-0.5 text-[10px] transition-colors ${
                                newKind === opt.value
                                  ? "border-accent bg-accent-soft font-medium text-accent"
                                  : "border-border-subtle bg-elevated text-fg-muted hover:text-fg"
                              }`}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setCreating(true);
                          setNewName("");
                          setNewKind(kindFilter === "all" ? "card" : kindFilter);
                        }}
                        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
                      >
                        <PlusIcon size={13} />
                        <span>新建空白模板</span>
                      </button>
                    )}
                  </div>
                ) : null}
                <div className="min-h-0 flex-1">{renderTemplateList(mode === "manage")}</div>
              </div>
  
              {/* 右预览 */}
              <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-canvas">
                {mode === "manage" ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                    <p className="text-sm font-medium text-fg">管理模板</p>
                    <p className="max-w-xs text-xs leading-relaxed text-fg-muted">
                      重命名即改模板文件名（重名自动 -2）；删除模板不影响已创建的笔记。如需编辑模板正文或表格结构，可进入左侧「模板」工作区。
                    </p>
                    {onManageInWorkspace ? (
                      <button
                        type="button"
                        onClick={onManageInWorkspace}
                        className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm hover:opacity-90"
                      >
                        <ExternalLinkIcon size={12} />
                        <span>打开模板工作区自定义编辑</span>
                      </button>
                    ) : null}
                  </div>
                ) : selected ? (
                  selected.kind === "table" ? (
                    <div className="scrollable min-h-0 flex-1 overflow-y-auto p-4" style={{ scrollbarGutter: "stable" }}>
                      <TableTemplatePreview
                        content={selected.content}
                        maxRows={8}
                        maxCols={6}
                      />
                    </div>
                  ) : (
                    <div className="scrollable min-h-0 flex-1 overflow-y-auto p-4" style={{ scrollbarGutter: "stable" }}>
                      <div className="markdown-prose--card">
                        <MarkdownPreview
                          content={selected.content}
                          notesById={notesById}
                          onNavigateNote={onNavigateNote}
                        />
                      </div>
                    </div>
                  )
                ) : (
                  <div className="flex flex-1 items-center justify-center p-6">
                    <p className="text-xs text-fg-muted">选择左侧模板查看预览</p>
                  </div>
                )}
              </div>
            </div>
          )}
  
          {/* 底部操作栏（仅选择态） */}
        </div>
        {mode === "select" && !templatesQuery.isLoading && !templatesQuery.error && templates.length > 0 ? (
          <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-list/70 px-5 py-3">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <label htmlFor={`${titleId}-title`} className="shrink-0 text-xs font-medium text-fg-secondary">
                标题
              </label>
              <input
                id={`${titleId}-title`}
                type="text"
                value={titleDraft}
                disabled={!selected}
                onChange={(event) => setTitleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleUseTemplate();
                  }
                }}
                placeholder={selected ? selected.name : "先选择模板"}
                aria-label="新笔记标题"
                className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none disabled:opacity-50"
              />
            </div>
            <button
              type="button"
              disabled={!selected || createMutation.isPending}
              onClick={() => void handleUseTemplate()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {createMutation.isPending ? (
                <>
                  <SpinnerIcon size={13} />
                  <span>正在创建…</span>
                </>
              ) : (
                <span>使用模板{selected ? `（${KIND_LABELS[selected.kind]}）` : ""}</span>
              )}
            </button>
          </div>
        ) : null}

        {actionError ? (
          <div className="shrink-0 px-5 pb-3">
            <p className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger" role="alert">
              {actionError}
            </p>
          </div>
        ) : null}
      </div>

      {/* 删除模板确认（复用 ConfirmDialog，D4） */}
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={`删除模板「${pendingDelete?.name ?? ""}」？`}
        description="将删除模板文件本身，已用该模板创建的笔记不受影响。此操作不可撤销。"
        isLoading={deleteMutation.isPending}
        onClose={() => setPendingDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingDelete(null),
          },
          {
            label: "确认删除",
            variant: "danger",
            onClick: () => void handleConfirmDelete(),
          },
        ]}
      />
    </div>
  );
}
