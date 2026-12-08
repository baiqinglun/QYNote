import { EditorState } from "@codemirror/state";
import { linkWrapTransactionSpec } from "./cmLinkKeymap";

const doc = "在笔记里选中这段文字";
const from = 4; // 「选中这段文字」共 6 字 → [4, 10)
const to = 10;
const state = EditorState.create({ doc });

// 有链接：整段替换为 [文字](url)，光标落在 ) 之后
{
  const insert = "[选中这段文字](https://example.com/a)";
  const spec = linkWrapTransactionSpec(state.sliceDoc(from, to), from, to, "https://example.com/a");
  const changed = state.update({ changes: spec.changes, selection: spec.selection }).state;
  if (changed.doc.toString() !== `在笔记里${insert}`) {
    throw new Error("应替换为 [文字](链接) 形态");
  }
  const anchor = changed.selection?.main.anchor;
  if (anchor !== from + insert.length) throw new Error("光标应落在 ) 之后");
}

// 剪贴板为空 / 读取失败退化：插入 [文字]() 且光标落在括号内
{
  const st = EditorState.create({ doc: "在笔" });
  const spec = linkWrapTransactionSpec("在笔", 0, 2, "");
  const changed = st.update({ changes: spec.changes, selection: spec.selection }).state;
  if (changed.doc.toString() !== "[在笔]()") throw new Error("空链接应落 [文字]()");
  if (changed.selection?.main.anchor !== "[在笔](".length) throw new Error("光标应落在括号内");
}

// 多行选中整段包裹
{
  const multi = EditorState.create({ doc: "甲\n乙" });
  const spec = linkWrapTransactionSpec("甲\n乙", 0, 3, "https://x.y");
  const changed = multi.update({ changes: spec.changes, selection: spec.selection }).state;
  if (changed.doc.toString() !== "[甲\n乙](https://x.y)") throw new Error("多行选区应整段包裹");
}

console.log("Ctrl+K 链接快捷键测试通过");
