import { Text } from "@codemirror/state";
import { adjacentLineAfterJump } from "./cmCursorNavigation";

const doc = Text.of(["引用", "", "代码块", "公式", "", "> [!note] 导入说明", "> 内容", "", "加粗文本"]);
const beforeCallout = doc.line(5);
const quote = doc.line(1);
const afterCallout = doc.line(8);
if (adjacentLineAfterJump(doc, beforeCallout.from, quote.from, false) !== doc.line(4).from) throw new Error("向上跨预览块应回到相邻行");
if (adjacentLineAfterJump(doc, afterCallout.from, doc.line(2).from, false) !== doc.line(7).from) throw new Error("向上跨 Callout 应进入相邻源码行");
if (adjacentLineAfterJump(doc, doc.line(4).from, doc.line(8).from, true) !== doc.line(5).from) throw new Error("向下跨预览块应回到相邻行");
if (adjacentLineAfterJump(doc, doc.line(5).from, doc.line(4).from, false) !== null) throw new Error("正常单行移动应交给编辑器");
console.log("跨预览块光标导航测试通过");
