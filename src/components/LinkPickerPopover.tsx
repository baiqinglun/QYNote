import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { KIND_LABELS, RESOURCE_CATEGORY_LABELS } from "../lib/constants";
import type { NoteSummary, ResourceItem } from "../lib/types";
import { CardIcon, DocumentIcon, FileIcon, GlobeIcon, ImageIcon, SearchIcon, TableIcon, XIcon } from "./Icons";

interface LinkPickerPopoverProps {
  isOpen: boolean;
  notes: NoteSummary[];
  currentNoteId: string;
  resources?: ResourceItem[];
  onSelect: (note: NoteSummary) => void;
  onSelectResource?: (resource: ResourceItem, asImage?: boolean) => void;
  onClose: () => void;
}

type LinkPickerScope = "all" | "notes" | "resources";

type LinkPickerCandidate =
  | { type: "note"; note: NoteSummary }
  | { type: "resource"; resource: ResourceItem };

/** 按标题或资料名称/标签搜索并插入笔记或资料库引用的选择器浮层。 */
export function LinkPickerPopover({
  isOpen,
  notes,
  currentNoteId,
  resources = [],
  onSelect,
  onSelectResource,
  onClose,
}: LinkPickerPopoverProps): JSX.Element | null {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<LinkPickerScope>("all");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const canPickResources = onSelectResource !== undefined;

  const candidates = useMemo<LinkPickerCandidate[]>(() => {
    const trimmed = query.trim().toLowerCase();
    const noteItems: LinkPickerCandidate[] =
      scope === "resources"
        ? []
        : notes
            .filter((note) => note.id !== currentNoteId)
            .filter((note) =>
              trimmed === "" ? true : note.title.toLowerCase().includes(trimmed),
            )
            .map((note) => ({ type: "note", note }));

    const resourceItems: LinkPickerCandidate[] =
      !canPickResources || scope === "notes"
        ? []
        : resources
            .filter((res) => {
              if (trimmed === "") {
                return true;
              }
              return (
                res.name.toLowerCase().includes(trimmed) ||
                res.extension.toLowerCase().includes(trimmed) ||
                res.description.toLowerCase().includes(trimmed) ||
                res.tags.some((tag) => tag.toLowerCase().includes(trimmed))
              );
            })
            .map((resource) => ({ type: "resource", resource }));

    return [...noteItems, ...resourceItems].slice(0, 16);
  }, [notes, currentNoteId, resources, canPickResources, scope, query]);

  useEffect(() => {
    if (!isOpen) {
      setQuery("");
      setScope("all");
      setActiveIndex(0);
      return;
    }
    inputRef.current?.focus();

    const handleOutsideClick = (event: MouseEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        onClose();
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    return () => window.removeEventListener("mousedown", handleOutsideClick);
  }, [isOpen, onClose]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, scope]);

  if (!isOpen) {
    return null;
  }

  const selectCandidate = (candidate: LinkPickerCandidate) => {
    if (candidate.type === "note") {
      onSelect(candidate.note);
    } else {
      onSelectResource?.(candidate.resource, false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (candidates.length > 0) {
        setActiveIndex((prev) => (prev + 1) % candidates.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (candidates.length > 0) {
        setActiveIndex((prev) => (prev - 1 + candidates.length) % candidates.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const target = candidates[activeIndex];
      if (target) {
        selectCandidate(target);
      }
    }
  };

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-label="插入笔记或资料库引用"
      data-link-picker
      className="absolute left-0 top-full z-30 mt-1.5 w-80 rounded-lg border border-border bg-elevated shadow-lg"
    >
      <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
        <SearchIcon size={14} className="text-fg-muted" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={canPickResources ? "搜索笔记标题或资料名称/标签…" : "搜索目标笔记标题…"}
          aria-label="搜索目标笔记或资料"
          className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-muted focus:outline-none"
        />
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭链接选择器"
          title="关闭链接选择器"
          className="rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
        >
          <XIcon size={13} />
        </button>
      </div>

      {canPickResources ? (
        <div className="flex items-center gap-1 border-b border-border-subtle bg-list/50 px-2.5 py-1.5 text-[11px]">
          {(
            [
              { value: "all", label: "全部" },
              { value: "notes", label: "笔记" },
              { value: "resources", label: "资料库" },
            ] as const
          ).map((tab) => (
            <button
              key={tab.value}
              type="button"
              onClick={() => setScope(tab.value)}
              className={`rounded px-2 py-0.5 font-medium transition-colors ${
                scope === tab.value
                  ? "bg-elevated text-fg shadow-sm ring-1 ring-border"
                  : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}

      <div className="scrollable max-h-60 overflow-y-auto p-1.5" style={{ scrollbarGutter: "stable" }}>
        {candidates.length === 0 ? (
          <p className="px-2.5 py-4 text-center text-xs text-fg-muted">
            没有匹配的{scope === "resources" ? "资料文件" : scope === "notes" ? "笔记" : "笔记或资料"}
          </p>
        ) : (
          <ul className="space-y-0.5">
            {candidates.map((candidate, index) => {
              const isActive = index === activeIndex;
              if (candidate.type === "note") {
                const note = candidate.note;
                const isCard = note.kind === "card";
                return (
                  <li key={`note:${note.id}`}>
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => onSelect(note)}
                      className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${
                        isActive
                          ? "bg-accent-soft text-accent"
                          : "text-fg hover:bg-hover"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {isCard ? (
                          <CardIcon size={13} className="shrink-0 text-card" />
                        ) : note.kind === "table" ? (
                          <TableIcon size={13} className="shrink-0 text-table" />
                        ) : (
                          <DocumentIcon size={13} className="shrink-0 text-long" />
                        )}
                        <span className="truncate font-medium">{note.title}</span>
                      </span>
                      <span className="shrink-0 text-[10px] text-fg-muted">
                        {KIND_LABELS[note.kind]}
                      </span>
                    </button>
                  </li>
                );
              }

              const res = candidate.resource;
              const isImage = res.category === "image";
              return (
                <li
                  key={`res:${res.id}`}
                  className={`flex items-center gap-1 rounded-md transition-colors ${
                    isActive ? "bg-accent-soft text-accent" : "text-fg hover:bg-hover"
                  }`}
                >
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => onSelectResource?.(res, false)}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {isImage ? (
                        <ImageIcon size={13} className="shrink-0 text-card" />
                      ) : res.category === "web" ? (
                        <GlobeIcon size={13} className="shrink-0 text-success" />
                      ) : (
                        <FileIcon size={13} className="shrink-0 text-accent" />
                      )}
                      <span className="truncate font-medium">{res.name}</span>
                    </span>
                    {res.category === "web" ? (
                      <span
                        className="max-w-[45%] shrink-0 truncate text-[10px] text-fg-muted"
                        title={res.url}
                      >
                        {res.url}
                      </span>
                    ) : (
                      <span className="shrink-0 text-[10px] text-fg-muted">
                        资料·{RESOURCE_CATEGORY_LABELS[res.category]}
                      </span>
                    )}
                  </button>
                  {isImage ? (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelectResource?.(res, true);
                      }}
                      title="以 Markdown 图片语法嵌入"
                      className="mr-1.5 shrink-0 rounded border border-border bg-elevated px-1.5 py-0.5 text-[10px] font-medium text-fg-secondary hover:border-accent hover:text-accent"
                    >
                      插图
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
