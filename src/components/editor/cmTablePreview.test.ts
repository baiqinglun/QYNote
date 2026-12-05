import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import { cmTablePreview, tablePreviewDecorations } from "./cmTablePreview";

const doc = "前文\n\n| 名称 | 数值 |\n| --- | ---: |\n| 示例 | 12 |\n\n后文\n\n```\n| x | y |\n| --- | --- |\n```";
const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), cmTablePreview] });
const count = (selection: number) => {
  const selected = state.update({ selection: { anchor: selection } }).state;
  let result = 0;
  tablePreviewDecorations(selected).between(0, doc.length, () => { result += 1; });
  return result;
};
if (count(0) !== 1) throw new Error("表格应渲染一次，代码块中的表格语法不应渲染");
if (count(doc.indexOf("示例")) !== 1) throw new Error("光标位于表格内时仍应显示可编辑表格");
if (count(doc.indexOf("后文")) !== 1) throw new Error("光标离开表格后应恢复预览");
console.log("表格实时预览测试通过");
