import { parser } from "@lezer/markdown";
import { EditorState } from "@codemirror/state";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { collectMarkdownDecorations } from "./cmDecorations";

const doc = "- 一\n* 二\n+ 三\n  - 嵌套\n1. 有序\n\n```\n- 代码\n```";
const collect = (activeLineRanges: { from: number; to: number }[]) =>
  collectMarkdownDecorations({ tree: parser.parse(doc), doc, from: 0, to: doc.length, activeLineRanges });

const inactive = collect([]);
const bullets = inactive.filter((spec) => spec.kind === "bullet");
if (bullets.length !== 4 || bullets.map((spec) => doc.slice(spec.from, spec.to)).join("") !== "-*+-") {
  throw new Error("无序列表标记应渲染为项目符号，代码块和有序列表不得替换");
}

const active = collect([{ from: 0, to: 3 }]);
if (active.some((spec) => spec.kind === "bullet" && spec.from === 0)) {
  throw new Error("光标所在列表行应保留 Markdown 源码");
}
if (!active.some((spec) => spec.kind === "style" && spec.from === 0)) {
  throw new Error("光标所在列表行的标记应保持可见");
}

const code = "```python\nfirst\n\nthird\n```";
const codeSpecs = collectMarkdownDecorations({ tree: parser.parse(code), doc: code, from: 0, to: code.length, activeLineRanges: [] });
const codeLines = codeSpecs.filter((spec) => spec.kind === "code-line");
if (codeLines.map((line) => line.lineNumber ?? "-").join(",") !== "-,1,2,3,-") {
  throw new Error("代码行号应从代码首行开始，包含空行且不包含围栏标记");
}

for (const [source, expected] of [
  ["1. 甲\n3. 丙\n4. 丁", "1,2,3"],
  ["1. 甲\n2. 新\n2. 乙\n3. 丙", "1,2,3,4"],
  ["1. 甲\n\n2. 乙\n3. 丙", "1,1,2"],
] as const) {
  const specs = collectMarkdownDecorations({ tree: parser.parse(source), doc: source, from: 0, to: source.length, activeLineRanges: [], selectionRanges: [] });
  const numbers = specs.filter((spec) => spec.kind === "ordered-marker").map((spec) => spec.number).join(",");
  if (numbers !== expected) throw new Error(`有序列表编号错误：${numbers}，预期 ${expected}`);
}

{
  const text = "[甲](https://a.test) 和 [乙](https://b.test)";
  const second = text.indexOf("[乙]");
  const firstEnd = text.indexOf(")") + 1;
  const collectLinks = (from: number, to = from) => collectMarkdownDecorations({ tree: parser.parse(text), doc: text, from: 0, to: text.length, activeLineRanges: [{ from: 0, to: text.length }], selectionRanges: [{ from, to }] }).filter((spec) => spec.kind === "replace");
  const onFirst = collectLinks(2);
  if (onFirst.some((spec) => spec.from < firstEnd) || !onFirst.some((spec) => spec.from >= second)) throw new Error("光标在首个链接时，其他链接仍应保持渲染");
  const onSecond = collectLinks(second + 2);
  if (!onSecond.some((spec) => spec.from < firstEnd) || onSecond.some((spec) => spec.from >= second)) throw new Error("光标在第二个链接时，仅展开该链接");
  if (collectLinks(firstEnd + 1).length === 0 || !collectLinks(firstEnd + 1).some((spec) => spec.from >= second)) throw new Error("光标在链接之间时两者都应保持渲染");
  if (collectLinks(1, second + 2).length !== 0) throw new Error("选区跨越的链接应展开");
}

console.log("无序列表实时渲染测试通过");

{
  const text = "正文甲[^12]，正文乙[^3]。\n\n[^12]: 第一条\n[^3]: 第二条\n";
  const state = EditorState.create({ doc: text, extensions: [markdown({ base: markdownLanguage })] });
  const specs = collectMarkdownDecorations({ tree: syntaxTree(state), doc: text, from: 0, to: text.length, activeLineRanges: [], selectionRanges: [{ from: 0, to: 0 }] });
  const first = text.indexOf("[^12]");
  const second = text.indexOf("[^3]");
  if (specs.some((spec) => spec.kind === "replace" && ((spec.from < first + 5 && spec.to > first) || (spec.from < second + 4 && spec.to > second)))) throw new Error("链接装饰不应覆盖脚注引用");
}

{
  const text = "![图片](https://example.com/image.png) 后文";
  const imageEnd = text.indexOf(")") + 1;
  const specsAt = (pos: number) => collectMarkdownDecorations({ tree: parser.parse(text), doc: text, from: 0, to: text.length, activeLineRanges: [{ from: 0, to: text.length }], selectionRanges: [{ from: pos, to: pos }] }).filter((spec) => spec.kind === "image");
  const activeImage = specsAt(3)[0];
  if (!activeImage || !activeImage.active || activeImage.to !== imageEnd) throw new Error("编辑图片链接时应同时显示源码和图片");
  const inactiveImage = specsAt(text.length)[0];
  if (!inactiveImage || inactiveImage.active) throw new Error("光标离开图片链接后应恢复图片替换渲染");
}

{
  // 行内 HTML 下划线：隐藏 <u>/<ins> 标签，内容加 cm-md-underline 样式；代码内不处理
  const text = "前文 <u>下划线</u> 与 <ins>插入</ins>，`<u>代码</u>` 结尾";
  const specs = collectMarkdownDecorations({ tree: parser.parse(text), doc: text, from: 0, to: text.length, activeLineRanges: [] });
  const underlineStyles = specs.filter((spec) => spec.kind === "style" && spec.cls === "cm-md-underline");
  const expectedInner = ["下划线", "插入"];
  if (underlineStyles.length !== 2 || underlineStyles.some((spec) => !expectedInner.includes(text.slice(spec.from, spec.to)))) {
    throw new Error("下划线内容应应用 cm-md-underline 样式");
  }
  const tagReplaces = specs.filter((spec) => spec.kind === "replace" && /^<\/?(?:u|ins)>$/.test(text.slice(spec.from, spec.to)));
  if (tagReplaces.length !== 4) {
    throw new Error("下划线标签应在非光标行隐藏");
  }
  const codeStart = text.indexOf("`");
  if (tagReplaces.some((spec) => spec.from >= codeStart)) {
    throw new Error("行内代码中的下划线标签不应处理");
  }
  const activeSpecs = collectMarkdownDecorations({ tree: parser.parse(text), doc: text, from: 0, to: text.length, activeLineRanges: [{ from: 0, to: text.length }] });
  if (activeSpecs.some((spec) => spec.kind === "replace" && /^<\/?(?:u|ins)>$/.test(text.slice(spec.from, spec.to)))) {
    throw new Error("光标所在行应保留下划线标签源码");
  }
  if (!activeSpecs.some((spec) => spec.kind === "style" && spec.cls === "cm-md-underline")) {
    throw new Error("光标所在行仍应保留下划线样式");
  }
}
