import { setOutlineMatchLevel, setOutlineNumbering, useOutlineMatchLevel, useOutlineNumbering } from "../../hooks/useOutlineNumbering";
import { setCodeLineNumbers, setCodeTheme, useCodeLineNumbers, useCodeTheme, type CodeTheme } from "../../hooks/useCodeTheme";
import { CodeBlock } from "../CodeBlock";
import { DEFAULT_EDITOR_WIDTH, MAX_EDITOR_WIDTH, MIN_EDITOR_WIDTH, setEditorWidth, useEditorWidth } from "../../hooks/useEditorWidth";
import { setAutoSaveEnabled, useAutoSaveEnabled } from "../../hooks/useAutoSave";

const OPTIONS: { value: CodeTheme; label: string }[] = [
  { value: "auto", label: "跟随界面" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
  { value: "none", label: "关闭高亮" },
];
const rowClass = "grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-x-3 gap-y-2";
const nameClass = "pt-1 text-sm font-medium text-fg";

export function EditorSection({ latexHintsEnabled, onLatexHintsEnabledChange }: { latexHintsEnabled: boolean; onLatexHintsEnabledChange: (enabled: boolean) => void }): JSX.Element {
  const numbering = useOutlineNumbering();
  const matchLevel = useOutlineMatchLevel();
  const theme = useCodeTheme();
  const lineNumbers = useCodeLineNumbers();
  const editorWidth = useEditorWidth();
  const autoSave = useAutoSaveEnabled();
  return (
    <div className="space-y-4">
      <section className={rowClass}>
        <h3 className={nameClass}>自动保存</h3><div className="space-y-1"><p className="text-xs text-fg-muted">笔记和表格停止输入 2 秒后自动保存。连续编辑时每 30 秒保留本地草稿，关闭自动保存后仍保留草稿。</p>
        <button type="button" role="switch" aria-checked={autoSave} aria-label="自动保存" onClick={() => setAutoSaveEnabled(!autoSave)} className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${autoSave ? "border-accent bg-accent-soft text-accent" : "border-border bg-subtle text-fg-muted"}`}>{autoSave ? "已开启" : "已关闭"}</button>
        </div></section>
      <hr className="border-border-subtle" />
      <section className={rowClass}>
        <h3 className={nameClass}>笔记正文宽度</h3><div className="min-w-0 space-y-2">
        <div className="flex items-center justify-between gap-2"><p className="text-xs text-fg-muted">调整编辑和预览时的最大宽度，窄屏会自动适应。</p><span className="shrink-0 text-xs tabular-nums text-fg-secondary">{editorWidth === 0 ? "铺满" : `${editorWidth} px`}</span></div>
        <input type="range" aria-label="笔记正文宽度" min={MIN_EDITOR_WIDTH} max={MAX_EDITOR_WIDTH} step={40} value={editorWidth || DEFAULT_EDITOR_WIDTH} disabled={editorWidth === 0} onChange={(event) => setEditorWidth(Number(event.target.value))} className="w-full accent-accent disabled:opacity-40" />
        <label className="flex items-center gap-2 text-sm text-fg-secondary"><input type="checkbox" checked={editorWidth === 0} onChange={(event) => setEditorWidth(event.target.checked ? 0 : DEFAULT_EDITOR_WIDTH)} />铺满可用宽度</label>
        </div></section>
      <hr className="border-border-subtle" />
      <section className={rowClass}>
        <h3 className={nameClass}>目录自动编号</h3><div className="space-y-1"><p className="text-xs text-fg-muted">按标题层级显示编号，例如 1、1.1、1.1.1。</p>
        <button type="button" role="switch" aria-checked={numbering} aria-label="目录自动编号" onClick={() => setOutlineNumbering(!numbering)} className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${numbering ? "border-accent bg-accent-soft text-accent" : "border-border bg-subtle text-fg-muted"}`}>{numbering ? "已开启" : "已关闭"}</button>
        </div></section>
      <section className={rowClass}>
        <h3 className={nameClass}>匹配标题级别</h3><div className="space-y-1"><p className="text-xs text-fg-muted">开启后，二级标题显示两级编号。关闭时从文档最高级标题开始编号。</p>
        <button type="button" role="switch" aria-checked={matchLevel} aria-label="匹配标题级别" onClick={() => setOutlineMatchLevel(!matchLevel)} className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${matchLevel ? "border-accent bg-accent-soft text-accent" : "border-border bg-subtle text-fg-muted"}`}>{matchLevel ? "已开启" : "已关闭"}</button>
        </div></section>
      <hr className="border-border-subtle" />
      <section className={rowClass}>
        <h3 className={nameClass}>LaTeX 语法提示</h3><div className="space-y-1"><p className="text-xs text-fg-muted">在公式中书写时显示命令补全、常用模板与实时预览。</p>
        <button type="button" role="switch" aria-checked={latexHintsEnabled} aria-label="LaTeX 语法提示" onClick={() => onLatexHintsEnabledChange(!latexHintsEnabled)} className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${latexHintsEnabled ? "border-accent bg-accent-soft text-accent" : "border-border bg-subtle text-fg-muted"}`}>{latexHintsEnabled ? "已开启" : "已关闭"}</button>
        </div></section>
      <hr className="border-border-subtle" />
      <div>
        <h3 className="text-sm font-medium text-fg">代码块高亮</h3>
        <p className="mt-1 text-xs text-fg-muted">选择编辑和预览页面中代码块的高亮效果。</p>
      </div>
      <label className={`${rowClass} text-sm text-fg-secondary`}>
        高亮效果
        <select value={theme} onChange={(event) => setCodeTheme(event.target.value as CodeTheme)} className="rounded-md border border-border bg-elevated px-3 py-1.5 text-sm text-fg">
          {OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </label>
      <section className={rowClass}>
        <h3 className={nameClass}>代码块行号</h3><div className="space-y-1"><p className="text-xs text-fg-muted">在代码块旁显示行号，不影响复制的代码。</p>
        <button type="button" role="switch" aria-checked={lineNumbers} aria-label="代码块行号" onClick={() => setCodeLineNumbers(!lineNumbers)} className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium ${lineNumbers ? "border-accent bg-accent-soft text-accent" : "border-border bg-subtle text-fg-muted"}`}>{lineNumbers ? "已开启" : "已关闭"}</button>
        </div></section>
      <div className={rowClass}><span className={nameClass}>效果预览</span>
      <div className="markdown-prose min-w-0"><CodeBlock language="javascript" code={'// 代码高亮预览\nfunction greet(name) {\n  return `Hello, ${name}!`;\n}'} /></div></div>
      <p className="text-xs leading-relaxed text-fg-muted">为代码围栏指定语言（如 javascript、python）即可启用相应高亮；未识别的语言显示为纯文本。</p>
    </div>
  );
}
