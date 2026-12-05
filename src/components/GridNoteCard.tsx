import { useEffect, useMemo, useRef, useState } from "react";
import { useDeleteNote, useNote, useTagStyle } from "../hooks";
import { KIND_LABELS, type GridDensity } from "../lib/constants";
import { formatFullLocalTime, formatRelativeTime } from "../lib/format";
import { parseResourceRelationId, parseTableDocument, type TableColumn } from "../lib/tableDoc";
import { getTagPillAppearance } from "../lib/tagStyle";
import type { NoteGridItem, NoteStatus, NoteSummary, ResourceItem } from "../lib/types";
import {
  ArchiveIcon,
  CardIcon,
  CopyIcon,
  DocumentIcon,
  DraftIcon,
  MoreHorizontalIcon,
  PlusIcon,
  TableIcon,
  TrashIcon,
} from "./Icons";
import { ConfirmDialog } from "./ConfirmDialog";
import { MarkdownPreview } from "./MarkdownPreview";
import { SaveTemplateDialog } from "./SaveTemplateDialog";

interface GridNoteCardProps {
  card: NoteGridItem;
  density: GridDensity;
  notesById: Map<string, NoteSummary>;
  resourcesById?: Map<string, ResourceItem>;
  selectedTag: string | null;
  onToggleTag: (tag: string) => void;
  onSelectNote: (id: string) => void;
  /** 该笔记是否已在画布上（true 时菜单项置灰） */
  onCanvas: boolean;
  onAddToCanvas: (card: NoteGridItem) => void;
  onToggleStatus: (card: NoteGridItem, nextStatus: NoteStatus) => void;
  isTogglingStatus?: boolean;
}

const MAX_PREVIEW_LINES = 24;
const MAX_PREVIEW_CHARS = 1200;

/** 截断超长正文并自动补齐未闭合的代码块或块级公式，避免卡片渲染损坏或过重。 */
function sliceCardMarkdown(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (normalized.length <= MAX_PREVIEW_CHARS) {
    const lines = normalized.split("\n");
    if (lines.length <= MAX_PREVIEW_LINES) {
      return normalized;
    }
  }

  const lines = normalized.split("\n");
  const picked: string[] = [];
  let charCount = 0;

  for (let i = 0; i < lines.length && i < MAX_PREVIEW_LINES; i += 1) {
    const line = lines[i] ?? "";
    if (charCount + line.length > MAX_PREVIEW_CHARS && picked.length > 0) {
      break;
    }
    picked.push(line);
    charCount += line.length + 1;
  }

  let inFence = false;
  let inMath = false;
  for (const line of picked) {
    const trimmed = line.trim();
    if (!inMath && trimmed.startsWith("```")) {
      inFence = !inFence;
    } else if (!inFence && trimmed.startsWith("$$")) {
      const singleLineClosed =
        trimmed.length > 4 && trimmed.endsWith("$$") && !trimmed.endsWith("\\$$");
      if (!singleLineClosed) {
        inMath = !inMath;
      }
    }
  }

  if (inFence) {
    picked.push("```");
  }
  if (inMath) {
    picked.push("$$");
  }
  return picked.join("\n");
}

/** 懒加载网格卡片：进入视口附近时拉取正文并渲染 Markdown 预览样式。 */
export function GridNoteCard({
  card,
  density,
  notesById,
  resourcesById,
  selectedTag,
  onToggleTag,
  onSelectNote,
  onCanvas,
  onAddToCanvas,
  onToggleStatus,
  isTogglingStatus = false,
}: GridNoteCardProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const [isVisible, setIsVisible] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [canvasMenuPos, setCanvasMenuPos] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const deleteNote = useDeleteNote();
  const canvasMenuRef = useRef<HTMLDivElement>(null);

  // 「添加到画布」右键菜单：Esc / 点击外部关闭（参照 LinkPickerPopover 模式）
  useEffect(() => {
    if (!canvasMenuPos) {
      return;
    }
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        canvasMenuRef.current &&
        event.target instanceof Node &&
        !canvasMenuRef.current.contains(event.target)
      ) {
        setCanvasMenuPos(null);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setCanvasMenuPos(null);
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [canvasMenuPos]);

  useEffect(() => {
    if (isVisible) {
      return;
    }
    const el = containerRef.current;
    if (!el) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setIsVisible(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin: "200px 0px" },
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [isVisible]);

  const noteQuery = useNote(card.id, isVisible);
  const isCard = card.kind === "card";

  // 「存为模板」来源快照：仅弹层打开时组装（useNote 与卡片预览同款取数），稳定引用避免表单重置
  const saveTemplateSource = useMemo(
    () =>
      saveTemplateOpen
        ? {
            name: card.title,
            kind: card.kind,
            tags: card.tags,
            content: noteQuery.data?.content ?? "",
          }
        : null,
    [saveTemplateOpen, card.title, card.kind, card.tags, noteQuery.data?.content],
  );
  const isTable = card.kind === "table";
  const isCompact = density === "compact";
  const isArchived = card.status === "archived";
  const nextStatus: NoteStatus = isArchived ? "draft" : "archived";
  const { prefs: tagStylePrefs, getTagPillProps } = useTagStyle();

  const tablePreview = useMemo(() => {
    if (!isTable || noteQuery.data?.content === undefined) {
      return null;
    }
    return parseTableDocument(noteQuery.data.content);
  }, [isTable, noteQuery.data?.content]);

  const previewMarkdown = useMemo(() => {
    if (isTable) {
      return "";
    }
    const raw = noteQuery.data?.content;
    if (raw === undefined || raw.trim() === "") {
      return "";
    }
    return sliceCardMarkdown(raw);
  }, [isTable, noteQuery.data?.content]);

  const formatPreviewCell = (col: TableColumn, raw: unknown): JSX.Element => {
    if (col.type === "checkbox") {
      return (
        <span className={raw === true ? "font-semibold text-accent" : "text-fg-muted/60"}>
          {raw === true ? "✓" : "○"}
        </span>
      );
    }
    if (col.type === "select" && typeof raw === "string") {
      const opt = col.options?.find((o) => o.id === raw);
      if (!opt) {
        return <span className="text-fg-muted/40">-</span>;
      }
      const pill = getTagPillAppearance(opt.label, {
        colorMode: "single",
        singleColor: opt.color,
        intensity: tagStylePrefs.intensity,
      });
      return (
        <span
          style={pill.style}
          className={`inline-block max-w-full truncate rounded-full border px-1.5 py-0 text-[9px] leading-tight ${pill.className}`}
        >
          {opt.label}
        </span>
      );
    }
    if (col.type === "tags" && Array.isArray(raw)) {
      const cleanTags = raw
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .map((item) => item.trim());
      if (cleanTags.length === 0) {
        return <span className="text-fg-muted/40">-</span>;
      }
      return (
        <span className="inline-flex max-w-full items-center gap-0.5 overflow-hidden">
          {cleanTags.slice(0, 2).map((tag) => {
            const pill = getTagPillProps(tag);
            return (
              <span
                key={tag}
                style={pill.style}
                className={`inline-block max-w-[64px] truncate rounded-full border px-1.5 py-0 text-[9px] leading-tight ${pill.className}`}
              >
                #{tag}
              </span>
            );
          })}
          {cleanTags.length > 2 ? (
            <span className="text-[9px] text-fg-muted">+{cleanTags.length - 2}</span>
          ) : null}
        </span>
      );
    }
    if (col.type === "multiSelect" && Array.isArray(raw)) {
      const labels = raw
        .map((id) => col.options?.find((o) => o.id === id)?.label)
        .filter((s): s is string => Boolean(s));
      return (
        <span className="truncate text-fg-secondary">
          {labels.length > 0 ? labels.join(", ") : "-"}
        </span>
      );
    }
    if (col.type === "relation" && Array.isArray(raw)) {
      const titles = raw
        .map((id) => {
          if (typeof id !== "string") {
            return undefined;
          }
          const resourceId = parseResourceRelationId(id);
          if (resourceId !== null) {
            return resourcesById?.get(resourceId)?.name;
          }
          return notesById.get(id)?.title;
        })
        .filter((s): s is string => Boolean(s));
      return (
        <span className="truncate text-accent">
          {titles.length > 0 ? titles.join(", ") : "-"}
        </span>
      );
    }
    const text = raw === null || raw === undefined ? "" : String(raw).trim();
    return (
      <span className="truncate text-fg-secondary">{text !== "" ? text : "-"}</span>
    );
  };

  return (
    <div
      ref={containerRef}
      role="button"
      tabIndex={0}
      onClick={() => onSelectNote(card.id)}
      onContextMenu={(event) => {
        event.preventDefault();
        setCanvasMenuPos({
          x: Math.min(event.clientX, window.innerWidth - 190),
          y: Math.min(event.clientY, window.innerHeight - 160),
        });
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onSelectNote(card.id);
        }
      }}
      className={`workspace-grid-card group flex aspect-[5/4] min-h-0 min-w-0 cursor-pointer flex-col rounded-xl max-sm:aspect-square border border-border bg-elevated text-left shadow-sm transition-[border-color,box-shadow] duration-150 hover:border-accent/50 hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${
        isCompact ? "p-2 sm:p-3.5" : "p-3 sm:p-4"
      }`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-1.5">
          <span role="img" aria-label={KIND_LABELS[card.kind]} title={KIND_LABELS[card.kind]}
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
              isCard
                ? "bg-card-soft text-card"
                : isTable
                  ? "bg-table-soft text-table"
                  : "bg-long-soft text-long"
            }`}
          >
            {isCard ? (
              <CardIcon size={11} />
            ) : isTable ? (
              <TableIcon size={11} />
            ) : (
              <DocumentIcon size={11} />
            )}
          </span>
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              disabled={isTogglingStatus}
              onClick={(event) => {
                event.stopPropagation();
                onToggleStatus(card, nextStatus);
              }}
              title={isArchived ? "已归档，点击转为草稿" : "草稿，点击归档"}
              aria-label={isArchived ? "转为草稿" : "设为已归档"}
              className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors disabled:opacity-50 ${
                isArchived
                  ? "bg-subtle text-fg-secondary hover:bg-hover hover:text-fg"
                  : "bg-subtle/60 text-fg-muted hover:bg-accent-soft hover:text-accent"
              }`}
            >
              {isArchived ? <ArchiveIcon size={13} /> : <DraftIcon size={13} />}
            </button>
            <time
              dateTime={card.updatedAt}
              title={`更新于 ${formatFullLocalTime(card.updatedAt)}`}
              className="truncate text-[11px] text-fg-muted"
            >
              {formatRelativeTime(card.updatedAt)}
            </time>
            <button type="button" aria-label={`笔记操作 ${card.title}`} aria-haspopup="menu" aria-expanded={canvasMenuPos !== null} title="笔记操作" className="compact-touch rounded-md text-fg-muted transition-colors hover:bg-hover hover:text-fg focus-visible:opacity-100 lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100" onClick={(event) => {
              event.stopPropagation();
              const trigger = event.currentTarget.getBoundingClientRect();
              setCanvasMenuPos({
                x: Math.max(4, Math.min(trigger.left, window.innerWidth - 190)),
                y: Math.max(4, Math.min(trigger.bottom, window.innerHeight - 175)),
              });
            }}>
              <MoreHorizontalIcon size={18} />
            </button>
          </div>
        </div>

        <h2
          className={`mt-1.5 shrink-0 line-clamp-2 sm:mt-2.5 font-semibold leading-snug text-fg transition-colors group-hover:text-accent ${
            isCompact ? "text-[13px]" : "text-sm"
          }`}
          title={card.title}
        >
          {card.title}
        </h2>

        {/* Markdown 渲染态预览区域 */}
        <div
          className="relative mt-2 min-h-0 flex-1 max-sm:mx-1.5 overflow-hidden"
        >
          {!isVisible || noteQuery.isLoading ? (
            <div className="space-y-2 pt-1" aria-hidden="true">
              <div className="h-3 w-full animate-pulse rounded bg-subtle" />
              <div className="h-3 w-5/6 animate-pulse rounded bg-subtle" />
              <div className="h-3 w-2/3 animate-pulse rounded bg-subtle" />
            </div>
          ) : noteQuery.error ? (
            <p className="line-clamp-4 text-xs leading-relaxed text-fg-secondary">
              {card.excerpt !== "" ? card.excerpt : "预览加载失败"}
            </p>
          ) : isTable && tablePreview ? (
            (() => {
              const visibleCols = tablePreview.columns.filter((c) => !c.hidden);
              const previewCols = (visibleCols.length > 0 ? visibleCols : tablePreview.columns).slice(0, 3);
              return (
            <div className="pointer-events-none select-none space-y-1.5">
              <div className="flex items-center justify-between text-[10px] text-fg-muted">
                <span>
                  {tablePreview.columns.length} 列 · {tablePreview.rows.length} 行
                </span>
              </div>
              <div className="overflow-hidden rounded border border-border-subtle bg-canvas/70">
                <table className="w-full table-fixed border-collapse text-[10px]">
                  <thead className="bg-subtle/70 text-fg-muted">
                    <tr>
                      {previewCols.map((col) => (
                        <th
                          key={col.id}
                          className="truncate border-b border-r border-border-subtle px-1.5 py-1 text-left font-medium last:border-r-0"
                        >
                          {col.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {tablePreview.rows.slice(0, 4).map((row) => (
                      <tr key={row.id} className="border-b border-border-subtle last:border-b-0">
                        {previewCols.map((col) => (
                          <td
                            key={col.id}
                            className="truncate border-r border-border-subtle px-1.5 py-1 last:border-r-0"
                          >
                            {formatPreviewCell(col, row.cells[col.id])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
              );
            })()
          ) : previewMarkdown === "" ? (
            <p className="text-xs italic text-fg-muted">暂无正文内容</p>
          ) : (
            <div className="markdown-prose--card pointer-events-none select-none">
              <MarkdownPreview
                content={previewMarkdown}
                notesById={notesById}
                onNavigateNote={onSelectNote}
                resourcesById={resourcesById}
              />
            </div>
          )}

          {isVisible && previewMarkdown !== "" ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-elevated via-elevated/60 to-transparent"
            />
          ) : null}
        </div>
      </div>

      {card.tags.length > 0 ? (
        <div className="mt-1.5 flex shrink-0 flex-nowrap sm:mt-3 gap-1 overflow-x-auto border-t border-border-subtle pt-1.5 sm:pt-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {card.tags.map((tag) => {
            const active = selectedTag === tag;
            const pill = getTagPillProps(tag, { active, interactive: true });
            return (
              <button
                key={tag}
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleTag(tag);
                }}
                style={pill.style}
                className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${pill.className}`}
              >
                #{tag}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* 右键菜单：添加到画布（已存在时置灰） */}
      {canvasMenuPos ? (
        <div
          ref={canvasMenuRef}
          role="menu"
          aria-label="卡片操作"
          className="fixed z-50 w-44 rounded-lg border border-border bg-elevated p-1 shadow-lg"
          style={{ left: canvasMenuPos.x, top: canvasMenuPos.y }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={(event) => { event.stopPropagation(); setCanvasMenuPos(null); setDeleteOpen(true); }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-danger hover:bg-danger-soft"
          ><TrashIcon size={13} />删除笔记</button>
          <button
            type="button"
            role="menuitem"
            disabled={onCanvas}
            onClick={() => {
              setCanvasMenuPos(null);
              onAddToCanvas(card);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50 enabled:text-fg-secondary enabled:hover:bg-hover enabled:hover:text-fg"
          >
            <PlusIcon size={13} />
            <span className="truncate">{onCanvas ? "已在画布" : "添加到画布"}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={isTogglingStatus}
            onClick={(event) => {
              event.stopPropagation();
              setCanvasMenuPos(null);
              onToggleStatus(card, nextStatus);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            {isArchived ? <DraftIcon size={13} /> : <ArchiveIcon size={13} />}
            <span className="truncate">{isArchived ? "转为草稿" : "设为已归档"}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              // 阻止冒泡到卡片 onClick（否则会触发选中并卸载本弹层）
              event.stopPropagation();
              setCanvasMenuPos(null);
              setSaveTemplateOpen(true);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <CopyIcon size={13} />
            <span className="truncate">存为模板</span>
          </button>
        </div>
      ) : null}

      {/* 存为模板弹层：名称/类型/标签预填，正文取卡片懒加载的正文。
          外层包裹阻止事件冒泡到卡片（onClick 选中 / onKeyDown Enter·Space），否则弹层内输入会触发跳转 */}
      <div
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.stopPropagation()}
      >
        <ConfirmDialog isOpen={deleteOpen} title={`删除笔记「${card.title}」？`} description={deleteError ?? "删除后无法恢复。"} isLoading={deleteNote.isPending} onClose={() => setDeleteOpen(false)} actions={[
          { label: "取消", variant: "ghost", onClick: () => setDeleteOpen(false) },
          { label: "确认删除", variant: "danger", onClick: () => { void deleteNote.mutateAsync(card.id).then(() => setDeleteOpen(false)).catch((error: Error) => setDeleteError(error.message)); } },
        ]} />
        <SaveTemplateDialog
          isOpen={saveTemplateOpen}
          source={saveTemplateSource}
          onClose={() => setSaveTemplateOpen(false)}
        />
      </div>
    </div>
  );
}
