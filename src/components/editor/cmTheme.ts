/**
 * CM6 主题：编辑正文与 Markdown 预览使用相同字体、字号和行高；
 * py-5/px-6 内边距、text-fg、
 * placeholder:text-fg-muted/60、focus:outline-none、scrollbar-gutter: stable）。
 * 颜色全部引用 tokens.css 的 CSS 变量，浅/深色主题自动跟随；
 * 背景透明（与容器 bg-canvas/bg-elevated 同层，不引入新表面色）、
 * 无边框（容器由外部提供），纯样式不改布局。
 *
 * 二期追加（R5–R8，实时渲染装饰）：
 * - cmMarkdownHighlight：@lezer/highlight 令牌样式（粗斜体/删除线/链接/引用/
 *   代码语言标签/语法标记淡化），基于 lang-markdown 内建 tag 映射；
 * - cmLivePreviewTheme：装饰类样式（标题分级、行内代码 chip、代码块底色、
 *   表头加粗、图片 widget 与占位条）。
 * 三期追加（R10–R14）：图片拖放悬停提示、数学 chip/块底色、列表标记着色、
 * 一级列表行悬挂缩进、引用块左竖线、`==高亮==` 内容 chip（lang-markdown
 * 扩展解析后与内建节点同路，不再是已知限制）。
 */
import { HighlightStyle } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

export const cmEditorTheme: Extension = EditorView.theme({
  // 编辑器根元素：撑满父级 flex 容器，不自带背景与边框
  "&": {
    height: "100%",
    backgroundColor: "transparent",
    color: "hsl(var(--color-fg))",
  },
  "&.cm-focused": {
    outline: "none",
  },
  // 正文排版与 .markdown-prose 一致，代码区域单独使用等宽字体。
  ".cm-scroller": {
    fontFamily: "var(--markdown-font-family)",
    fontSize: "var(--markdown-font-size)",
    fontWeight: "var(--markdown-font-weight)",
    lineHeight: "var(--markdown-line-height)",
    overflowY: "auto",
    scrollbarGutter: "stable",
  },
  // 内容区：py-5(20px) px-6(24px) 内边距；原生光标用 accent 色
  ".cm-content": {
    padding: "20px 24px",
    paddingBottom: "max(20px, calc(var(--editor-scroll-height, 0px) / 2))",
    width: "100%",
    maxWidth: "var(--note-content-width, 960px)",
    margin: "0 auto",
    caretColor: "hsl(var(--color-accent))",
    lineHeight: "var(--markdown-line-height)",
  },
  // CM6 自绘光标（drawSelection 场景）同样对齐 accent 色
  ".cm-cursor": {
    borderLeftColor: "hsl(var(--color-accent))",
  },
  // 原生选区色：accent 低透明度覆盖
  "& ::selection": {
    backgroundColor: "hsl(var(--color-accent) / 0.22)",
  },
  // placeholder() 扩展的占位文案色（1b 经 extensions 传入 placeholder 扩展）
  ".cm-placeholder": {
    color: "hsl(var(--color-fg-muted) / 0.6)",
  },
  // R12 图片拖放悬停提示：编辑器根类名由 CmEditor 的 dragover/drop 切换
  "&.cm-drop-image-target": {
    outline: "2px dashed hsl(var(--color-accent) / 0.5)",
    outlineOffset: "-3px",
  },
});

/**
 * R5/R8 令牌高亮（lang-markdown 内建 tag 映射）：
 * 粗体/斜体/删除线/链接/引用/hr/代码语言标签；标题分级样式不走 highlighter
 * （由装饰的行类 cm-md-h* 提供字号控制）；行内代码 chip 与围栏块底色及字体
 * 分别由装饰类提供，避免误伤围栏内容；
 * processingInstruction 淡化光标行可见的语法标记（`**`、反引号等）。
 */
export const cmMarkdownHighlight: HighlightStyle = HighlightStyle.define([
  { tag: t.keyword, color: "var(--editor-code-keyword, inherit)" },
  { tag: t.string, color: "var(--editor-code-string, inherit)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--editor-code-number, inherit)" },
  { tag: [t.function(t.variableName), t.definition(t.variableName), t.typeName], color: "var(--editor-code-title, inherit)" },
  { tag: t.comment, color: "var(--editor-code-muted, inherit)" },
  { tag: t.strong, fontWeight: "600" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, color: "hsl(var(--color-fg-muted))", textDecoration: "line-through" },
  {
    tag: t.link,
    color: "hsl(var(--color-accent))",
    textDecoration: "underline",
    textDecorationColor: "hsl(var(--color-accent) / 0.4)",
    textUnderlineOffset: "2px",
  },
  // URL 在非光标行被隐藏，光标行可见时与链接同色（resourceLink/noteLink 语义色即 accent）
  { tag: t.url, color: "hsl(var(--color-accent))" },
  // 引用块文字次级色（对齐预览 blockquote 观感）
  { tag: t.quote, color: "hsl(var(--color-fg-secondary))" },
  // 分割线
  { tag: t.contentSeparator, color: "hsl(var(--color-fg-muted))" },
  // R8：代码块语言标签着色（CodeInfo → labelName）
  { tag: t.labelName, color: "hsl(var(--color-accent))" },
  // R7：光标行恢复源码时，语法标记以弱化色可见
  { tag: t.processingInstruction, color: "hsl(var(--color-fg-muted) / 0.55)" },
]);

/**
 * 二期装饰类观感（R5–R8）：全部引用 tokens.css 变量，浅/深色自动跟随；
 * 纯视觉，不改变文档与布局结构。
 */
export const cmLivePreviewTheme: Extension = EditorView.theme({
  ".cm-rich-preview--callout, .cm-rich-preview--blockquote, .cm-rich-preview--code, .cm-rich-preview--block-math": { cursor: "text" },
  ".cm-rich-preview--inline-math": { cursor: "text" },
  ".cm-md-table-preview": {
    overflowX: "auto",
    margin: "0",
    cursor: "text",
  },
  // R5 标题分级：字号/字重递减；行高由 CM 按内容自适应，不设外边距（CM 行布局限制）
  ".cm-md-h1": {
    fontSize: "var(--markdown-h1-size)",
    fontWeight: "700",
    lineHeight: "var(--markdown-h1-line-height)",
    letterSpacing: "-0.015em",
  },
  ".cm-md-h2": {
    fontSize: "var(--markdown-h2-size)",
    fontWeight: "650",
    lineHeight: "var(--markdown-h2-line-height)",
    paddingBottom: "0.25rem",
    borderBottom: "1px solid hsl(var(--color-border-subtle))",
  },
  ".cm-md-h3": {
    fontSize: "var(--markdown-h3-size)",
    fontWeight: "600",
    lineHeight: "var(--markdown-h3-line-height)",
  },
  ".cm-md-h4": {
    fontSize: "var(--markdown-h4-size)",
    fontWeight: "600",
    lineHeight: "var(--markdown-line-height)",
  },
  // 与预览一致，代码保留等宽字体。
  ".cm-md-inlinecode": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.86em",
    padding: "0.14em 0.4em",
    color: "hsl(var(--color-fg))",
    backgroundColor: "hsl(var(--color-bg-subtle))",
    borderRadius: "var(--radius-sm)",
  },
  // R8 围栏代码块：整块底色（含围栏行），保持源码形态
  ".cm-md-codeline": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.84rem",
    lineHeight: "1.6",
    backgroundColor: "var(--editor-code-bg, hsl(var(--color-bg-list)))",
    color: "var(--editor-code-fg, inherit)",
  },
  // R8 表头行：加粗着色（表格其余行保持源码形态）
  ".cm-md-tableheader": {
    fontWeight: "600",
    color: "hsl(var(--color-fg))",
  },
  // R13 数学：行内公式 chip（accent 色 + 淡底，mono 字体编辑器全局已是等宽）
  ".cm-md-math-inline": {
    color: "hsl(var(--color-accent))",
    backgroundColor: "hsl(var(--color-accent-soft) / 0.45)",
    borderRadius: "3px",
  },
  // R13 数学：块公式 `$$…$$` 整块底色（与代码块同底色令牌，保持源码形态）
  ".cm-md-mathline": {
    backgroundColor: "hsl(var(--color-bg-list))",
  },
  // R14 列表标记（bullet/序号）着色
  ".cm-md-listmark": {
    color: "inherit",
  },
  // R14 一级列表行悬挂缩进：首行顶格、换行续行对齐到标记后内容起点（2 字符）。
  // 仅应用于标记顶格的列表行（ListMark 在行首，见 cmDecorations.ts）
  ".cm-md-listline": {
    paddingLeft: "1.4rem",
    paddingTop: "calc(var(--markdown-list-item-gap) / 2)",
    paddingBottom: "calc(var(--markdown-list-item-gap) / 2)",
    textIndent: "-2ch",
  },
  // R14 引用块：左侧竖线（box-shadow 内描边不改变行布局）；文字次级色走 highlighter t.quote
  ".cm-md-blockquote": {
    boxShadow: "inset 3px 0 0 0 hsl(var(--color-accent) / 0.6)",
    paddingLeft: "1rem",
    color: "hsl(var(--color-fg-secondary))",
    backgroundColor: "hsl(var(--color-bg-subtle) / 0.55)",
  },
  // R14 stretch `==高亮==` 内容 chip（对齐预览侧 bg-highlight/85 圆角）
  ".cm-md-inlinehighlight": {
    backgroundColor: "hsl(var(--color-highlight) / 0.85)",
    borderRadius: "3px",
  },
  // 行内 HTML 下划线 `<u>`/`<ins>` 内容（与预览侧 <u> 对齐）
  ".cm-md-underline": {
    textDecoration: "underline",
    textUnderlineOffset: "2px",
  },
  // R6 图片 widget：块级容器约束最大宽度
  ".cm-md-image": {
    display: "inline-block",
    maxWidth: "100%",
    verticalAlign: "bottom",
  },
  ".cm-md-image--active": {
    display: "block",
    marginTop: "0.5em",
  },
  ".cm-md-image img": {
    display: "block",
    maxWidth: "100%",
    borderRadius: "6px",
    border: "1px solid hsl(var(--color-border-subtle))",
    backgroundColor: "hsl(var(--color-bg-subtle) / 0.3)",
  },
  // R6 加载中/失败占位框
  ".cm-md-image-placeholder": {
    display: "inline-flex",
    alignItems: "center",
    padding: "6px 12px",
    borderRadius: "6px",
    border: "1px dashed hsl(var(--color-border))",
    backgroundColor: "hsl(var(--color-bg-subtle) / 0.6)",
    fontSize: "12px",
    lineHeight: "1.5",
    color: "hsl(var(--color-fg-secondary))",
  },
  ".cm-md-image-placeholder--failed": {
    borderColor: "hsl(var(--color-danger) / 0.5)",
    color: "hsl(var(--color-danger))",
  },
  // R6 图页占位条（#page=N，纯展示）
  ".cm-md-page": {
    display: "inline-flex",
    alignItems: "center",
    padding: "6px 12px",
    borderRadius: "6px",
    border: "1px solid hsl(var(--color-border-subtle))",
    backgroundColor: "hsl(var(--color-bg-elevated))",
    fontSize: "12px",
    lineHeight: "1.5",
    color: "hsl(var(--color-fg-secondary))",
  },
});
