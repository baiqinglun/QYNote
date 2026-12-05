// 画布组框（design.md §5.1 / PRD R4）：与卡片同层实体的成员关系框——
// 无填充、虚线边框、色点标题；双击改名（行内输入）、悬停按钮换色 / 解组 / 删除组。
// 组不可嵌套：组框不允许被拖进另一个组（后端 service 亦校验）。

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { TAG_COLOR_OPTIONS, type TagColorKey } from "../lib/tagStyle";
import type { CanvasItem } from "../lib/types";
import { TrashIcon, UngroupIcon } from "./Icons";

interface CanvasGroupBoxProps {
  item: CanvasItem;
  selected: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>, item: CanvasItem) => void;
  onTitleCommit: (id: string, title: string) => void;
  onColorChange: (id: string, color: string | null) => void;
  onUngroup: (id: string) => void;
  onDelete: (id: string) => void;
}

function groupColorSwatch(color: string | null): string {
  const option = TAG_COLOR_OPTIONS.find((entry) => entry.key === color);
  // 无色 / 未知 key：中性灰（对齐 fg-muted 色相）
  return option?.swatch ?? "hsl(28 5% 47%)";
}

/** 画布组框：成员关系的空间表达，拖动组框带动全部成员。 */
export function CanvasGroupBox({
  item,
  selected,
  onPointerDown,
  onTitleCommit,
  onColorChange,
  onUngroup,
  onDelete,
}: CanvasGroupBoxProps): JSX.Element {
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(item.title);
  const [isPaletteOpen, setIsPaletteOpen] = useState(false);
  const paletteRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const borderColor = groupColorSwatch(item.color);
  const elevated = isEditingTitle || isPaletteOpen;

  // 颜色小菜单：Esc / 点击外部关闭（参照 LinkPickerPopover 定位与关闭模式）
  useEffect(() => {
    if (!isPaletteOpen) {
      return;
    }
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        paletteRef.current &&
        event.target instanceof Node &&
        !paletteRef.current.contains(event.target)
      ) {
        setIsPaletteOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsPaletteOpen(false);
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isPaletteOpen]);

  const beginEditTitle = () => {
    setTitleDraft(item.title);
    setIsEditingTitle(true);
  };

  const commitTitle = () => {
    setIsEditingTitle(false);
    onTitleCommit(item.id, titleDraft);
  };

  return (
    <div
      onPointerDown={(event) => onPointerDown(event, item)}
      onContextMenu={(event) => event.preventDefault()}
      style={{
        left: item.x,
        top: item.y,
        width: item.width,
        height: item.height,
        zIndex: (elevated ? 5000 : 0) + Math.round(item.z),
        borderColor,
      }}
      className={`group absolute cursor-grab rounded-xl border-2 border-dashed select-none ${
        selected ? "shadow-md ring-2 ring-accent/40" : "shadow-none"
      }`}
    >
      {/* 标题条：色点 + 名称（双击改名） */}
      <div
        className="absolute -top-[13px] left-3 flex max-w-[220px] items-center gap-1.5 rounded-full border border-border bg-elevated px-2 py-0.5 shadow-sm"
        onDoubleClick={(event) => {
          event.stopPropagation();
          if (!isEditingTitle) {
            beginEditTitle();
          }
        }}
      >
        <span
          aria-hidden="true"
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: borderColor }}
        />
        {isEditingTitle ? (
          <input
            ref={inputRef}
            autoFocus
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            onBlur={commitTitle}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitTitle();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setIsEditingTitle(false);
              }
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            aria-label="组名称"
            className="w-32 select-text bg-transparent text-xs text-fg focus:outline-none"
          />
        ) : (
          <span className="truncate text-xs font-medium text-fg">{item.title}</span>
        )}
      </div>

      {/* 悬停操作按钮：换色 / 解组 / 删除组（成员保留原位） */}
      <div className="absolute right-2 top-2 flex items-center gap-1 rounded-md border border-border bg-elevated/95 p-0.5 opacity-0 shadow-sm transition-opacity group-hover:opacity-100">
        <button
          type="button"
          title="组颜色"
          aria-label={`设置组「${item.title}」颜色`}
          aria-expanded={isPaletteOpen}
          aria-haspopup="menu"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            setIsPaletteOpen((prev) => !prev);
          }}
          className="rounded p-1 transition-colors hover:bg-hover"
        >
          <span
            aria-hidden="true"
            className="block h-3 w-3 rounded-full border border-border"
            style={{ backgroundColor: borderColor }}
          />
        </button>
        <button
          type="button"
          title="解组（成员保留原位）"
          aria-label={`解组「${item.title}」`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onUngroup(item.id);
          }}
          className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <UngroupIcon size={13} />
        </button>
        <button
          type="button"
          title="删除组（成员保留原位）"
          aria-label={`删除组「${item.title}」`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onDelete(item.id);
          }}
          className="rounded p-1 text-fg-muted transition-colors hover:bg-danger-soft hover:text-danger"
        >
          <TrashIcon size={13} />
        </button>
      </div>

      {/* 颜色小菜单：复用标签色板 */}
      {isPaletteOpen ? (
        <div
          ref={paletteRef}
          role="menu"
          aria-label="组颜色"
          className="absolute right-2 top-10 z-10 w-36 rounded-lg border border-border bg-elevated p-2 shadow-lg"
        >
          <div className="grid grid-cols-4 gap-1.5">
            {TAG_COLOR_OPTIONS.map((option) => (
              <button
                key={option.key}
                type="button"
                role="menuitemradio"
                aria-checked={item.color === option.key}
                title={option.label}
                aria-label={option.label}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onColorChange(item.id, option.key as TagColorKey);
                  setIsPaletteOpen(false);
                }}
                className="flex h-6 w-6 items-center justify-center rounded-full transition-transform hover:scale-110"
              >
                <span
                  aria-hidden="true"
                  className={`block h-4 w-4 rounded-full border ${
                    item.color === option.key ? "ring-2 ring-accent ring-offset-1" : "border-border"
                  }`}
                  style={{ backgroundColor: option.swatch }}
                />
              </button>
            ))}
          </div>
          <button
            type="button"
            role="menuitem"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onColorChange(item.id, null);
              setIsPaletteOpen(false);
            }}
            className="mt-1.5 w-full rounded-md px-1.5 py-1 text-left text-[11px] text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            无颜色
          </button>
        </div>
      ) : null}
    </div>
  );
}
