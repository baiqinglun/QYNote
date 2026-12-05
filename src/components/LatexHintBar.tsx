import { useEffect, useRef } from "react";
import {
  LATEX_QUICK_CHIPS,
  type LatexHintContext,
  type LatexHintItem,
} from "../lib/latexHints";
import { XIcon } from "./Icons";
import { MathFormula } from "./MathFormula";

interface LatexHintBarProps {
  context: LatexHintContext;
  suggestions: LatexHintItem[];
  activeIndex: number;
  showCompletions: boolean;
  onActiveIndexChange: (index: number) => void;
  onSelectItem: (item: LatexHintItem) => void;
  onDismissCompletions: () => void;
}

/**
 * Markdown 编辑器 LaTeX 公式辅助提示条（固定高度，防止编辑区跳动）：
 * - 顶部单行固定快捷芯片与公式模式标识；
 * - 左侧显示命令补全列表或引导提示，右侧提供独立可滚动的实时公式预览。
 */
export function LatexHintBar({
  context,
  suggestions,
  activeIndex,
  showCompletions,
  onActiveIndexChange,
  onSelectItem,
  onDismissCompletions,
}: LatexHintBarProps): JSX.Element {
  const showMenu = showCompletions && suggestions.length > 0;
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!showMenu) {
      return;
    }
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, showMenu]);

  return (
    <div
      role="region"
      aria-label="LaTeX 公式书写提示"
      className="flex h-44 shrink-0 flex-col overflow-hidden border-b border-border-subtle bg-list/85"
    >
      {/* 顶部单行固定：模式徽标 + 常用快捷芯片 */}
      <div className="scrollable flex h-9 shrink-0 items-center gap-1.5 overflow-x-auto border-b border-border-subtle/70 px-4">
        <span className="inline-flex shrink-0 whitespace-nowrap items-center rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
          {context.mode === "block" ? "行间公式 $$" : "行内公式 $"}
        </span>

        {LATEX_QUICK_CHIPS.map((chip) => (
          <button
            key={chip.command}
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelectItem(chip)}
            title={`${chip.label}（${chip.insertText.replace(/\n/g, " ")}）`}
            className="inline-flex shrink-0 whitespace-nowrap items-center gap-1 rounded border border-border-subtle bg-elevated px-1.5 py-0.5 text-[11px] text-fg-secondary transition-colors hover:border-accent/50 hover:text-accent"
          >
            <span className="font-serif text-fg">{chip.symbol}</span>
            <span>{chip.label}</span>
          </button>
        ))}
      </div>

      {/* 主体：左命令提示区 + 右实时预览区 */}
      <div className="flex min-h-0 flex-1 divide-x divide-border-subtle/70 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-3 py-1.5">
          <div className="flex h-5 shrink-0 items-center justify-between gap-2 text-[10px] text-fg-muted">
            <span className="truncate">
              LaTeX 命令提示
              {showMenu && context.query !== "" ? ` · \\${context.query}` : ""}
            </span>

            {showMenu ? (
              <div className="flex shrink-0 items-center gap-2">
                <span className="hidden sm:inline">
                  ↑/↓ 选择 · Tab / Enter 插入 · Esc 收起
                </span>
                <button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={onDismissCompletions}
                  title="收起命令提示"
                  aria-label="收起命令提示"
                  className="rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                >
                  <XIcon size={11} />
                </button>
              </div>
            ) : (
              <span className="shrink-0">
                输入 <code className="rounded bg-subtle px-1 font-mono">\</code> 触发补全
              </span>
            )}
          </div>

          <div className="scrollable mt-1 min-h-0 flex-1 overflow-y-auto">
            {showMenu ? (
              <div
                ref={listRef}
                className="grid grid-cols-1 gap-1 sm:grid-cols-2 lg:grid-cols-3"
              >
                {suggestions.map((item, idx) => {
                  const active = idx === activeIndex;
                  return (
                    <button
                      key={item.command}
                      type="button"
                      data-active={active ? "true" : undefined}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => onActiveIndexChange(idx)}
                      onClick={() => onSelectItem(item)}
                      className={`flex items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors ${
                        active
                          ? "bg-accent-soft text-accent ring-1 ring-accent/35"
                          : "text-fg hover:bg-hover"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="inline-flex h-5 w-7 shrink-0 items-center justify-center rounded bg-subtle font-serif text-xs text-fg">
                          {item.symbol}
                        </span>
                        <span className="truncate font-mono text-[11px] font-medium">
                          \{item.command}
                        </span>
                      </span>
                      <span className="shrink-0 text-[10px] text-fg-muted">
                        {item.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex h-full items-center justify-center px-2 text-center text-xs text-fg-muted">
                <span>
                  输入 <code className="rounded bg-subtle px-1 font-mono">\</code> 打开命令补全（如{" "}
                  <code className="rounded bg-subtle px-1 font-mono">\frac</code>、
                  <code className="rounded bg-subtle px-1 font-mono">\sum</code>、
                  <code className="rounded bg-subtle px-1 font-mono">\alpha</code>），也可点击上方快捷结构直接插入
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="flex w-[36%] min-w-[180px] max-w-[340px] shrink-0 flex-col overflow-hidden bg-canvas/60 px-3 py-1.5">
          <div className="flex h-5 shrink-0 items-center justify-between text-[10px] text-fg-muted">
            <span>实时预览</span>
          </div>

          <div className="scrollable mt-1 flex min-h-0 flex-1 overflow-auto rounded border border-border-subtle bg-canvas px-2.5 py-1.5 text-xs text-fg">
            {context.formulaTex !== "" ? (
              <div className="m-auto max-w-full [&_.math-formula--block]:my-0 [&_.math-formula--block]:py-0">
                <MathFormula
                  tex={context.formulaTex}
                  display={context.mode === "block"}
                />
              </div>
            ) : (
              <span className="m-auto text-[11px] text-fg-muted">
                输入公式内容后在此实时预览
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
