/** 为新脚注选择未被引用或定义占用的数字标识。 */
export function nextFootnoteId(text: string): string {
  const used = new Set([...text.matchAll(/\[\^([^\]\s]+)\]/g)].map((match) => match[1]));
  let id = 1;
  while (used.has(String(id))) id += 1;
  return String(id);
}

/** 删除末尾脚注之后的多余空行，使新定义紧接现有脚注。 */
export function footnoteInsertionStart(text: string): number {
  const definitions = collectFootnotes(text).definitions;
  const last = definitions[definitions.length - 1];
  return last && text.slice(last.to).trim() === "" ? last.to : text.length;
}

/** 脚注正文的续行使用 Markdown 缩进，放在文末且与正文隔开。 */
export function buildFootnoteDefinition(text: string, id: string, body: string): string {
  const lines = body.trim().replace(/\r\n?/g, "\n").split("\n");
  const definitions = collectFootnotes(text).definitions;
  const lastDefinition = definitions[definitions.length - 1];
  const afterDefinition = lastDefinition?.to === text.length;
  const separated = text === "" ? "" : afterDefinition ? (text.endsWith("\n") ? "" : "\n") : text.endsWith("\n\n") ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return `${separated}[^${id}]: ${lines[0] ?? ""}${lines.slice(1).map((line) => `\n    ${line}`).join("")}\n`;
}
import type { SyntaxNode, Tree } from "@lezer/common";
import { collectFootnotes } from "./footnotes";

/** 仅在正文输入未转义的 `[^` 时触发，不劫持代码、链接及图片。 */
export function canStartFootnote(text: string, from: number, tree: Tree): boolean {
  if (from < 1 || text[from - 1] !== "[" || text[from - 2] === "!") return false;
  let slashes = 0;
  for (let index = from - 2; index >= 0 && text[index] === "\\"; index -= 1) slashes += 1;
  if (slashes % 2) return false;
  for (let node: SyntaxNode | null = tree.resolveInner(from - 1, 1); node; node = node.parent) {
    if (["FencedCode", "CodeBlock", "InlineCode", "HTMLBlock", "Comment", "Image", "Link", "URL"].includes(node.name)) return false;
  }
  return true;
}

