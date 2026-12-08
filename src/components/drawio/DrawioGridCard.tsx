// 网格 drawio 卡片（照 SketchGridCard 骨架）：无缩略图，中段占位显示文件大小 +
// 点击提示；右键菜单（打开 / 重命名 / 删除），行内改名与手绘卡片一致。

import { useEffect, useRef, useState } from "react";
import { drawioTitleFromFileName } from "../../lib/drawioEmbed";
import { formatFileSize, formatFullLocalTime, formatRelativeTime } from "../../lib/format";
import type { DrawioListItem } from "../../lib/types";
import { DrawioIcon, EditIcon, ExternalLinkIcon, TrashIcon } from "../Icons";

interface DrawioGridCardProps {
  doc: DrawioListItem;
  onOpen: (fileName: string) => void;
  onRename: (fileName: string, newTitle: string) => void;
  onDelete: (doc: DrawioListItem) => void;
}

/** 网格 drawio 卡片：图标 + 名称 + 大小/时间（无缩略图）。 */
export function DrawioGridCard({
  doc,
  onOpen,
  onRename,
  onDelete,
}: DrawioGridCardProps): JSX.Element {
  const renameInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const displayTitle = drawioTitleFromFileName(doc.fileName);

  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(displayTitle);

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
        if (!renaming) {
          onOpen(doc.fileName);
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenuPos({
          x: Math.min(event.clientX, window.innerWidth - 190),
          y: Math.min(event.clientY, window.innerHeight - 160),
        });
      }}
      onKeyDown={(event) => {
        if (!renaming && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onOpen(doc.fileName);
        }
      }}
      className="workspace-grid-card group flex aspect-[5/4] min-h-0 min-w-0 cursor-pointer flex-col rounded-lg max-sm:aspect-square border border-border bg-elevated p-3 text-left shadow-sm hover:border-accent/50 hover:shadow-md sm:p-4"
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
            className="mt-1.5 shrink-0 line-clamp-1 font-semibold leading-snug text-fg group-hover:text-accent sm:mt-2.5"
            title={displayTitle}
          >
            {displayTitle}
          </h2>
        )}

        {/* 无缩略图：中段提示占位（名称 + 大小/时间已在上方），保持与其他网格卡片一致的高度节奏 */}
        <div className="relative mt-2 min-h-0 flex-1 max-sm:mx-1.5 flex items-center justify-center overflow-hidden rounded-md border border-border-subtle bg-canvas">
          <div className="flex flex-col items-center gap-2 text-center">
            <DrawioIcon size={26} className="text-fg-muted/70" />
            <span className="rounded bg-elevated/85 px-2 py-1 text-[11px] text-fg-muted">
              点击进入图表编辑
            </span>
          </div>
        </div>
      </div>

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
