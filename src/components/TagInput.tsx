import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTags, useTagStyle } from "../hooks";
import { normalizeTags, parseTags } from "../lib/format";
import { TagIcon, XIcon } from "./Icons";

interface TagInputProps {
  compact?: boolean;
  tags: string[];
  onTagsChange: (tags: string[]) => void;
  draft: string;
  onDraftChange: (draft: string) => void;
}

const MAX_SUGGESTIONS = 50;

/** 在标签文本中高亮与关键字匹配的片段。 */
function renderMatchedTag(tag: string, keyword: string): ReactNode {
  if (keyword === "") {
    return <span>#{tag}</span>;
  }
  const lowerTag = tag.toLowerCase();
  const index = lowerTag.indexOf(keyword);
  if (index < 0) {
    return <span>#{tag}</span>;
  }
  return (
    <span>
      #{tag.slice(0, index)}
      <span className="font-bold">{tag.slice(index, index + keyword.length)}</span>
      {tag.slice(index + keyword.length)}
    </span>
  );
}

/**
 * 交互式标签胶囊编辑器：支持逗号/回车新增、退格删除与失焦自动提交。
 * 聚焦后弹出可搜索的公用标签面板：输入即时过滤，↑/↓ 高亮、回车选用，
 * 无匹配时提示直接回车创建新标签，Esc 关闭面板。
 */
export function TagInput({
  compact = false,
  tags,
  onTagsChange,
  draft,
  onDraftChange,
}: TagInputProps): JSX.Element {
  const { getTagPillProps } = useTagStyle();
  const tagsQuery = useTags();
  const [isFocused, setIsFocused] = useState(false);
  const [isDismissed, setIsDismissed] = useState(false);
  const [highlightIndex, setHighlightIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);

  const keyword = draft.trim().replace(/^#+/, "").toLowerCase();

  const suggestedTags = useMemo(() => {
    const existing = new Set(tags);
    return (tagsQuery.data ?? [])
      .filter((tag) => !existing.has(tag))
      .filter((tag) => (keyword === "" ? true : tag.toLowerCase().includes(keyword)))
      .slice(0, MAX_SUGGESTIONS);
  }, [tagsQuery.data, tags, keyword]);

  const openSuggestions = isFocused && !isDismissed;

  const commitDraft = () => {
    const parsed = parseTags(draft);
    if (parsed.length > 0) {
      onTagsChange(normalizeTags([...tags, ...parsed]));
    }
    if (draft !== "") {
      onDraftChange("");
    }
    setHighlightIndex(-1);
  };

  const addSuggestion = (tag: string) => {
    onTagsChange(normalizeTags([...tags, tag]));
    onDraftChange("");
    setHighlightIndex(-1);
    inputRef.current?.focus();
  };

  const handleFocus = () => {
    setIsFocused(true);
    setIsDismissed(false);
    setHighlightIndex(-1);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      if (openSuggestions) {
        event.preventDefault();
        setIsDismissed(true);
        setHighlightIndex(-1);
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!openSuggestions || suggestedTags.length === 0) {
        return;
      }
      event.preventDefault();
      setIsDismissed(false);
      setHighlightIndex((current) => {
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const next = current + delta;
        if (next < 0) {
          return suggestedTags.length - 1;
        }
        if (next >= suggestedTags.length) {
          return 0;
        }
        return next;
      });
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const highlighted =
        highlightIndex >= 0 ? suggestedTags[highlightIndex] : undefined;
      if (openSuggestions && highlighted !== undefined) {
        addSuggestion(highlighted);
        return;
      }
      commitDraft();
      return;
    }
    if (event.key === "," || event.key === "，") {
      event.preventDefault();
      commitDraft();
      return;
    }
    if (event.key === "Backspace" && draft === "" && tags.length > 0) {
      event.preventDefault();
      onTagsChange(tags.slice(0, -1));
    }
  };

  const removeTag = (target: string) => {
    onTagsChange(tags.filter((tag) => tag !== target));
  };

  const hasAllTags = (tagsQuery.data ?? []).length > 0;
  const panelHint = keyword
    ? `无匹配的公用标签 · 回车创建「${keyword}」`
    : "输入以搜索公用标签 · 回车创建新标签";

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {!compact && <TagIcon size={13} className="mr-0.5 text-fg-muted" />}
      {tags.map((tag) => {
        const pill = getTagPillProps(tag);
        return (
          <span
            key={tag}
            style={pill.style}
            className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors ${pill.className}`}
          >
            <span className="truncate" title={tag}>#{tag}</span>
            <button
              type="button"
              onClick={() => removeTag(tag)}
              aria-label={`移除标签 ${tag}`}
              className="rounded-full p-0.5 opacity-70 transition-colors hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/15"
            >
              <XIcon size={11} />
            </button>
          </span>
        );
      })}
      <div className={compact ? "relative w-full" : "relative min-w-[140px] flex-1"}>
        <input
          ref={inputRef}
          type="text"
          value={draft}
          role="combobox"
          aria-expanded={openSuggestions}
          aria-autocomplete="list"
          aria-label="添加标签"
          onFocus={handleFocus}
          onChange={(event) => {
            const next = event.target.value;
            setHighlightIndex(-1);
            if (next.includes(",") || next.includes("，")) {
              const parsed = parseTags(next);
              if (parsed.length > 0) {
                onTagsChange(normalizeTags([...tags, ...parsed]));
              }
              onDraftChange("");
            } else {
              onDraftChange(next);
            }
          }}
          onKeyDown={handleKeyDown}
          onBlur={() => {
            setIsFocused(false);
            commitDraft();
          }}
          placeholder={compact ? "搜索或添加标签…" : tags.length === 0 ? "搜索或添加标签（回车或逗号确认）…" : "+ 标签"}
          className="w-full bg-transparent py-0.5 text-xs text-fg placeholder:text-fg-muted focus:outline-none"
        />

        {openSuggestions ? (
          <div className={`absolute left-0 top-full z-30 mt-1.5 rounded-lg border border-border bg-elevated p-2 shadow-lg ${compact ? "w-full" : "w-64"}`}>
            <div className="mb-1.5 text-[10px] font-medium text-fg-muted">
              {suggestedTags.length > 0
                ? "搜索或点击选用公用标签（↑/↓ + 回车）"
                : hasAllTags
                  ? panelHint
                  : "暂无公用标签 · 输入后回车即可创建"}
            </div>
            {suggestedTags.length > 0 ? (
              <div className="flex max-h-44 flex-wrap gap-1 overflow-y-auto">
                {suggestedTags.map((tag, index) => {
                  const pill = getTagPillProps(tag, { interactive: true });
                  return (
                    <button
                      key={tag}
                      type="button"
                      aria-selected={highlightIndex === index}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        addSuggestion(tag);
                      }}
                      style={pill.style}
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        highlightIndex === index ? "ring-2 ring-accent/60" : ""
                      } ${pill.className}`}
                    >
                      {renderMatchedTag(tag, keyword)}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
