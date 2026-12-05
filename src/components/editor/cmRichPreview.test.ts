import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { cmRichPreview, richPreviewDecorations } from "./cmRichPreview";

const doc = "开头\n\n> [!note] 提示\n> 内容 $x$\n\n行内 $x^2$ 公式\n\n$$\n\\frac{1}{2}\n$$\n\n```\n$code$\n```\n\n末尾";
const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), cmRichPreview] });
function rangesAt(pos: number): Array<[number, number]> {
  const next = state.update({ selection: { anchor: pos } }).state;
  const result: Array<[number, number]> = [];
  richPreviewDecorations(next).between(0, doc.length, (from, to) => { result.push([from, to]); });
  return result;
}
const visible = rangesAt(0);
if (visible.length !== 4) throw new Error(`应渲染 Callout、行内公式、块公式和代码块，实际 ${visible.length}`);
if (rangesAt(doc.indexOf("内容")).length !== 3) throw new Error("编辑 Callout 时应显示其源码");
if (rangesAt(doc.indexOf("x^2")).length !== 3) throw new Error("编辑行内公式时应显示源码");
if (rangesAt(doc.indexOf("frac")).length !== 3) throw new Error("编辑块公式时应显示源码");
if (rangesAt(doc.indexOf("$code$")).length !== 3) throw new Error("编辑代码块时应显示源码，代码内公式不应被渲染");
console.log("Callout 与公式实时预览测试通过");
