import type { Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";

interface BlockMargins { top: string; bottom: string }
interface SpacingPlan { emptyLines: Map<number, string>; beforeBlocks: Map<number, string> }
const paragraph: BlockMargins = { top: "var(--markdown-paragraph-gap)", bottom: "var(--markdown-paragraph-gap)" };
const block: BlockMargins = { top: "var(--markdown-block-gap)", bottom: "var(--markdown-block-gap)" };
const headingMargins: Record<string, BlockMargins> = {
  ATXHeading1: { top: "calc(var(--markdown-h1-size) * 1.6)", bottom: "calc(var(--markdown-h1-size) * 0.6)" },
  ATXHeading2: { top: "calc(var(--markdown-h2-size) * 1.4)", bottom: "calc(var(--markdown-h2-size) * 0.55)" },
  ATXHeading3: { top: "calc(var(--markdown-h3-size) * 1.2)", bottom: "calc(var(--markdown-h3-size) * 0.45)" },
  ATXHeading4: { top: "var(--markdown-h4-size)", bottom: "calc(var(--markdown-h4-size) * 0.4)" },
};

function blockMargins(node: SyntaxNode): BlockMargins {
  const heading = headingMargins[node.name];
  if (heading) return heading;
  if (node.name === "FencedCode" || node.name === "Blockquote" || node.name === "Table" || node.name === "CodeBlock") return block;
  return paragraph;
}

let lastDoc: Text | undefined;
let lastTree: Tree | undefined;
let lastPlan: SpacingPlan = { emptyLines: new Map(), beforeBlocks: new Map() };

/** 根据顶层 Markdown 块的折叠外边距，给空行或相邻块分配间距。 */
export function blockSpacing(doc: Text, tree: Tree): SpacingPlan {
  if (lastDoc === doc && lastTree === tree) return lastPlan;
  const emptyLines = new Map<number, string>();
  const beforeBlocks = new Map<number, string>();
  let previous: { endLine: number; margins: BlockMargins; footnote: boolean } | undefined;
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    const start = doc.lineAt(node.from);
    const end = doc.lineAt(Math.max(node.from, node.to - 1));
    const margins = blockMargins(node);
    const footnote = node.name === "LinkReference" && /^ {0,3}\[\^[^\]\s]+\]:/.test(start.text);
    if (!previous) {
      for (let line = 1; line < start.number; line += 1) {
        const item = doc.line(line);
        if (item.text.trim() === "") emptyLines.set(item.from, "var(--markdown-paragraph-gap)");
      }
    }
    if (previous && start.number > previous.endLine) {
      const gap = `max(${previous.margins.bottom}, ${margins.top})`;
      const firstEmpty = previous.endLine + 1;
      if (firstEmpty < start.number) {
        for (let line = firstEmpty; line < start.number; line += 1) {
          const item = doc.line(line);
          if (item.text.trim() === "") emptyLines.set(item.from, line === firstEmpty ? gap : "var(--markdown-paragraph-gap)");
        }
      } else {
        if (!(previous.footnote && footnote)) beforeBlocks.set(start.from, gap);
      }
    }
    previous = { endLine: end.number, margins, footnote };
  }
  for (let line = previous ? previous.endLine + 1 : 1; line <= doc.lines; line += 1) {
    const item = doc.line(line);
    if (item.text.trim() === "") emptyLines.set(item.from, "var(--markdown-paragraph-gap)");
  }
  lastDoc = doc;
  lastTree = tree;
  lastPlan = { emptyLines, beforeBlocks };
  return lastPlan;
}
