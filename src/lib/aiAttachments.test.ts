import { buildChatTurn } from "./aiAttachments";
const turn = buildChatTurn("user", "请总结", [
  { id: "note:1", name: "笔记", kind: "text", content: "笔记正文" },
  { id: "image:1", name: "图.png", kind: "image", content: "data:image/png;base64,YQ==" },
]);
if (!turn.content.includes("请总结") || !turn.content.includes("笔记正文") || !turn.content.includes("图.png") || turn.images?.[0] !== "data:image/png;base64,YQ==") throw new Error("AI 消息应包含问题、附件文字及图片");
const plain = buildChatTurn("assistant", "回答", []);
if (plain.content !== "回答" || plain.images !== undefined) throw new Error("无附件消息应保持普通文本格式");
console.log("AI 附件消息测试通过");
