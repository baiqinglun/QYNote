import { GFM, parser } from "@lezer/markdown";

export interface FootnoteReference { id: string; number: number; from: number; to: number }
export interface FootnoteDefinition { id: string; text: string; from: number; to: number; markerFrom: number; markerTo: number }
export interface Footnotes { content: string; references: FootnoteReference[]; definitions: FootnoteDefinition[]; numbers: Map<string, number> }
let cachedSource: string | undefined;
let cachedResult: Footnotes | undefined;

/** 收集脚注，保留原文偏移，编号仅取首次出现且存在定义的引用。 */
export function collectFootnotes(markdown: string): Footnotes {
  if (!markdown.includes("[^")) return { content: markdown, references: [], definitions: [], numbers: new Map() };
  if (markdown === cachedSource && cachedResult) return cachedResult;
  const tree = parser.configure(GFM).parse(markdown);
  const excluded: Array<{ from: number; to: number }> = [];
  tree.iterate({ enter(node) {
    if (["FencedCode", "CodeBlock", "InlineCode", "HTMLBlock", "Comment", "Image"].includes(node.name) || (node.name === "Link" && !/^\[\^[^\]\s]+\]$/.test(markdown.slice(node.from, node.to)))) {
      excluded.push({ from: node.from, to: node.to });
      return false;
    }
  } });
  const overlaps = (from: number, to: number) => excluded.some((range) => from < range.to && to > range.from);
  for (const match of markdown.matchAll(/\$\$[\s\S]*?\$\$|\$[^\s$\n][^$\n]*?\$(?!\d)/g)) {
    if (match.index === undefined || overlaps(match.index, match.index + match[0].length)) continue;
    let slashes = 0;
    for (let p = match.index - 1; p >= 0 && markdown[p] === "\\"; p -= 1) slashes += 1;
    if (slashes % 2 === 0) excluded.push({ from: match.index, to: match.index + match[0].length });
  }
  const definitions: FootnoteDefinition[] = [];
  const lines = [...markdown.matchAll(/[^\n]*(?:\n|$)/g)].filter((match) => match[0] !== "");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.index === undefined) continue;
    const match = /^( {0,3})\[\^([^\]\s]+)\]:[ \t]*(.*?)(?:\r?\n)?$/.exec(line[0]);
    if (!match || !match[2] || overlaps(line.index, line.index + line[0].length)) continue;
    let end = line.index + line[0].length;
    const parts = [match[3] ?? ""];
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (!next || !/^(?: {4}|\t)/.test(next[0])) break;
      parts.push(next[0].replace(/^(?: {4}|\t)/, "").replace(/\r?\n$/, ""));
      end = (next.index ?? end) + next[0].length;
      i += 1;
    }
    definitions.push({ id: match[2], text: parts.join("\n"), from: line.index, to: end, markerFrom: line.index + (match[1]?.length ?? 0), markerTo: line.index + (match[1]?.length ?? 0) + match[2].length + 4 });
  }
  const firstDefinitions = new Set(definitions.map((definition) => definition.id));
  const numbers = new Map<string, number>();
  const references: FootnoteReference[] = [];
  const refPattern = /\[\^([^\]\s]+)\]/g;
  for (const match of markdown.matchAll(refPattern)) {
    const from = match.index;
    const id = match[1];
    if (from === undefined || !id || !firstDefinitions.has(id) || overlaps(from, from + match[0].length) || definitions.some((definition) => from >= definition.from && from < definition.to)) continue;
    let slashes = 0;
    for (let p = from - 1; p >= 0 && markdown[p] === "\\"; p -= 1) slashes += 1;
    if (slashes % 2 || markdown[from - 1] === "!") continue;
    if (!numbers.has(id)) numbers.set(id, numbers.size + 1);
    references.push({ id, number: numbers.get(id) ?? 0, from, to: from + match[0].length });
  }
  let content = markdown;
  for (const definition of [...definitions].reverse()) {
    content = content.slice(0, definition.from) + content.slice(definition.from, definition.to).replace(/[^\r\n]/g, "") + content.slice(definition.to);
  }
  cachedSource = markdown;
  cachedResult = { content, references, definitions, numbers };
  return cachedResult;
}
