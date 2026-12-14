import { parseImageOptions, type ImageAlignment } from "./imageOptions";
// 零依赖轻量 Markdown AST 解析器：输出纯数据结构，交由 React 安全渲染（无 HTML 注入）。

export type InlineNode =
  | { type: "text"; text: string }
  | { type: "footnote"; id: string }
  | { type: "code"; text: string }
  | { type: "bold"; children: InlineNode[] }
  | { type: "italic"; children: InlineNode[] }
  | { type: "strike"; children: InlineNode[] }
  | { type: "highlight"; children: InlineNode[] }
  | { type: "underline"; children: InlineNode[] }
  | { type: "math"; tex: string; display?: boolean }
  | { type: "noteLink"; label: string; noteId: string }
  | { type: "resourceLink"; label: string; resourceId: string }
  | { type: "link"; label: string; href: string }
  | { type: "image"; alt: string; src: string; width?: number; height?: number; widthPercent?: number; align?: ImageAlignment }
  | {
      type: "resourceImage";
      page?: number;
      alt: string;
      resourceId: string;
      width?: number;
      height?: number;
      widthPercent?: number;
      align?: ImageAlignment;
    };

export interface TaskItem {
  checked: boolean;
  children: InlineNode[];
}

export interface OutlineHeading {
  index: number;
  level: 1 | 2 | 3 | 4;
  text: string;
  line: number;
  offset: number;
}

export type TableAlign = "left" | "center" | "right";

export type BlockNode =
  | { type: "heading"; level: 1 | 2 | 3 | 4; children: InlineNode[] }
  | { type: "code"; language: string; code: string }
  | { type: "math"; tex: string }
  | { type: "mermaid"; code: string }
  | { type: "blockquote"; children: InlineNode[][] }
  | {
      type: "callout";
      calloutType: string;
      title: InlineNode[];
      defaultTitle: string;
      fold: "open" | "closed" | null;
      blocks: BlockNode[];
    }
  | {
      type: "table";
      headers: InlineNode[][];
      alignments: TableAlign[];
      rows: InlineNode[][][];
    }
  | { type: "ul"; items: InlineNode[][] }
  | { type: "ol"; items: InlineNode[][] }
  | { type: "task"; items: TaskItem[] }
  | { type: "hr" }
  | { type: "paragraph"; children: InlineNode[] };

const NOTE_LINK_HREF_RE = /^\.\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$/i;
const RESOURCE_LINK_HREF_RE = /^resource:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const BLOCKED_HREF_SCHEMES = new Set(["javascript:", "vbscript:", "data:"]);

const INVISIBLE_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFE0E\uFE0F\uFEFF]/g;

function stripInvisible(text: string): string {
  return text.replace(INVISIBLE_FORMAT_RE, "");
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  let cursor = index - 1;
  while (cursor >= 0 && text[cursor] === "\\") {
    backslashes += 1;
    cursor -= 1;
  }
  return backslashes % 2 === 1;
}

function findUnescapedDoubleDollar(text: string, fromIndex = 0): number {
  let pos = fromIndex;
  while (pos < text.length) {
    const idx = text.indexOf("$$", pos);
    if (idx === -1) {
      return -1;
    }
    if (!isEscapedAt(text, idx)) {
      return idx;
    }
    pos = idx + 2;
  }
  return -1;
}

function countUnescapedDoubleDollars(text: string): number {
  let count = 0;
  let pos = 0;
  while (pos < text.length) {
    const idx = findUnescapedDoubleDollar(text, pos);
    if (idx === -1) {
      break;
    }
    count += 1;
    pos = idx + 2;
  }
  return count;
}

function isSafeExternalHref(href: string): boolean {
  const trimmed = href.trim();
  const schemeMatch = /^([a-z][a-z0-9+.-]*:)/i.exec(trimmed);
  if (!schemeMatch || !schemeMatch[1]) {
    return false;
  }
  const scheme = schemeMatch[1].toLowerCase();
  return !BLOCKED_HREF_SCHEMES.has(scheme);
}

export type InlineLink = Extract<InlineNode, { type: "noteLink" | "resourceLink" | "link" }>;

export function parseInlineLink(label: string, href: string): InlineLink | null {
  const noteId = NOTE_LINK_HREF_RE.exec(href)?.[1];
  if (noteId) return { type: "noteLink", label, noteId: noteId.toLowerCase() };
  const resourceId = RESOURCE_LINK_HREF_RE.exec(href)?.[1];
  if (resourceId) return { type: "resourceLink", label, resourceId: resourceId.toLowerCase() };
  return isSafeExternalHref(href) ? { type: "link", label, href } : null;
}

/** 行内 HTML 锚点（Zotero 复制文献/注释链接常见）：`<a href="...">label</a>`。 */
const INLINE_ANCHOR_RE = /^<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/i;
const HTML_ANCHOR_RE = /<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&#x0*27;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

function stripHtmlTags(text: string): string {
  return text.replace(/<[^>]*>/g, "");
}

/** 把行内 HTML 锚点归一为 Markdown 链接，便于粘贴 Zotero 等应用复制的富文本。 */
export function htmlAnchorsToMarkdown(text: string): string {
  return text.replace(HTML_ANCHOR_RE, (whole, doubleQuoted?: string, singleQuoted?: string, inner?: string) => {
    const href = decodeHtmlEntities((doubleQuoted ?? singleQuoted ?? "").trim());
    const label = decodeHtmlEntities(stripHtmlTags(inner ?? ""))
      .replace(/[[\]]/g, "")
      .trim();
    if (href === "" || !isSafeExternalHref(href)) {
      return whole;
    }
    return `[${label === "" ? href : label}](${href})`;
  });
}

function isSafeImageSrc(src: string): boolean {
  const lower = src.toLowerCase();
  if (lower.startsWith("https://") || lower.startsWith("http://")) {
    return true;
  }
  if (lower.startsWith("data:image/") && !lower.startsWith("data:image/svg+xml")) {
    return true;
  }
  return false;
}

/** 解析行内语法：行内代码、链接（含 `./uuid.md` 笔记内链）、粗体、斜体、删除线。 */
export function parseInline(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let index = 0;
  let plainBuffer = "";

  const flushPlain = () => {
    if (plainBuffer !== "") {
      nodes.push({ type: "text", text: plainBuffer });
      plainBuffer = "";
    }
  };

  while (index < text.length) {
    const rest = text.slice(index);

    // 1. 行内代码 `code`
    if (rest.startsWith("`")) {
      const closeIndex = text.indexOf("`", index + 1);
      if (closeIndex > index + 1) {
        flushPlain();
        nodes.push({ type: "code", text: text.slice(index + 1, closeIndex) });
        index = closeIndex + 1;
        continue;
      }
    }

    // 1.5 转义 \$ 与行内公式 $$...$$ / $...$
    if (rest.startsWith("\\$")) {
      plainBuffer += "$";
      index += 2;
      continue;
    }

    if (rest.startsWith("$$")) {
      const closeIndex = findUnescapedDoubleDollar(text, index + 2);
      if (closeIndex > index + 2) {
        const tex = text.slice(index + 2, closeIndex).trim();
        if (tex !== "") {
          flushPlain();
          nodes.push({ type: "math", tex, display: true });
          index = closeIndex + 2;
          continue;
        }
      }
    }

    if (rest.startsWith("$") && !rest.startsWith("$$")) {
      const nextChar = text[index + 1];
      if (nextChar !== undefined && !/\s/.test(nextChar)) {
        let scan = index + 1;
        let foundClose = -1;
        while (scan < text.length) {
          const chAtScan = text[scan];
          if (chAtScan === "\\" && scan + 1 < text.length) {
            scan += 2;
            continue;
          }
          if (chAtScan === "$" && text[scan + 1] !== "$") {
            const prevChar = text[scan - 1];
            const afterClose = text[scan + 1];
            if (
              prevChar !== undefined &&
              !/\s/.test(prevChar) &&
              (afterClose === undefined || !/\d/.test(afterClose))
            ) {
              foundClose = scan;
            }
            break;
          }
          scan += 1;
        }
        if (foundClose > index + 1) {
          const tex = text.slice(index + 1, foundClose).trim();
          if (tex !== "") {
            flushPlain();
            nodes.push({ type: "math", tex, display: false });
            index = foundClose + 1;
            continue;
          }
        }
      }
    }

    // 2. 图片 ![alt](src) / ![alt|400](src) / ![alt|400x300](src) / ![alt](resource://<uuid>)
    if (rest.startsWith("![")) {
      const imgMatch = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
      if (imgMatch && imgMatch[1] !== undefined && imgMatch[2] !== undefined) {
        const src = imgMatch[2];
        const pageSuffix = /#page=([1-9]\d{0,6})$/.exec(src);
        const resourceMatch = RESOURCE_LINK_HREF_RE.exec(pageSuffix ? src.slice(0, pageSuffix.index) : src);
        if (resourceMatch && resourceMatch[1]) {
          flushPlain();
          const parsed = parseImageOptions(imgMatch[1]);
          nodes.push({
            type: "resourceImage",
            ...(pageSuffix ? { page: Number(pageSuffix[1]) } : {}),
            alt: parsed.alt,
            resourceId: resourceMatch[1].toLowerCase(),
            width: parsed.width,
            height: parsed.height,
            widthPercent: parsed.widthPercent,
            align: parsed.align,
          });
          index += imgMatch[0].length;
          continue;
        }
        if (isSafeImageSrc(src)) {
          flushPlain();
          const parsed = parseImageOptions(imgMatch[1]);
          nodes.push({
            type: "image",
            alt: parsed.alt,
            src,
            width: parsed.width,
            height: parsed.height,
            widthPercent: parsed.widthPercent,
            align: parsed.align,
          });
          index += imgMatch[0].length;
          continue;
        }
      }
    }

    if (rest.startsWith("[^") && !isEscapedAt(text, index)) {
      const match = /^\[\^([^\]\s]+)\]/.exec(rest);
      if (match?.[1] && text[index + match[0].length] !== "(") {
        flushPlain();
        nodes.push({ type: "footnote", id: match[1] });
        index += match[0].length;
        continue;
      }
    }

    // 2.4 行内下划线 <u>text</u> / <ins>text</ins>（Markdown 无原生下划线语法）
    if (rest.startsWith("<") && !isEscapedAt(text, index)) {
      const underline = /^<(u|ins)>([\s\S]*?)<\/\1\s*>/i.exec(rest);
      if (underline?.[2]) {
        flushPlain();
        nodes.push({ type: "underline", children: parseInline(underline[2]) });
        index += underline[0].length;
        continue;
      }
    }

    // 2.5 行内 HTML 锚点 <a href="...">label</a>（Zotero 复制链接的富文本形态）
    if (rest.startsWith("<") && !isEscapedAt(text, index)) {
      const anchor = INLINE_ANCHOR_RE.exec(rest);
      if (anchor) {
        const href = decodeHtmlEntities((anchor[1] ?? anchor[2] ?? "").trim());
        const label = decodeHtmlEntities(stripHtmlTags(anchor[3] ?? "")).trim();
        if (href !== "" && label !== "") {
          const link = parseInlineLink(label, href);
          if (link) {
            flushPlain();
            nodes.push(link);
            index += anchor[0].length;
            continue;
          }
        }
      }
    }

    // 3. 链接 [label](href)（兼容可选 "title"、resource://<uuid> 与自定义协议如 zotero://）
    if (rest.startsWith("[")) {
      const match = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
      if (match && match[1] !== undefined && match[2] !== undefined) {
        const link = parseInlineLink(match[1], match[2]);
        if (link) {
          flushPlain();
          nodes.push(link);
          index += match[0].length;
          continue;
        }
      }
    }

    // 3. 粗体 **text** 或 __text__
    if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const closeIndex = text.indexOf(marker, index + 2);
      if (closeIndex > index + 2) {
        flushPlain();
        nodes.push({
          type: "bold",
          children: parseInline(text.slice(index + 2, closeIndex)),
        });
        index = closeIndex + 2;
        continue;
      }
    }

    // 4. 删除线 ~~text~~
    if (rest.startsWith("~~")) {
      const closeIndex = text.indexOf("~~", index + 2);
      if (closeIndex > index + 2) {
        flushPlain();
        nodes.push({
          type: "strike",
          children: parseInline(text.slice(index + 2, closeIndex)),
        });
        index = closeIndex + 2;
        continue;
      }
    }

    // 5. 高亮 ==text==
    if (rest.startsWith("==")) {
      const closeIndex = text.indexOf("==", index + 2);
      if (closeIndex > index + 2) {
        flushPlain();
        nodes.push({
          type: "highlight",
          children: parseInline(text.slice(index + 2, closeIndex)),
        });
        index = closeIndex + 2;
        continue;
      }
    }

    // 5. 斜体 *text*
    if (rest.startsWith("*") && !rest.startsWith("**")) {
      const closeIndex = text.indexOf("*", index + 1);
      if (closeIndex > index + 1) {
        flushPlain();
        nodes.push({
          type: "italic",
          children: parseInline(text.slice(index + 1, closeIndex)),
        });
        index = closeIndex + 1;
        continue;
      }
    }

    const ch = text[index];
    if (ch !== undefined) {
      plainBuffer += ch;
    }
    index += 1;
  }

  flushPlain();
  return nodes;
}

const FLOWCHART_HEADER_RE = /^(graph|flowchart)\s+(TD|TB|LR|RL|BT)\b/i;

function isFlowchartHeader(line: string): boolean {
  return FLOWCHART_HEADER_RE.test(line.trim());
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const cells: string[] = [];
  let current = "";
  let inCode = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    if (ch !== undefined) {
      current += ch;
    }
  }
  cells.push(current.trim());

  if (trimmed.startsWith("|") && cells.length > 0 && cells[0] === "") {
    cells.shift();
  }
  if (
    trimmed.endsWith("|") &&
    !trimmed.endsWith("\\|") &&
    cells.length > 0 &&
    cells[cells.length - 1] === ""
  ) {
    cells.pop();
  }
  return cells;
}

function parseTableAlignments(line: string): TableAlign[] | null {
  if (!line.includes("|")) {
    return null;
  }
  const cells = splitTableRow(line);
  if (cells.length === 0) {
    return null;
  }
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) {
      return null;
    }
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (right) {
      alignments.push("right");
    } else {
      alignments.push("left");
    }
  }
  return alignments;
}

function isTableStart(lines: string[], index: number): boolean {
  const headerLine = lines[index];
  const sepLine = lines[index + 1];
  if (headerLine === undefined || sepLine === undefined) {
    return false;
  }
  if (!headerLine.includes("|")) {
    return false;
  }
  const alignments = parseTableAlignments(sepLine);
  if (!alignments || alignments.length === 0) {
    return false;
  }
  const headerCells = splitTableRow(headerLine);
  return headerCells.length > 0;
}

function isBlockStarter(line: string): boolean {
  const trimmed = stripInvisible(line).trim();
  if (trimmed === "") {
    return true;
  }
  return (
    /^#{1,4}\s+/.test(trimmed) ||
    trimmed.startsWith("```") ||
    trimmed.startsWith("$$") ||
    /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed) ||
    trimmed.startsWith(">") ||
    /^[-*+]\s+/.test(trimmed) ||
    /^\d+\.\s+/.test(trimmed) ||
    isFlowchartHeader(trimmed)
  );
}

/** 将 Markdown 正文解析为块级节点列表。 */
export function parseMarkdownBlocks(markdown: string): BlockNode[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const cleanLine = stripInvisible(rawLine);
    const trimmed = cleanLine.trim();

    if (trimmed === "") {
      i += 1;
      continue;
    }

    // 块级公式 $$...$$（兼容前导不可见格式符、单行、多行及闭合符后同行文本）
    if (trimmed.startsWith("$$")) {
      const sameLineClose = findUnescapedDoubleDollar(trimmed, 2);
      if (sameLineClose !== -1) {
        const tex = trimmed.slice(2, sameLineClose).trim();
        const afterClose = trimmed.slice(sameLineClose + 2).trim();
        if (tex !== "") {
          blocks.push({ type: "math", tex });
          if (afterClose !== "") {
            blocks.push({ type: "paragraph", children: parseInline(afterClose) });
          }
          i += 1;
          continue;
        }
      }

      const firstAfter = trimmed.slice(2).trim();
      const mathLines: string[] = firstAfter !== "" ? [firstAfter] : [];
      i += 1;
      let closed = false;
      let trailingAfterClose = "";
      while (i < lines.length) {
        const current = lines[i] ?? "";
        const cleanCurrent = stripInvisible(current);
        const closeIdx = findUnescapedDoubleDollar(cleanCurrent);
        if (closeIdx !== -1) {
          const beforeClose = cleanCurrent.slice(0, closeIdx).trim();
          if (beforeClose !== "") {
            mathLines.push(beforeClose);
          }
          trailingAfterClose = cleanCurrent.slice(closeIdx + 2).trim();
          i += 1;
          closed = true;
          break;
        }
        mathLines.push(current);
        i += 1;
      }
      const tex = mathLines.join("\n").trim();
      if (closed && tex !== "") {
        blocks.push({ type: "math", tex });
        if (trailingAfterClose !== "") {
          blocks.push({
            type: "paragraph",
            children: parseInline(trailingAfterClose),
          });
        }
      } else {
        blocks.push({
          type: "paragraph",
          children: parseInline([cleanLine, ...mathLines].join("\n")),
        });
      }
      continue;
    }

    // 围栏代码块（含 ```mermaid 与无语言标注的流程图块）
    if (trimmed.startsWith("```")) {
      const language = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const current = lines[i] ?? "";
        if (current.trim().startsWith("```")) {
          i += 1;
          break;
        }
        codeLines.push(current);
        i += 1;
      }
      const code = codeLines.join("\n");
      const firstNonEmpty = codeLines.find((line) => line.trim() !== "") ?? "";
      if (
        language.toLowerCase() === "mermaid" ||
        (language === "" && isFlowchartHeader(firstNonEmpty))
      ) {
        blocks.push({ type: "mermaid", code });
      } else {
        blocks.push({ type: "code", language, code });
      }
      continue;
    }

    // 裸写 graph TD / flowchart 块
    if (isFlowchartHeader(trimmed)) {
      const diagramLines: string[] = [rawLine];
      i += 1;
      while (i < lines.length) {
        const current = lines[i] ?? "";
        const currentTrimmed = current.trim();
        if (
          currentTrimmed === "" ||
          currentTrimmed.startsWith("```") ||
          /^#{1,4}\s+/.test(currentTrimmed)
        ) {
          break;
        }
        diagramLines.push(current);
        i += 1;
      }
      blocks.push({ type: "mermaid", code: diagramLines.join("\n") });
      continue;
    }

    // 分割线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // 标题 H1-H4
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch && headingMatch[1] && headingMatch[2] !== undefined) {
      const hashes = headingMatch[1].length;
      const level: 1 | 2 | 3 | 4 =
        hashes === 1 ? 1 : hashes === 2 ? 2 : hashes === 3 ? 3 : 4;
      blocks.push({ type: "heading", level, children: parseInline(headingMatch[2]) });
      i += 1;
      continue;
    }

    // 引用块 / Callout（`> [!type]+/- 标题`）
    if (trimmed.startsWith(">")) {
      const strippedLines: string[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? "";
        if (!current.trim().startsWith(">")) {
          break;
        }
        strippedLines.push(current.replace(/^\s*>\s?/, ""));
        i += 1;
      }

      const firstLine = (strippedLines[0] ?? "").trim();
      const calloutMatch = /^\[!([a-zA-Z0-9_-]+)\]([+-])?(?:\s+(.*))?$/.exec(firstLine);
      if (calloutMatch && calloutMatch[1]) {
        const calloutType = calloutMatch[1].toLowerCase();
        const foldMarker = calloutMatch[2];
        const fold: "open" | "closed" | null =
          foldMarker === "+" ? "open" : foldMarker === "-" ? "closed" : null;
        const rawTitle = (calloutMatch[3] ?? "").trim();
        const defaultTitle =
          calloutType.charAt(0).toUpperCase() + calloutType.slice(1);
        const title = rawTitle !== "" ? parseInline(rawTitle) : [];
        const bodyMarkdown = strippedLines.slice(1).join("\n");
        const innerBlocks =
          bodyMarkdown.trim() === "" ? [] : parseMarkdownBlocks(bodyMarkdown);

        blocks.push({
          type: "callout",
          calloutType,
          title,
          defaultTitle,
          fold,
          blocks: innerBlocks,
        });
        continue;
      }

      blocks.push({
        type: "blockquote",
        children: strippedLines.map((line) => parseInline(line)),
      });
      continue;
    }

    // 任务列表 `- [ ]` / `- [x]`
    if (/^[-*+]\s+\[( |x|X)\]\s+/.test(trimmed)) {
      const items: TaskItem[] = [];
      while (i < lines.length) {
        const current = (lines[i] ?? "").trim();
        const taskMatch = /^[-*+]\s+\[( |x|X)\]\s+(.*)$/.exec(current);
        if (!taskMatch) {
          break;
        }
        items.push({
          checked: (taskMatch[1] ?? " ").toLowerCase() === "x",
          children: parseInline(taskMatch[2] ?? ""),
        });
        i += 1;
      }
      blocks.push({ type: "task", items });
      continue;
    }

    // 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: InlineNode[][] = [];
      while (i < lines.length) {
        const current = (lines[i] ?? "").trim();
        const itemMatch = /^[-*+]\s+(.+)$/.exec(current);
        if (!itemMatch || /^[-*+]\s+\[( |x|X)\]\s+/.test(current)) {
          break;
        }
        items.push(parseInline(itemMatch[1] ?? ""));
        i += 1;
      }
      blocks.push({ type: "ul", items });
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: InlineNode[][] = [];
      while (i < lines.length) {
        const current = (lines[i] ?? "").trim();
        const itemMatch = /^\d+\.\s+(.+)$/.exec(current);
        if (!itemMatch) {
          break;
        }
        items.push(parseInline(itemMatch[1] ?? ""));
        i += 1;
      }
      blocks.push({ type: "ol", items });
      continue;
    }

    // GFM 表格（表头行 + 分隔行 + 数据行）
    if (isTableStart(lines, i)) {
      const alignments = parseTableAlignments(lines[i + 1] ?? "") ?? [];
      const colCount = alignments.length;
      const rawHeaders = splitTableRow(lines[i] ?? "");
      const headers: InlineNode[][] = Array.from({ length: colCount }, (_, colIdx) =>
        parseInline(rawHeaders[colIdx] ?? ""),
      );
      i += 2;

      const rows: InlineNode[][][] = [];
      while (i < lines.length) {
        const rowLine = lines[i] ?? "";
        const rowTrimmed = rowLine.trim();
        if (
          rowTrimmed === "" ||
          !rowLine.includes("|") ||
          isBlockStarter(rowLine)
        ) {
          break;
        }
        const rawCells = splitTableRow(rowLine);
        const rowNodes: InlineNode[][] = Array.from({ length: colCount }, (_, colIdx) =>
          parseInline(rawCells[colIdx] ?? ""),
        );
        rows.push(rowNodes);
        i += 1;
      }

      blocks.push({ type: "table", headers, alignments, rows });
      continue;
    }

    // 普通段落（合并连续非块起始行；若段内存在未闭合的 $$ 块则持续合并直到闭合）
    const paraLines: string[] = [cleanLine];
    let inDisplayMath = countUnescapedDoubleDollars(cleanLine) % 2 === 1;
    i += 1;
    while (i < lines.length) {
      const next = lines[i] ?? "";
      const cleanNext = stripInvisible(next);
      if (!inDisplayMath && (isBlockStarter(cleanNext) || isTableStart(lines, i))) {
        break;
      }
      paraLines.push(cleanNext);
      if (countUnescapedDoubleDollars(cleanNext) % 2 === 1) {
        inDisplayMath = !inDisplayMath;
      }
      i += 1;
    }
    blocks.push({ type: "paragraph", children: parseInline(paraLines.join("\n")) });
  }

  return blocks;
}

function inlinePlainText(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "code": {
          return node.text;
        }
        case "math": {
          return node.tex;
        }
        case "footnote": return `[^${node.id}]`;
        case "bold":
        case "italic":
        case "strike":
        case "highlight":
        case "underline": {
          return inlinePlainText(node.children);
        }
        case "noteLink":
        case "resourceLink":
        case "link": {
          return node.label;
        }
        case "image":
        case "resourceImage": {
          return node.alt;
        }
      }
    })
    .join("");
}

/** 提取正文中的顶层 H1–H4 标题（跳过围栏代码块），供大纲导航与定位跳转。 */
export function extractHeadings(markdown: string): OutlineHeading[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const headings: OutlineHeading[] = [];
  let inCodeFence = false;
  let offset = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = lines[lineIdx] ?? "";
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      offset += rawLine.length + 1;
      continue;
    }

    if (!inCodeFence) {
      const match = /^(#{1,4})\s+(.+)$/.exec(trimmed);
      if (match && match[1] && match[2] !== undefined) {
        const hashes = match[1].length;
        const level: 1 | 2 | 3 | 4 =
          hashes === 1 ? 1 : hashes === 2 ? 2 : hashes === 3 ? 3 : 4;
        const text = inlinePlainText(parseInline(match[2].trim())).trim() || match[2].trim();
        headings.push({
          index: headings.length,
          level,
          text,
          line: lineIdx,
          offset,
        });
      }
    }

    offset += rawLine.length + 1;
  }

  return headings;
}
