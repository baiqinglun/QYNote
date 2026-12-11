// 网格 drawio 卡片（对齐 SketchGridCard）：缩略图预览（伴随元数据 thumb，
// 未编辑过显示占位）+ 名称 + 标签行（行内添加/移除，胶囊可点击筛选）+
// 状态徽标（draft/archived 点击切换）+ 右键菜单（打开 / 状态 / 管理标签 /
// 重命名 / 删除）。density 控制紧凑档字号与内边距（统一网格双密度）。

import { useEffect, useRef, useState } from "react";
import { drawioTitleFromFileName } from "../../lib/drawioEmbed";
import { type GridDensity } from "../../lib/constants";
import { formatFileSize, formatFullLocalTime, formatRelativeTime } from "../../lib/format";
import type { DrawioListItem, NoteStatus } from "../../lib/types";
import { useTagStyle } from "../../hooks";
import {
  ArchiveIcon,
  DraftIcon,
  DrawioIcon,
  EditIcon,
  ExternalLinkIcon,
  TagIcon,
  TrashIcon,
} from "../Icons";
import { TagInput } from "../TagInput";

interface DrawioGridCardProps {
  doc: DrawioListItem;
  density?: GridDensity;
  /** 标签胶囊点击筛选（统一网格传入；缺省 = 胶囊纯展示） */
  selectedTag?: string | null;
  onToggleTag?: (tag: string) => void;
  onOpen: (fileName: string) => void;
  onRename: (fileName: string, newTitle: string) => void;
  /** 元数据编辑（标签 / 状态；缺省 = 无编辑入口的纯展示卡片） */
  onUpdateMeta?: (patch: { tags?: string[]; status?: NoteStatus }) => void;
  onDelete: (doc: DrawioListItem) => void;
}

/** 网格 drawio 卡片：缩略图 + 名称 + 标签/状态 + 大小/时间。 */
export function DrawioGridCard({
  doc,
  density = "comfortable",
  selectedTag = null,
  onToggleTag,
  onOpen,
  onRename,
  onUpdateMeta,
  onDelete,
}: DrawioGridCardProps): JSX.Element {
  const isCompact = density === "compact";
  const renameInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tagEditorRef = useRef<HTMLDivElement>(null);
  const { getTagPillProps } = useTagStyle();
  const displayTitle = drawioTitleFromFileName(doc.fileName);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(displayTitle);
  const [editingTags, setEditingTags] = useState(false);
  const [tagDraft, setTagDraft] = useState("");

  const isArchived = doc.status === "archived";
  const nextStatus: NoteStatus = isArchived ? "draft" : "archived";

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
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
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

  // 标签编辑态：点击卡片外部即结束编辑（照手绘卡片交互）
  useEffect(() => {
    if (!editingTags) {
      return;
    }
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        tagEditorRef.current &&
        event.target instanceof Node &&
        !tagEditorRef.current.contains(event.target)
      ) {
        setEditingTags(false);
        setTagDraft("");
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    return () => {
      window.removeEventListener("mousedown", handleOutsideClick);
    };
  }, [editingTags]);

  const commitRename = () => {
    setRenaming(false);
    const trimmed = titleDraft.trim();
    if (trimmed !== "" && trimmed !== displayTitle) {
      onRename(doc.fileName, trimmed);
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => {
        if (!renaming && !editingTags) {
          onOpen(doc.fileName);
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
          onOpen(doc.fileName);
        }
      }}
      className={`workspace-grid-card group flex aspect-[5/4] min-h-0 min-w-0 cursor-pointer flex-col rounded-lg max-sm:aspect-square border border-border bg-elevated text-left shadow-sm hover:border-accent/50 hover:shadow-md ${
        isCompact ? "p-2 sm:p-3.5" : "p-3 sm:p-4"
      }`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-1.5">
          <span
            role="img"
            aria-label="DrawIO"
            title="DrawIO"
            className="inline-flex items-center gap-1 rounded bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent"
          >
            <DrawioIcon size={11} />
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
            <span className="truncate text-[11px] text-fg-muted" title={`${formatFileSize(doc.sizeBytes)}`}>
              {formatFileSize(doc.sizeBytes)}
            </span>
            {doc.updatedAt ? (
              <time
                dateTime={doc.updatedAt}
                title={`更新于 ${formatFullLocalTime(doc.updatedAt)}`}
                className="shrink-0 text-[11px] text-fg-muted"
              >
                {formatRelativeTime(doc.updatedAt)}
              </time>
            ) : null}
          </div>
        </div>

        {renaming ? (
          <input
            ref={renameInputRef}
            type="text"
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={commitRename}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing) {
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                commitRename();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setTitleDraft(displayTitle);
                setRenaming(false);
              }
            }}
            aria-label="图表名称"
            className="mt-2.5 w-full rounded border border-accent bg-canvas px-1.5 py-0.5 text-sm font-semibold text-fg focus:outline-none"
          />
        ) : (
          <h2
            className={`mt-1.5 shrink-0 line-clamp-1 font-semibold leading-snug text-fg group-hover:text-accent sm:mt-2.5 ${
              isCompact ? "text-[13px]" : "text-sm"
            }`}
            title={displayTitle}
          >
            {displayTitle}
          </h2>
        )}

        {/* 内容预览：thumb 有则渲染、无则占位（导入后未编辑过的图） */}
        <div className="relative mt-2 min-h-0 flex-1 max-sm:mx-1.5 flex items-center justify-center overflow-hidden rounded-md border border-border-subtle bg-canvas">
          {doc.thumb ? (
            <img
              src={doc.thumb}
              alt={`${displayTitle}图表预览`}
              draggable={false}
              className="h-full w-full object-contain"
            />
          ) : (
            <div className="flex flex-col items-center gap-2 text-center">
              <DrawioIcon size={26} className="text-fg-muted/70" />
              <span className="rounded bg-elevated/85 px-2 py-1 text-[11px] text-fg-muted">
                点击进入图表编辑
              </span>
            </div>
          )}
        </div>
      </div>

      {/* 标签栏（支持行内添加/移除，照手绘卡片） */}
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
                tags={doc.tags}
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
        <div className="mt-1.5 flex shrink-0 flex-nowrap items-center gap-1 overflow-x-auto border-t border-border-subtle pt-1.5 sm:mt-3 sm:pt-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {doc.tags.map((tag) => {
            const active = selectedTag === tag;
            const interactive = onToggleTag !== undefined;
            const pill = getTagPillProps(tag, { active, interactive });
            const pillInner = (
              <span
                style={pill.style}
                className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${pill.className}`}
              >
                #{tag}
              </span>
            );
            return interactive ? (
              <button
                key={tag}
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleTag?.(tag);
                }}
              >
                {pillInner}
              </button>
            ) : (
              <span key={tag}>{pillInner}</span>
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
          aria-label="DrawIO 操作"
          className="fixed z-50 w-44 rounded-lg border border-border bg-elevated p-1 shadow-lg"
          style={{ left: menuPos.x, top: menuPos.y }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              setMenuPos(null);
              onOpen(doc.fileName);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <ExternalLinkIcon size={13} />
            <span className="truncate">打开图表</span>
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
                <span className="truncate">{isArchived ? "转为草稿" : "设为已归档"}</span>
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
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              setMenuPos(null);
              setTitleDraft(displayTitle);
              setRenaming(true);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <EditIcon size={13} />
            <span className="truncate">重命名图表</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              setMenuPos(null);
              onDelete(doc);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-danger transition-colors hover:bg-danger-soft"
          >
            <TrashIcon size={13} />
            <span className="truncate">删除图表</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
