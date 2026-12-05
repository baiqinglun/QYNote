// 网格手绘卡片（镜像 FlowchartGridCard）：类型/状态徽标 + 名称 + 标签行 +
// 右键菜单（打开/状态/标签/重命名/删除）；无内容预览，中段为提示占位。

import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTagStyle } from "../hooks";
import { api } from "../lib/api";
import { parseSketchScene, SKETCHES_QUERY_KEY } from "../hooks/useSketches";
import { type GridDensity } from "../lib/constants";
import { formatFullLocalTime, formatRelativeTime } from "../lib/format";
import type { NoteStatus, SketchListItem } from "../lib/types";
import {
  ArchiveIcon,
  DraftIcon,
  EditIcon,
  ExternalLinkIcon,
  SketchIcon,
  TagIcon,
  TrashIcon,
} from "./Icons";
import { TagInput } from "./TagInput";

interface SketchGridCardProps {
  doc: SketchListItem;
  density: GridDensity;
  selectedTag: string | null;
  onToggleTag: (tag: string) => void;
  onOpenSketch: (fileName: string) => void;
  onRenameSketch?: (fileName: string, newTitle: string) => void;
  onUpdateMeta?: (patch: { tags?: string[]; status?: NoteStatus }) => void;
  onDeleteSketch?: (doc: SketchListItem) => void;
}

/** 网格手绘卡片：图标 + 名称 + 标签/状态 + 时间（无缩略图）。 */
export function SketchGridCard({
  doc,
  density,
  selectedTag,
  onToggleTag,
  onOpenSketch,
  onRenameSketch,
  onUpdateMeta,
  onDeleteSketch,
}: SketchGridCardProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const tagEditorRef = useRef<HTMLDivElement>(null);
  const { getTagPillProps } = useTagStyle();
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const sketchQuery = useQuery({
    queryKey: [...SKETCHES_QUERY_KEY, "doc", doc.fileName],
    queryFn: () => api.sketchesGet(doc.fileName),
    enabled: visible,
  });
  useEffect(() => {
    if (visible || !containerRef.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
    }, { rootMargin: "200px 0px" });
    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    let active = true;
    setThumbnail(null);
    setPreviewFailed(false);
    if (!sketchQuery.data?.content) return;
    const scene = parseSketchScene(sketchQuery.data.content);
    const elements = scene.elements.filter((element) => !element.isDeleted);
    if (!elements.length) return;
    void import("@excalidraw/excalidraw").then(async ({ exportToSvg, restoreElements }) => {
      const svg = await exportToSvg({ elements: restoreElements(elements, null, { repairBindings: true }), files: scene.files, appState: { exportBackground: true, viewBackgroundColor: scene.viewBackgroundColor }, skipInliningFonts: true });
      if (active) setThumbnail(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`);
    }).catch(() => { if (active) setPreviewFailed(true); });
    return () => { active = false; };
  }, [sketchQuery.data?.content]);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(doc.title);
  const [editingTags, setEditingTags] = useState(false);
  const [tagDraft, setTagDraft] = useState("");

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

  const isCompact = density === "compact";
  const displayTitle = doc.title.trim() || doc.fileName;
  const isArchived = doc.status === "archived";
  const nextStatus: NoteStatus = isArchived ? "draft" : "archived";

  const commitRename = () => {
    setRenaming(false);
    const trimmed = titleDraft.trim();
    if (trimmed !== "" && trimmed !== doc.title) {
      onRenameSketch?.(doc.fileName, trimmed);
    }
  };

  return (
    <div
      ref={containerRef}
      role="button"
      tabIndex={0}
      onClick={() => {
        if (!renaming && !editingTags) {
          onOpenSketch(doc.fileName);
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
          onOpenSketch(doc.fileName);
        }
      }}
      className={`workspace-grid-card group flex aspect-[5/4] min-h-0 min-w-0 cursor-pointer flex-col rounded-lg max-sm:aspect-square border border-border bg-elevated text-left shadow-sm hover:border-accent/50 hover:shadow-md ${
        isCompact ? "p-2 sm:p-3.5" : "p-3 sm:p-4"
      }`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-1.5">
          <span role="img" aria-label="手绘" title="手绘" className="inline-flex items-center gap-1 rounded bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">
            <SketchIcon size={11} />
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
            {doc.updatedAt ? (
              <time
                dateTime={doc.updatedAt}
                title={`更新于 ${formatFullLocalTime(doc.updatedAt)}`}
                className="truncate text-[11px] text-fg-muted"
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
                setTitleDraft(doc.title);
                setRenaming(false);
              }
            }}
            aria-label="手绘名称"
            className={`mt-2.5 w-full rounded border border-accent bg-canvas px-1.5 py-0.5 font-semibold text-fg focus:outline-none ${
              isCompact ? "text-[13px]" : "text-sm"
            }`}
          />
        ) : (
          <h2
            className={`mt-1.5 shrink-0 line-clamp-1 sm:mt-2.5 font-semibold leading-snug text-fg group-hover:text-accent ${
              isCompact ? "text-[13px]" : "text-sm"
            }`}
            title={displayTitle}
          >
            {displayTitle}
          </h2>
        )}

        {/* 无缩略图：中段提示占位，保持与其他网格卡片一致的高度节奏 */}
        <div
          className="relative mt-2 min-h-0 flex-1 max-sm:mx-1.5 flex items-center justify-center overflow-hidden rounded-md border border-border-subtle bg-canvas"
        >
          {thumbnail ? <img src={thumbnail} alt={`${displayTitle}手绘预览`} draggable={false} className="h-full w-full object-contain" /> : <div className="flex flex-col items-center gap-2 text-center">
            <SketchIcon size={isCompact ? 20 : 26} className="text-fg-muted/70" />
            <span className="rounded bg-elevated/85 px-2 py-1 text-[11px] text-fg-muted">
              {sketchQuery.isLoading && visible ? "加载预览中…" : previewFailed || sketchQuery.isError ? "预览不可用" : "点击进入白板绘制"}
            </span>
          </div>}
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
        <div className="mt-1.5 flex shrink-0 flex-nowrap sm:mt-3 items-center gap-1 overflow-x-auto border-t border-border-subtle pt-1.5 sm:pt-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {doc.tags.map((tag) => {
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
          aria-label="手绘操作"
          className="fixed z-50 w-44 rounded-lg border border-border bg-elevated p-1 shadow-lg"
          style={{ left: menuPos.x, top: menuPos.y }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              setMenuPos(null);
              onOpenSketch(doc.fileName);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <ExternalLinkIcon size={13} />
            <span className="truncate">打开手绘</span>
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
          {onRenameSketch ? (
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.stopPropagation();
                setMenuPos(null);
                setTitleDraft(doc.title);
                setRenaming(true);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
            >
              <EditIcon size={13} />
              <span className="truncate">重命名字绘</span>
            </button>
          ) : null}
          {onDeleteSketch ? (
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.stopPropagation();
                setMenuPos(null);
                onDeleteSketch(doc);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-danger transition-colors hover:bg-danger-soft"
            >
              <TrashIcon size={13} />
              <span className="truncate">删除手绘</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
