// 画布笔记卡片（design.md §5.1）：标题 + 摘要 + 标签，类型着色对齐 GridNoteCard；
// 缩放 < 0.5 降级为标题胶囊；失效项灰显 +「已失效」徽标。

import type { PointerEvent as ReactPointerEvent } from "react";
import { useTagStyle } from "../hooks";
import { KIND_LABELS } from "../lib/constants";
import type { CanvasItem } from "../lib/types";
import { CardIcon, DocumentIcon, TableIcon, XIcon } from "./Icons";

interface CanvasNoteCardProps {
  item: CanvasItem;
  /** 当前视口缩放（< 0.5 降级为标题胶囊） */
  scale: number;
  selected: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, item: CanvasItem) => void;
  /** 双击打开编辑器（仅存活笔记） */
  onOpen: (item: CanvasItem) => void;
  onRemove: (item: CanvasItem) => void;
}

const DEGRADED_SCALE = 0.5;
const MAX_VISIBLE_TAGS = 3;

/** 画布笔记卡片：引用形式，拖动只改坐标不改正文。 */
export function CanvasNoteCard({
  item,
  scale,
  selected,
  onPointerDown,
  onOpen,
  onRemove,
}: CanvasNoteCardProps): JSX.Element {
  const { getTagPillProps } = useTagStyle();
  const stale = !item.noteExists;
  const degraded = scale < DEGRADED_SCALE;

  // 降级渲染：标题胶囊（k < 0.5）
  if (degraded) {
    return (
      <div
        onPointerDown={(event) => onPointerDown(event, item)}
        onDoubleClick={() => {
          if (item.noteExists && item.noteId) {
            onOpen(item);
          }
        }}
        title={item.title}
        style={{ left: item.x, top: item.y, zIndex: 1000 + Math.round(item.z) }}
        className={`absolute flex max-w-[240px] cursor-grab items-center gap-1.5 rounded-full border bg-elevated px-2.5 py-1 text-xs shadow-sm select-none ${
          selected ? "border-accent ring-1 ring-accent" : "border-border"
        } ${stale ? "opacity-50 saturate-0" : ""}`}
      >
        <span
          aria-hidden="true"
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            item.kind === "card"
              ? "bg-card"
              : item.kind === "table"
                ? "bg-table"
                : "bg-long"
          }`}
        />
        <span className="truncate font-medium text-fg">{item.title}</span>
        {stale ? (
          <span className="shrink-0 rounded bg-subtle px-1 text-[10px] text-fg-muted">
            已失效
          </span>
        ) : null}
      </div>
    );
  }

  const isCard = item.kind === "card";
  const isTable = item.kind === "table";

  return (
    <div
      onPointerDown={(event) => onPointerDown(event, item)}
      onDoubleClick={() => {
        if (item.noteExists && item.noteId) {
          onOpen(item);
        }
      }}
      style={{
        left: item.x,
        top: item.y,
        width: item.width,
        height: item.height,
        zIndex: 1000 + Math.round(item.z),
      }}
      className={`group absolute flex cursor-grab flex-col overflow-hidden rounded-lg border bg-elevated p-3 shadow-sm select-none ${
        selected ? "border-accent ring-2 ring-accent/30" : "border-border"
      } ${stale ? "opacity-55 saturate-0" : ""}`}
    >
      {/* 类型徽标 + 悬停移除按钮 */}
      <div className="flex items-center justify-between gap-1.5">
        {stale ? (
          <span className="inline-flex items-center gap-1 rounded bg-danger-soft px-1.5 py-0.5 text-[11px] font-medium text-danger">
            已失效
          </span>
        ) : (
          <span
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
            {item.kind ? KIND_LABELS[item.kind] : "卡片"}
          </span>
        )}
        <button
          type="button"
          title="从画布移除"
          aria-label={`从画布移除「${item.title}」`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onRemove(item);
          }}
          className="invisible shrink-0 rounded p-0.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg group-hover:visible"
        >
          <XIcon size={12} />
        </button>
      </div>

      <h3 className="mt-2 line-clamp-2 text-[13px] font-semibold leading-snug text-fg">
        {item.title}
      </h3>

      {!stale && item.excerpt ? (
        <p className="mt-1.5 line-clamp-4 text-[11px] leading-relaxed text-fg-secondary">
          {item.excerpt}
        </p>
      ) : null}

      {!stale && item.tags.length > 0 ? (
        <div className="mt-auto flex flex-wrap items-center gap-1 pt-2">
          {item.tags.slice(0, MAX_VISIBLE_TAGS).map((tag) => {
            const pill = getTagPillProps(tag);
            return (
              <span
                key={tag}
                style={pill.style}
                className={`inline-flex items-center rounded-full border px-1.5 py-0 text-[10px] font-medium ${pill.className}`}
              >
                #{tag}
              </span>
            );
          })}
          {item.tags.length > MAX_VISIBLE_TAGS ? (
            <span className="px-0.5 text-[10px] text-fg-muted">
              +{item.tags.length - MAX_VISIBLE_TAGS}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
