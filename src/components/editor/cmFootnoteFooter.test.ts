import { EditorState } from "@codemirror/state";
import { history, undo } from "@codemirror/commands";
import { cmFootnoteFooter } from "./cmFootnoteFooter";
import { collectFootnotes } from "../../lib/footnotes";

const source = "正文[^1]\n\n[^1]: 内容\n\n";
const state = EditorState.create({ doc: source, extensions: [cmFootnoteFooter] });
const next = state.update({ changes: { from: source.length, insert: "新正文" }, selection: { anchor: source.length + 3 }, userEvent: "input.type" }).state;
if (next.doc.toString().indexOf("新正文") > next.doc.toString().indexOf("[^1]:")) throw new Error("新增正文应位于脚注之前");
if (next.doc.sliceString(next.selection.main.head - 3, next.selection.main.head) !== "新正文") throw new Error("移动脚注后光标应保留在新正文处");
const editAt = source.indexOf("内容") + 2;
const editing = state.update({ changes: { from: editAt, insert: "扩展" }, selection: { anchor: editAt + 2 }, userEvent: "input.type" }).state;
if (!editing.doc.toString().includes("[^1]: 内容扩展")) throw new Error("编辑脚注正文时应保留当前位置");
const split = "正文[^1][^2]\n\n[^1]: 第一条\n\n中间正文\n\n[^2]: 第二条\n";
const splitState = EditorState.create({ doc: split, extensions: [cmFootnoteFooter] });
const splitNext = splitState.update({ changes: { from: 0, insert: "新" }, selection: { anchor: 1 }, userEvent: "input.type" }).state.doc.toString();
if (splitNext.indexOf("中间正文") > splitNext.indexOf("[^1]:") || !splitNext.includes("[^1]: 第一条\n[^2]: 第二条")) throw new Error("分散脚注应合并到文末且不插入空行");
let withHistory = EditorState.create({ doc: source, extensions: [history(), cmFootnoteFooter] });
withHistory = withHistory.update({ changes: { from: source.length, insert: "新增" }, selection: { anchor: source.length + 2 }, userEvent: "input.type" }).state;
if (!undo({ get state() { return withHistory; }, dispatch(transaction) { withHistory = transaction.state; } }) || withHistory.doc.toString() !== source) throw new Error("撤销应同时还原输入与脚注移动");

const refs = "甲[^a] 乙[^b] 丙[^c]\n\n[^a]: 第一\n[^b]: 第二\n[^c]: 第三\n";
let deleting = EditorState.create({ doc: refs, extensions: [history(), cmFootnoteFooter] });
const removedAt = refs.indexOf("[^b]");
deleting = deleting.update({ changes: { from: removedAt, to: removedAt + 4 }, selection: { anchor: removedAt }, userEvent: "delete.selection" }).state;
const afterDelete = deleting.doc.toString();
if (afterDelete.includes("[^b]:") || !afterDelete.includes("[^a]: 第一\n[^c]: 第三")) throw new Error("删除引用后应删除对应脚注并使后续脚注上移");
if (collectFootnotes(afterDelete).references.map((ref) => ref.number).join(",") !== "1,2") throw new Error("删除后剩余脚注应重新编号");
if (!undo({ get state() { return deleting; }, dispatch(transaction) { deleting = transaction.state; } }) || deleting.doc.toString() !== refs) throw new Error("撤销应同时恢复引用及脚注说明");

const repeated = "首处[^a] 再次[^a]\n\n[^a]: 共用说明\n[^unused]: 原本未引用\n";
const repeatedState = EditorState.create({ doc: repeated, extensions: [cmFootnoteFooter] });
const first = repeated.indexOf("[^a]");
const oneLeft = repeatedState.update({ changes: { from: first, to: first + 4 }, selection: { anchor: first }, userEvent: "delete.selection" }).state;
if (!oneLeft.doc.toString().includes("[^a]: 共用说明")) throw new Error("仍有引用时不得删除说明");
const finalRef = oneLeft.doc.toString().indexOf("[^a]");
const noneLeft = oneLeft.update({ changes: { from: finalRef, to: finalRef + 4 }, selection: { anchor: finalRef }, userEvent: "delete.selection" }).state.doc.toString();
if (noneLeft.includes("[^a]:") || !noneLeft.includes("[^unused]: 原本未引用")) throw new Error("仅删除最后一个引用对应的说明，保留原有未引用脚注");

const partial = EditorState.create({ doc: refs, extensions: [cmFootnoteFooter] });
const closing = refs.indexOf("[^b]") + 3;
const afterBackspace = partial.update({ changes: { from: closing, to: closing + 1 }, selection: { anchor: closing }, userEvent: "delete.backward" }).state.doc.toString();
if (afterBackspace.includes("[^b]:")) throw new Error("逐字删除导致引用消失时也应清理说明");
console.log("脚注文末定位测试通过");
