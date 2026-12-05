import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { HeadingIcon, ListIcon } from "../Icons";

interface OutlineEditorProps {
  value: string;
  onChange: (next: string) => void;
}

const EXAMPLE_MARKDOWN = `# 中心主题
## 核心目标
- 明确需求与边界
  - 梳理核心场景
  - 评估优先级
- 制定里程碑计划
## 实施方案
- 模块拆分与架构
  - 数据层设计
  - 视图层交互
- 联调与验证
## 风险与应对
- 关键依赖提前确认
- 预留缓冲时间`;

/** Tab 与空列表项回车共用的缩进单位。 */
const INDENT_UNIT = "  ";

/** 空列表项退回一级；顶层返回 null，退出列表。 */
export function nextContentForEmptyEnter(
  indent: string,
  marker: string,
  hasTask: boolean,
  ordered: boolean,
): string | null {
  if (indent.length === 0) return null;
  const removed = indent.endsWith("\t") ? 1 : Math.min(2, indent.length - indent.trimEnd().length);
  const parentIndent = indent.slice(0, indent.length - removed);
  return `${parentIndent}${ordered ? `1${marker}` : marker} ${hasTask ? "[ ] " : ""}`;
}

/** Markdown 大纲编辑器：回车续写列表，空列表项回车退回上一级。 */
export function OutlineEditor({ value, onChange }: OutlineEditorProps): JSX.Element {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingSelectionRef = useRef<{
    start: number;
    end: number;
    scrollTop: number;
  } | null>(null);

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending) {
      return;
    }
    pendingSelectionRef.current = null;
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    el.focus({ preventScroll: true });
    el.setSelectionRange(pending.start, pending.end);
    el.scrollTop = pending.scrollTop;
    const rafId = window.requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.scrollTop = pending.scrollTop;
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [value]);

  const applySelectionAfterChange = (
    el: HTMLTextAreaElement | null,
    start: number,
    end: number,
  ): void => {
    if (!el) {
      return;
    }
    pendingSelectionRef.current = { start, end, scrollTop: el.scrollTop };
  };

  const indentLines = (outdent: boolean) => {
    const el = textareaRef.current;
    if (!el) {
      return;
    }
    const selStart = el.selectionStart;
    const selEnd = el.selectionEnd;
    const lineStart = value.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
    const rawLineEnd = value.indexOf("\n", selEnd);
    const lineEnd = rawLineEnd === -1 ? value.length : rawLineEnd;

    const block = value.slice(lineStart, lineEnd);
    const lines = block.split("\n");
    let firstLineDelta = 0;
    let totalDelta = 0;

    const updated = lines.map((line, index) => {
      if (!outdent) {
        if (index === 0) {
          firstLineDelta = INDENT_UNIT.length;
        }
        totalDelta += INDENT_UNIT.length;
        return `${INDENT_UNIT}${line}`;
      }
      let removed = 0;
      if (line.startsWith(INDENT_UNIT)) {
        removed = INDENT_UNIT.length;
      } else if (line.startsWith("\t") || line.startsWith(" ")) {
        removed = 1;
      }
      if (index === 0) {
        firstLineDelta = -removed;
      }
      totalDelta -= removed;
      return line.slice(removed);
    });

    const nextValue =
      value.slice(0, lineStart) + updated.join("\n") + value.slice(lineEnd);
    if (nextValue === value) {
      return;
    }
    applySelectionAfterChange(
      el,
      Math.max(lineStart, selStart + firstLineDelta),
      Math.max(Math.max(lineStart, selStart + firstLineDelta), selEnd + totalDelta),
    );
    onChange(nextValue);
  };

  const insertSnippet = (prefix: string, placeholder: string) => {
    const el = textareaRef.current;
    if (!el) {
      const next = value.trim() === "" ? `${prefix}${placeholder}` : `${value.replace(/\n+$/, "")}\n${prefix}${placeholder}`;
      onChange(next);
      return;
    }
    const pos = el.selectionStart;
    const lineStart = value.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
    const rawEnd = value.indexOf("\n", pos);
    const lineEnd = rawEnd === -1 ? value.length : rawEnd;
    const currentLine = value.slice(lineStart, lineEnd);

    if (currentLine.trim() === "") {
      const insertion = `${prefix}${placeholder}`;
      const next = value.slice(0, lineStart) + insertion + value.slice(lineEnd);
      onChange(next);
      applySelectionAfterChange(
        el,
        lineStart + prefix.length,
        lineStart + insertion.length,
      );
    } else {
      const insertAt = lineEnd;
      const insertion = `\n${prefix}${placeholder}`;
      const next = value.slice(0, insertAt) + insertion + value.slice(insertAt);
      onChange(next);
      applySelectionAfterChange(
        el,
        insertAt + 1 + prefix.length,
        insertAt + insertion.length,
      );
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }

    if (event.key === "Tab") {
      event.preventDefault();
      indentLines(event.shiftKey);
      return;
    }

    if (event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      const el = event.currentTarget;
      const selStart = el.selectionStart;
      const selEnd = el.selectionEnd;
      if (selStart !== selEnd) {
        return;
      }
      const lineStart = value.lastIndexOf("\n", Math.max(0, selStart - 1)) + 1;
      const beforeCaret = value.slice(lineStart, selStart);
      const lineEndIdx = value.indexOf("\n", selStart);
      const afterCaret =
        lineEndIdx === -1 ? value.slice(selStart) : value.slice(selStart, lineEndIdx);

      // 匹配无序列表（含任务勾选）
      const unordered = /^(\s*)([-*+])(\s+(?:\[(?: |x|X)\]\s+)?)?(.*)$/.exec(
        beforeCaret,
      );
      if (unordered && (unordered[3] !== undefined || beforeCaret.trim() === unordered[2])) {
        const indent = unordered[1] ?? "";
        const marker = unordered[2] ?? "-";
        const hasTask = unordered[3]?.includes("[") ?? false;
        const content = (unordered[4] ?? "") + afterCaret;
        if (content.trim() === "") {
          // 空项退回一级；顶层空项退出列表。
          event.preventDefault();
          const indented = nextContentForEmptyEnter(indent, marker, hasTask, false);
          if (indented !== null) {
            const replaceEnd = lineEndIdx === -1 ? value.length : lineEndIdx;
            const next = value.slice(0, lineStart) + indented + value.slice(replaceEnd);
            onChange(next);
            const caret = lineStart + indented.length;
            applySelectionAfterChange(el, caret, caret);
            return;
          }
          const next = value.slice(0, lineStart) + value.slice(lineEndIdx === -1 ? value.length : lineEndIdx);
          onChange(next);
          applySelectionAfterChange(el, lineStart, lineStart);
          return;
        }
        event.preventDefault();
        const continuation = `\n${indent}${marker} ${hasTask ? "[ ] " : ""}`;
        const next =
          value.slice(0, selStart) + continuation + value.slice(selStart);
        onChange(next);
        const caret = selStart + continuation.length;
        applySelectionAfterChange(el, caret, caret);
        return;
      }

      // 匹配有序列表
      const ordered = /^(\s*)(\d+)([.)])(\s+(?:\[(?: |x|X)\]\s+)?)?(.*)$/.exec(
        beforeCaret,
      );
      if (ordered && ordered[3] && ordered[4] !== undefined) {
        const indent = ordered[1] ?? "";
        const num = Number(ordered[2] ?? "1");
        const delim = ordered[3];
        const hasTask = ordered[4].includes("[");
        const content = (ordered[5] ?? "") + afterCaret;
        if (content.trim() === "") {
          // 有序列表同样退回一级；顶层空项退出列表。
          event.preventDefault();
          const indented = nextContentForEmptyEnter(indent, delim, hasTask, true);
          if (indented !== null) {
            const replaceEnd = lineEndIdx === -1 ? value.length : lineEndIdx;
            const next = value.slice(0, lineStart) + indented + value.slice(replaceEnd);
            onChange(next);
            const caret = lineStart + indented.length;
            applySelectionAfterChange(el, caret, caret);
            return;
          }
          const next = value.slice(0, lineStart) + value.slice(lineEndIdx === -1 ? value.length : lineEndIdx);
          onChange(next);
          applySelectionAfterChange(el, lineStart, lineStart);
          return;
        }
        event.preventDefault();
        const continuation = `\n${indent}${num + 1}${delim} ${hasTask ? "[ ] " : ""}`;
        const next =
          value.slice(0, selStart) + continuation + value.slice(selStart);
        onChange(next);
        const caret = selStart + continuation.length;
        applySelectionAfterChange(el, caret, caret);
      }
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      {/* 顶部快捷语法工具条 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-list/50 px-4 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => insertSnippet("# ", "中心主题")}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <HeadingIcon size={12} />
            <span># 主题</span>
          </button>
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => insertSnippet("## ", "一级分支")}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <span>## 分支</span>
          </button>
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => insertSnippet("- ", "子项内容")}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <ListIcon size={12} />
            <span>- 子项</span>
          </button>
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => indentLines(false)}
            className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            Tab 缩进
          </button>
          <span className="text-[11px] text-fg-muted">空项回车 = 退回上一级</span>
        </div>

        {value.trim() === "" ? (
          <button
            type="button"
            onClick={() => onChange(EXAMPLE_MARKDOWN)}
            className="rounded-md bg-accent-soft px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent hover:text-accent-fg"
          >
            插入示例大纲
          </button>
        ) : null}
      </div>

      {/* Markdown 大纲正文输入区 */}
      <textarea
        ref={textareaRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={handleKeyDown}
        spellCheck={false}
        placeholder={`使用 Markdown 语法编写流程图大纲，例如：\n# 中心主题\n## 分支一\n- 步骤 A\n  - 细节说明\n## 分支二\n- 步骤 B`}
        aria-label="Markdown 流程图大纲编辑器"
        className="scrollable min-h-0 flex-1 resize-none bg-canvas px-6 py-5 font-mono text-sm leading-relaxed text-fg placeholder:text-fg-muted/75 focus:outline-none"
      />

      {/* 底部语法提示 */}
      <div className="shrink-0 border-t border-border-subtle bg-list/40 px-4 py-1.5 text-[11px] text-fg-muted">
        Markdown 大纲模式：支持 `#` 标题层级、`-` / `*` / `1.` 缩进列表 · `Tab` / `Shift+Tab` 调整缩进 · 空项回车 = 退回上一级（顶层退出列表）· 切换到「视图」渲染为 XMind 方块图
      </div>
    </div>
  );
}
