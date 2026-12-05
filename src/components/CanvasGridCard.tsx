import { useEffect, useMemo, useRef, useState } from "react";
import { useCanvasQuery, useTagStyle } from "../hooks";
import { type GridDensity } from "../lib/constants";
import { formatFullLocalTime, formatRelativeTime } from "../lib/format";
import type { CanvasEntity, NoteStatus } from "../lib/types";
import {
  ArchiveIcon,
  CanvasIcon,
  DraftIcon,
  EditIcon,
  ExternalLinkIcon,
  TagIcon,
  TrashIcon,
} from "./Icons";
import { TagInput } from "./TagInput";

interface CanvasGridCardProps {
  canvas: CanvasEntity;
  density: GridDensity;
  canDelete?: boolean;
  selectedTag: string | null;
  onToggleTag: (tag: string) => void;
  onOpenCanvas: (id: string) => void;
  onRenameCanvas?: (id: string, name: string) => void;
  onUpdateMeta?: (patch: { tags?: string[]; status?: NoteStatus }) => void;
  onDeleteCanvas?: (id: string) => void;
}

/** 网格画布卡片：类型/状态徽标 + 点阵微缩概览 + 标签行 + 右键菜单（打开/状态/标签/重命名/删除）。 */
export function CanvasGridCard({
  canvas,
  density,
  canDelete = false,
  selectedTag,
  onToggleTag,
  onOpenCanvas,
  onRenameCanvas,
  onUpdateMeta,
  onDeleteCanvas,
}: CanvasGridCardProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tagEditorRef = useRef<HTMLDivElement>(null);
  const { getTagPillProps } = useTagStyle();

  const [isVisible, setIsVisible] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(canvas.name);
  const [editingTags, setEditingTags] = useState(false);
  const [tagDraft, setTagDraft] = useState("");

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
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isVisible]);

  useEffect(() => {
    if (renaming) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renaming]);

  useEffect(() => {
    if (!menuPos) {
      return;
    }
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        !menuRef.current.contains(event.target)
      ) {
        setMenuPos(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuPos(null);
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuPos]);

  useEffect(() => {
    if (!editingTags) {
      return;
    }
    const handleOutside = (event: MouseEvent) => {
      if (
        tagEditorRef.current &&
        event.target instanceof Node &&
        !tagEditorRef.current.contains(event.target)
      ) {
        setEditingTags(false);
        setTagDraft("");
      }
    };
    window.addEventListener("mousedown", handleOutside);
    return () => window.removeEventListener("mousedown", handleOutside);
  }, [editingTags]);

  const itemsQuery = useCanvasQuery(isVisible ? canvas.id : "");
  const isCompact = density === "compact";
  const isArchived = canvas.status === "archived";
  const nextStatus: NoteStatus = isArchived ? "draft" : "archived";

  const summary = useMemo(() => {
    const items = itemsQuery.data ?? [];
    let noteCount = 0;
    let groupCount = 0;
    const previewTitles: string[] = [];
    for (const item of items) {
      if (item.itemType === "group") {
        groupCount += 1;
      } else {
        noteCount += 1;
      }
      if (previewTitles.length < 3 && item.title.trim() !== "") {
        previewTitles.push(item.title.trim());
      }
    }
    return { total: items.length, noteCount, groupCount, previewTitles };
  }, [itemsQuery.data]);

  const commitRename = () => {
    setRenaming(false);
    const trimmed = nameDraft.trim();
    if (trimmed !== "" && trimmed !== canvas.name) {
      onRenameCanvas?.(canvas.id, trimmed);
    }
  };

  return (
    <div
      ref={containerRef}
      role="button"
      tabIndex={0}
      onClick={() => {
        if (!renaming && !editingTags) {
          onOpenCanvas(canvas.id);
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuPos({
          x: Math.min(event.clientX, window.innerWidth - 190),
          y: Math.min(event.clientY, window.innerHeight - 210),
        });
      }}
      onKeyDown={(event) => {
        if (!renaming && !editingTags && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onOpenCanvas(canvas.id);
        }
      }}
      className={`workspace-grid-card group flex aspect-[5/4] min-h-0 min-w-0 cursor-pointer flex-col rounded-lg max-sm:aspect-square border border-border bg-elevated text-left shadow-sm hover:border-accent/50 hover:shadow-md ${
        isCompact ? "p-2 sm:p-3.5" : "p-3 sm:p-4"
      }`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-1.5">
          <span role="img" aria-label="画布" title="画布" className="inline-flex items-center gap-1 rounded bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">
            <CanvasIcon size={11} />
          </span>
          <div className="flex min-w-0 items-center gap-1.5">
            {onUpdateMeta ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onUpdateMeta({ status: nextStatus });
                }}
                title={isArchived ? "已归档，点击转为草稿" : "草稿，点击归档"}
                aria-label={isArchived ? "转为草稿" : "设为已归档"}
                className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded transition-colors ${
                  isArchived
                    ? "bg-subtle text-fg-secondary hover:bg-hover hover:text-fg"
                    : "bg-subtle/60 text-fg-muted hover:bg-accent-soft hover:text-accent"
                }`}
              >
                {isArchived ? <ArchiveIcon size={13} /> : <DraftIcon size={13} />}
              </button>
            ) : null}
            <time
              dateTime={canvas.updatedAt}
              title={`更新于 ${formatFullLocalTime(canvas.updatedAt)}`}
              className="truncate text-[11px] text-fg-muted"
            >
              {formatRelativeTime(canvas.updatedAt)}
            </time>
          </div>
        </div>

        {renaming ? (
          <input
            ref={renameInputRef}
            type="text"
            value={nameDraft}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={commitRename}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === "Enter") {
                event.preventDefault();
                commitRename();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setNameDraft(canvas.name);
                setRenaming(false);
              }
            }}
            aria-label="画布名称"
            className={`mt-2.5 w-full rounded border border-accent bg-canvas px-1.5 py-0.5 font-semibold text-fg focus:outline-none ${
              isCompact ? "text-[13px]" : "text-sm"
            }`}
          />
        ) : (
          <h2
            className={`mt-1.5 shrink-0 line-clamp-1 sm:mt-2.5 font-semibold leading-snug text-fg group-hover:text-accent ${
              isCompact ? "text-[13px]" : "text-sm"
            }`}
            title={canvas.name}
          >
            {canvas.name}
          </h2>
        )}

        {/* 点阵微缩画布预览 */}
        <div
          className="relative mt-2 min-h-0 flex-1 max-sm:mx-1.5 flex flex-col justify-between overflow-hidden rounded-md border border-border-subtle bg-canvas p-2.5"
          style={{
            backgroundImage:
              "radial-gradient(circle, currentColor 0.75px, transparent 0.75px)",
            backgroundSize: "14px 14px",
            color: "var(--border)",
          }}
        >
          {!isVisible || itemsQuery.isLoading ? (
            <div className="space-y-2 pt-1" aria-hidden="true">
              <div className="h-3 w-2/3 animate-pulse rounded bg-subtle" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-subtle" />
            </div>
          ) : summary.total === 0 ? (
            <div className="flex h-full items-center justify-center text-center">
              <span className="rounded bg-elevated/85 px-2 py-1 text-[11px] text-fg-muted">
                空白画布，点击进入绘制与排版
              </span>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap gap-1.5">
                {summary.previewTitles.map((title, idx) => (
                  <span
                    key={`${title}-${idx}`}
                    className="max-w-full truncate rounded border border-border bg-elevated/95 px-2 py-0.5 text-[11px] text-fg-secondary shadow-xs"
                  >
                    {title}
                  </span>
                ))}
              </div>
              <div className="flex items-center gap-2 text-[10px] text-fg-muted">
                <span className="rounded bg-elevated/90 px-1.5 py-0.5">
                  {summary.noteCount} 张卡片 · {summary.groupCount} 个组框
                </span>
              </div>
            </>
          )}
        </div>
      </div>

      {/* 标签栏（支持点击筛选与行内添加/移除） */}
      {editingTags ? (
        <div
          ref={tagEditorRef}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          className="mt-1.5 max-h-[45%] shrink-0 overflow-y-auto border-t border-border-subtle pt-1.5 sm:mt-3 sm:pt-2.5"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <TagInput
                tags={canvas.tags}
                onTagsChange={(nextTags) => onUpdateMeta?.({ tags: nextTags })}
                draft={tagDraft}
                onDraftChange={setTagDraft}
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setEditingTags(false);
                setTagDraft("");
              }}
              className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-soft"
            >
              完成
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-1.5 flex shrink-0 flex-nowrap sm:mt-3 items-center gap-1 overflow-x-auto border-t border-border-subtle pt-1.5 sm:pt-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {canvas.tags.map((tag) => {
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
          {onUpdateMeta ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setEditingTags(true);
              }}
              title="添加或编辑标签"
              aria-label="添加或编辑标签"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-dashed border-border px-1.5 py-0.5 text-[10px] text-fg-muted transition-colors hover:border-accent/50 hover:text-accent"
            >
              <TagIcon size={9} />
              <span>+ 标签</span>
            </button>
          ) : null}
        </div>
      )}

      {menuPos ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label="画布操作"
          className="fixed z-50 w-44 rounded-lg border border-border bg-elevated p-1 shadow-lg"
          style={{ left: menuPos.x, top: menuPos.y }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              setMenuPos(null);
              onOpenCanvas(canvas.id);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <ExternalLinkIcon size={13} />
            <span className="truncate">打开画布</span>
          </button>
          {onUpdateMeta ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuPos(null);
                  onUpdateMeta({ status: nextStatus });
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
              >
                {isArchived ? <DraftIcon size={13} /> : <ArchiveIcon size={13} />}
                <span className="truncate">
                  {isArchived ? "转为草稿" : "设为已归档"}
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  setMenuPos(null);
                  setEditingTags(true);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
              >
                <TagIcon size={13} />
                <span className="truncate">管理标签</span>
              </button>
            </>
          ) : null}
          {onRenameCanvas ? (
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.stopPropagation();
                setMenuPos(null);
                setNameDraft(canvas.name);
                setRenaming(true);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
            >
              <EditIcon size={13} />
              <span className="truncate">重命名画布</span>
            </button>
          ) : null}
          {onDeleteCanvas ? (
            <button
              type="button"
              role="menuitem"
              disabled={!canDelete}
              onClick={(event) => {
                event.stopPropagation();
                setMenuPos(null);
                onDeleteCanvas(canvas.id);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-45 enabled:text-danger enabled:hover:bg-danger-soft"
            >
              <TrashIcon size={13} />
              <span className="truncate">
                {canDelete ? "删除画布" : "至少保留一张画布"}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
