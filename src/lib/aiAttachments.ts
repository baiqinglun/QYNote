import type { AiAttachment, AiChatTurn } from "./types";

export function buildChatTurn(role: "user" | "assistant", content: string, attachments: AiAttachment[]): AiChatTurn {
  const texts = attachments.filter((item) => item.kind === "text").map((item) => `\n\n附件《${item.name}》内容：\n${item.content}`);
  const images = attachments.filter((item) => item.kind === "image").map((item) => item.content);
  const imageNames = attachments.filter((item) => item.kind === "image").map((item) => item.name);
  return { role, content: content + texts.join("") + (imageNames.length ? `\n\n图片附件：${imageNames.join("、")}` : ""), ...(images.length ? { images } : {}) };
}
