import { EditorState } from "@codemirror/state";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import type { EditorView } from "@codemirror/view";
import { mdHighlightExtension } from "./cmDecorations";
import { toggleInlineFormat, toggleLineFormat } from "./cmFormatToggle";

function editor(text: string, from: number, to: number): EditorView {
  let state = EditorState.create({ doc: text, selection: { anchor: from, head: to }, extensions: [markdown({ base: markdownLanguage, extensions: [mdHighlightExtension] })] });
  return {
    get state() { return state; },
    composing: false,
    dispatch: (transaction: Parameters<EditorState["update"]>[0]) => { state = state.update(transaction).state; },
    focus: () => {},
  } as unknown as EditorView;
}
function expectDoc(view: EditorView, expected: string): void {
  const actual = view.state.doc.toString();
  if (actual !== expected) throw new Error(`预期 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

for (const [format, marker] of [["bold", "**"], ["italic", "*"], ["highlight", "=="], ["code", "`"], ["math", "$"]] as const) {
  const view = editor("文字", 0, 2);
  toggleInlineFormat(view, format);
  expectDoc(view, `${marker}文字${marker}`);
  toggleInlineFormat(view, format);
  expectDoc(view, "文字");
  if (view.state.selection.main.from !== 0 || view.state.selection.main.to !== 2) throw new Error(`${format} 切换后应保持选区`);
}
{
  // 下划线使用成对 HTML 标签，创建与取消都应往返干净
  const view = editor("文字", 0, 2);
  toggleInlineFormat(view, "underline");
  expectDoc(view, "<u>文字</u>");
  toggleInlineFormat(view, "underline");
  expectDoc(view, "文字");
  if (view.state.selection.main.from !== 0 || view.state.selection.main.to !== 2) throw new Error("underline 切换后应保持选区");
}
{
  const view = editor("**hello world**", 8, 13);
  toggleInlineFormat(view, "bold");
  expectDoc(view, "**hello** world");
}
{
  const view = editor("__文字__", 0, 6);
  toggleInlineFormat(view, "bold");
  expectDoc(view, "文字");
}
{
  const view = editor("**文字**", 2, 4);
  toggleInlineFormat(view, "italic");
  expectDoc(view, "***文字***");
  toggleInlineFormat(view, "italic");
  expectDoc(view, "**文字**");
}
{
  const view = editor("**甲 *乙丙* 丁**", 5, 6);
  toggleInlineFormat(view, "bold");
  expectDoc(view, "**甲 *乙丙* 丁**");
}
for (const [format, marker] of [["heading", "## "], ["quote", "> "]] as const) {
  const view = editor("第一行\n第二行", 0, 7);
  toggleLineFormat(view, format);
  expectDoc(view, `${marker}第一行\n${marker}第二行`);
  toggleLineFormat(view, format);
  expectDoc(view, "第一行\n第二行");
}
console.log("编辑器格式切换测试通过");
