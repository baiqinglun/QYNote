import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FLOWCHARTS_QUERY_KEY, useTagStyle } from "../hooks";
import { api } from "../lib/api";
import { type GridDensity } from "../lib/constants";
import { formatFullLocalTime, formatRelativeTime } from "../lib/format";
import { parseOutline } from "../lib/outline";
import type { FlowchartListItem, NoteStatus, OutlineNode } from "../lib/types";
import {
  ArchiveIcon,
  DiagramIcon,
  DraftIcon,
  EditIcon,
  ExternalLinkIcon,
  TagIcon,
  TrashIcon,
} from "./Icons";
import { TagInput } from "./TagInput";

interface FlowchartGridCardProps {
  doc: FlowchartListItem;
  density: GridDensity;
  selectedTag: string | null;
  onToggleTag: (tag: string) => void;
  onOpenFlowchart: (fileName: string) => void;
  onRenameFlowchart?: (fileName: string, newTitle: string) => void;
  onUpdateMeta?: (patch: { tags?: string[]; status?: NoteStatus }) => void;
  onDeleteFlowchart?: (doc: FlowchartListItem) => void;
}

interface PreviewRow {
  id: string;
  depth: number;
  text: string;
}

const MAX_PREVIEW_NODES = 6;

function collectOutlinePreview(nodes: OutlineNode[]): {
  rows: PreviewRow[];
  totalNodes: number;
  rootCount: number;
} {
  const rows: PreviewRow[] = [];
  let totalNodes = 0;

  const walk = (list: OutlineNode[], depth: number) => {
    for (const node of list) {
      totalNodes += 1;
      if (rows.length < MAX_PREVIEW_NODES) {
        rows.push({
          id: node.id,
          depth: Math.min(depth, 3),
          text: node.text.trim() || "空节点",
        });
      }
      walk(node.children, depth + 1);
    }
  };

  walk(nodes, 0);
  return { rows, totalNodes, rootCount: nodes.length };
}

/** 网格流程图卡片：类型/状态徽标 + 轻量大纲概览 + 标签行 + 右键菜单（打开/状态/标签/重命名/删除）。 */
export function FlowchartGridCard({
  doc,
  density,
  selectedTag,
  onToggleTag,
  onOpenFlowchart,
  onRenameFlowchart,
  onUpdateMeta,
  onDeleteFlowchart,
}: FlowchartGridCardProps): JSX.Element {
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
  const [titleDraft, setTitleDraft] = useState(doc.title);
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

  const docQuery = useQuery({
    queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", doc.fileName],
    queryFn: () => api.flowchartsGet(doc.fileName),
    enabled: isVisible,
    staleTime: 30_000,
  });

  const isCompact = density === "compact";
  const displayTitle = doc.title.trim() || doc.fileName;
  const isArchived = doc.status === "archived";
  const nextStatus: NoteStatus = isArchived ? "draft" : "archived";

  const summary = useMemo(() => {
    if (!docQuery.data) {
      return null;
    }
    const parsed = parseOutline(docQuery.data.markdown);
    return collectOutlinePreview(parsed.nodes);
  }, [docQuery.data]);

  const commitRename = () => {
    setRenaming(false);
    const trimmed = titleDraft.trim();
    if (trimmed !== "" && trimmed !== doc.title) {
      onRenameFlowchart?.(doc.fileName, trimmed);
    }
  };

  return (
    <div
      ref={containerRef}
      role="button"
      tabIndex={0}
      onClick={() => {
        if (!renaming && !editingTags) {
          onOpenFlowchart(doc.fileName);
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
          onOpenFlowchart(doc.fileName);
        }
      }}
      className={`workspace-grid-card group flex aspect-[5/4] min-h-0 min-w-0 cursor-pointer flex-col rounded-lg max-sm:aspect-square border border-border bg-elevated text-left shadow-sm hover:border-accent/50 hover:shadow-md ${
        isCompact ? "p-2 sm:p-3.5" : "p-3 sm:p-4"
      }`}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center justify-between gap-1.5">
          <span role="img" aria-label="流程图" title="流程图" className="inline-flex items-center gap-1 rounded bg-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-accent">
            <DiagramIcon size={11} />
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
            aria-label="流程图名称"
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

        {/* 微缩流程图节点结构预览 */}
        <div
          className="relative mt-2 min-h-0 flex-1 max-sm:mx-1.5 flex flex-col justify-between overflow-hidden rounded-md border border-border-subtle bg-canvas p-2.5"
        >
          {!isVisible || docQuery.isLoading || summary === null ? (
            <div className="space-y-2 pt-1" aria-hidden="true">
              <div className="h-3 w-2/3 animate-pulse rounded bg-subtle" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-subtle" />
            </div>
          ) : summary.totalNodes === 0 ? (
            <div className="flex h-full items-center justify-center text-center">
              <span className="rounded bg-elevated/85 px-2 py-1 text-[11px] text-fg-muted">
                空白流程图，点击进入编辑大纲与出图
              </span>
            </div>
          ) : (
            <>
              <div className="space-y-1 overflow-hidden">
                {summary.rows.map((row) => (
                  <div
                    key={row.id}
                    className="flex items-center gap-1.5"
                    style={{ paddingLeft: `${row.depth * 12}px` }}
                  >
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        row.depth === 0 ? "bg-accent" : "bg-fg-muted/60"
                      }`}
                      aria-hidden="true"
                    />
                    <span className="max-w-full truncate rounded border border-border-subtle bg-elevated/90 px-1.5 py-0.5 text-[11px] text-fg-secondary">
                      {row.text}
                    </span>
                  </div>
                ))}
              </div>
              <div className="flex items-center gap-2 text-[10px] text-fg-muted">
                <span className="rounded bg-elevated/90 px-1.5 py-0.5">
                  {summary.totalNodes} 个节点 · {summary.rootCount} 个分支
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
          aria-label="流程图操作"
          className="fixed z-50 w-44 rounded-lg border border-border bg-elevated p-1 shadow-lg"
          style={{ left: menuPos.x, top: menuPos.y }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={(event) => {
              event.stopPropagation();
              setMenuPos(null);
              onOpenFlowchart(doc.fileName);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <ExternalLinkIcon size={13} />
            <span className="truncate">打开流程图</span>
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
          {onRenameFlowchart ? (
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
              <span className="truncate">重命名流程图</span>
            </button>
          ) : null}
          {onDeleteFlowchart ? (
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.stopPropagation();
                setMenuPos(null);
                onDeleteFlowchart(doc);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-danger transition-colors hover:bg-danger-soft"
            >
              <TrashIcon size={13} />
              <span className="truncate">删除流程图</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
