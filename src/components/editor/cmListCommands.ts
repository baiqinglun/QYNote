/**
 * 列表/表格编辑的 CM6 命令层：把 lib/listEdit.ts、lib/tableEdit.ts 纯函数接到
 * EditorView 上（取 doc 全文 + 主选区 → 纯函数 → 结果与新选区单 dispatch 回写）。
 * 全部回写为单事务（changes + selection），CM6 原生 history 每步可撤销（design D3）。
 * v1 只处理主选区，与 textarea 版行为一致。
 */
import type { Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { keymap } from "@codemirror/view";
import {
  indentListLines,
  listContinuation,
  outdentListLines,
  toggleList,
  type ListKind,
} from "../../lib/listEdit";
import { tableRowContinuation } from "../../lib/tableEdit";

/**
 * 选中行（无选中则光标所在行）↔ 列表标识切换。
 * 返回 true 表示已处理（本次变更入原生撤销栈）；
 * 全空行等无需变更的场景返回 false。
 */
export function toggleListCommand(
  kind: ListKind,
): (view: EditorView) => boolean {
  return (view) => {
    if (view.composing) {
      return false; // IME 组合中不做程序化替换
    }
    const text = view.state.doc.toString();
    const main = view.state.selection.main;
    const result = toggleList(text, main.from, main.to, kind);
    if (result.text === text) {
      return false; // 与 textarea 版一致：无变更不派发事务
    }
    view.dispatch({
      changes: { from: 0, to: text.length, insert: result.text },
      selection: { anchor: result.selStart, head: result.selEnd },
      scrollIntoView: true,
    });
    return true;
  };
}

/**
 * 列表行回车续写。命中（列表行且光标不在缩进/标识主体内）→ 单事务回写并返回
 * true（吞掉默认换行）；非列表行 / IME 组合中 → 返回 false 放行默认 Enter。
 * 修饰键检查由调用方 keymap 负责（CM6 键名 "Enter" 天然不匹配 Mod-Enter、
 * Shift-Enter 等组合键）；这里做 composing 双保险。
 * 与 textarea 版一致：以主选区起点为 caret（有选区时选中内容由续写语法带走）。
 */
export function enterContinuation(view: EditorView): boolean {
  if (view.composing) {
    return false;
  }
  const text = view.state.doc.toString();
  const caret = view.state.selection.main.from;
  const result = listContinuation(text, caret);
  if (result === null) {
    return false; // 放行默认 Enter
  }
  view.dispatch({
    changes: { from: 0, to: text.length, insert: result.text },
    selection: { anchor: result.caret },
    scrollIntoView: true,
  });
  return true;
}

/**
 * 表格行回车续写骨架 / 空行退出（三期 R11）。列表行不会是表格行（列表标识
 * 在前、`|` 行在后互斥），因此与列表续写同键无冲突，先列表后表格依次尝试。
 */
export function tableEnterContinuation(view: EditorView): boolean {
  if (view.composing) {
    return false;
  }
  const text = view.state.doc.toString();
  const caret = view.state.selection.main.from;
  const result = tableRowContinuation(text, caret);
  if (result === null) {
    return false; // 放行默认 Enter
  }
  view.dispatch({
    changes: { from: 0, to: text.length, insert: result.text },
    selection: { anchor: result.caret },
    scrollIntoView: true,
  });
  return true;
}

/** Tab 缩进单位：2 空格（列表缩进与非列表行兜底一致） */
const INDENT_UNIT = "  ";

/** 纯函数结果单事务回写（全量替换 + 新选区，入原生撤销栈） */
function dispatchListEdit(
  view: EditorView,
  text: string,
  result: { text: string; selStart: number; selEnd: number },
): boolean {
  view.dispatch({
    changes: { from: 0, to: text.length, insert: result.text },
    selection: { anchor: result.selStart, head: result.selEnd },
    scrollIntoView: true,
  });
  return true;
}

/**
 * Tab 命令（三期 R10）：
 * - 列表行（含多行选区）→ 缩进 2 空格；
 * - 非列表行 + 纯光标 → 直接插入 2 空格（不移动焦点，单事务入撤销栈）；
 * - 非列表行 + 有选区 → 放行 defaultKeymap 的 indentMore（标准整段缩进）。
 * 列表续写不会误吞 latex 补全的 Tab：补全 keymap 以 Prec.high 排在前（见 NoteEditor）。
 */
export function tabIndentCommand(view: EditorView): boolean {
  if (view.composing) {
    return false;
  }
  const text = view.state.doc.toString();
  const main = view.state.selection.main;
  const result = indentListLines(text, main.from, main.to);
  if (result !== null) {
    return dispatchListEdit(view, text, result);
  }
  if (main.from === main.to) {
    view.dispatch({
      changes: { from: main.from, to: main.to, insert: INDENT_UNIT },
      selection: { anchor: main.from + INDENT_UNIT.length },
      scrollIntoView: true,
    });
    return true;
  }
  return false;
}

/**
 * Shift-Tab 命令（三期 R10）：列表行（含多行选区）→ 反缩进至多 2 空格；
 * 其余场景放行 defaultKeymap 的 indentLess。
 */
export function shiftTabOutdentCommand(view: EditorView): boolean {
  if (view.composing) {
    return false;
  }
  const text = view.state.doc.toString();
  const main = view.state.selection.main;
  const result = outdentListLines(text, main.from, main.to);
  if (result === null) {
    return false;
  }
  return dispatchListEdit(view, text, result);
}

/**
 * 列表/表格 keymap：仅裸 Enter/Tab/Shift-Tab 触发。组装顺序：在 CmEditor 中排在
 * defaultKeymap 之前（先于默认换行与 indentMore）；Enter 先列表续写后表格续写
 * （列表行不会是表格行，无冲突），最后默认换行兜底。1b 集成时 latex 补全等
 * 需要更高优先级可用 Prec.high 包裹自己的 keymap 调整顺序。
 */
export const cmListKeymap: Extension = keymap.of([
  { key: "Enter", run: enterContinuation },
  { key: "Enter", run: tableEnterContinuation },
  { key: "Tab", run: tabIndentCommand },
  { key: "Shift-Tab", run: shiftTabOutdentCommand },
]);
