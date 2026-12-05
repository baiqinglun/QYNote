import { EditorState } from "@codemirror/state";
import { GFM, parser } from "@lezer/markdown";
import { blockSpacing } from "./cmBlockSpacing";

const source = "# 标题\n\n正文\n\n```js\nconst x = 1;\n\nnext();\n```\n\n| a | b |\n| --- | --- |\n\n> 引用\n\n结尾";
const state = EditorState.create({ doc: source });
const plan = blockSpacing(state.doc, parser.configure(GFM).parse(source));
const line = (n: number) => state.doc.line(n).from;
if (!plan.emptyLines.get(line(2))?.includes("--markdown-h1-size")) throw new Error("标题与正文的间距应使用标题段后间距");
if (!plan.emptyLines.get(line(4))?.includes("--markdown-block-gap")) throw new Error("正文与代码块的间距应使用块间距");
if (plan.emptyLines.has(line(7))) throw new Error("代码块内部空行不可压缩");
if (!plan.emptyLines.has(line(10)) || !plan.emptyLines.has(line(13)) || !plan.emptyLines.has(line(15))) throw new Error("表格及引用周围应计算块间距");
const adjacent = EditorState.create({ doc: "正文\n## 标题" });
if (!blockSpacing(adjacent.doc, parser.parse(adjacent.doc.toString())).beforeBlocks.has(adjacent.doc.line(2).from)) throw new Error("相邻块没有空行时也应设置段前间距");
const footer = EditorState.create({ doc: "正文[^1][^2]\n\n[^1]: 第一条\n[^2]: 第二条" });
if (blockSpacing(footer.doc, parser.parse(footer.doc.toString())).beforeBlocks.has(footer.doc.line(4).from)) throw new Error("相邻脚注定义之间不应增加段间距");
const edges = EditorState.create({ doc: "\n正文\n\n" });
const edgePlan = blockSpacing(edges.doc, parser.parse(edges.doc.toString()));
for (const number of [1, 3, 4]) {
  if (edgePlan.emptyLines.get(edges.doc.line(number).from) !== "var(--markdown-paragraph-gap)") throw new Error("文首和文末空行应使用正文段间距");
}
const empty = EditorState.create({ doc: "" });
if (blockSpacing(empty.doc, parser.parse("")).emptyLines.get(0) !== "var(--markdown-paragraph-gap)") throw new Error("空文档的空行应使用正文段间距");
console.log("编辑器块间距测试通过");
