import { readOutlineMetadata, stripOutlineMetadata, writeOutlineMetadata } from "./outlineMetadata";
// 大纲树 ↔ markdown 互转与 mermaid 代码生成纯函数（任务 design.md §1 / §3.2）。
// 无副作用（节点 id 由模块级单调计数器分配，属唯一例外，保证同会话内不碰撞）：
// - id 为前端态（编辑定位 / mermaid 节点映射），序列化不落盘；
// - collapsed 为会话内 UI 态，同样不落盘；
// - 序列化统一 2 空格缩进规范输出；解析容错 2/4 空格与 Tab 混用缩进。

import type { NoteStatus, OutlineNode } from "./types";

/** mermaid 渲染节点上限保护（design.md §3.2：超过时返回 null，调用方提示折叠） */
export const OUTLINE_MERMAID_MAX_NODES = 200;

/** 流程图节点标签最大显示长度（超过截断加省略号） */
const MERMAID_LABEL_MAX_CHARS = 40;

// ---------------------------------------------------------------------------
// 节点 id 与树工具
// ---------------------------------------------------------------------------

let nodeIdSeq = 0;

function nextNodeId(): string {
  nodeIdSeq += 1;
  return `n${nodeIdSeq}`;
}

/** 新建空节点（id 与 parseOutline 共享同一计数器，同会话内唯一） */
export function createOutlineNode(text = ""): OutlineNode {
  return { id: nextNodeId(), text, children: [] };
}

/** 深克隆树（id / collapsed 一并保留），供不可变更新使用 */
export function cloneOutlineTree(list: OutlineNode[]): OutlineNode[] {
  return list.map((node) => ({ ...node, children: cloneOutlineTree(node.children) }));
}

export interface OutlineNodeRef {
  node: OutlineNode;
  /** 持有该节点的数组（调用方先克隆树，再在此数组上做增删） */
  siblings: OutlineNode[];
  index: number;
  parentId: string | null;
}

/** 按 id 深度优先查找节点及所在兄弟数组（找不到返回 null） */
export function findOutlineNode(
  list: OutlineNode[],
  id: string,
  parentId: string | null = null,
): OutlineNodeRef | null {
  for (let i = 0; i < list.length; i += 1) {
    const node = list[i];
    if (!node) {
      continue;
    }
    if (node.id === id) {
      return { node, siblings: list, index: i, parentId };
    }
    const found = findOutlineNode(node.children, id, node.id);
    if (found) {
      return found;
    }
  }
  return null;
}

/** 折叠子树不计入的可见节点数 */
export function countVisibleNodes(nodes: OutlineNode[]): number {
  let count = 0;
  const walk = (list: OutlineNode[]) => {
    for (const node of list) {
      count += 1;
      if (!node.collapsed) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return count;
}

/**
 * 树内容指纹（djb2 over 结构+文本，不含 id / collapsed）。
 * 用于流程图 MermaidDiagram 的 key：文本结构变化才重挂载，折叠切换仅平滑重布局。
 */
export function outlineFingerprint(nodes: OutlineNode[]): string {
  let hash = 5381;
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      hash = ((hash << 5) + hash + s.charCodeAt(i)) | 0;
    }
  };
  const walk = (list: OutlineNode[]) => {
    for (const node of list) {
      feed(`${Array.from(node.text).length}:${node.text}`);
      walk(node.children);
      feed("|");
    }
  };
  walk(nodes);
  return `fp${(hash >>> 0).toString(36)}`;
}

// ---------------------------------------------------------------------------
// markdown → 树
// ---------------------------------------------------------------------------

export interface ParsedOutline {
  title: string;
  tags: string[];
  status: NoteStatus;
  body: string;
  nodes: OutlineNode[];
}

/** 拆出行首缩进列数与余下内容（Tab 按 4 列制表位展开） */
function splitIndent(raw: string): { indent: number; rest: string } {
  let col = 0;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === " ") {
      col += 1;
    } else if (ch === "\t") {
      col += 4 - (col % 4);
    } else {
      break;
    }
    i += 1;
  }
  return { indent: col, rest: raw.slice(i) };
}

const UNORDERED_RE = /^[-*+](?:\s+(.*))?$/;
const ORDERED_RE = /^\d+[.)]\s+(.*)$/;
const TASK_PREFIX_RE = /^\[(?: |x|X)\]\s+(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/;
const FENCE_RE = /^(`{3,}|~{3,})/;

function stripTaskPrefix(raw: string): string {
  const match = TASK_PREFIX_RE.exec(raw);
  return match?.[1] !== undefined ? match[1] : raw;
}

type BodyLineToken =
  | { kind: "heading"; level: number; text: string; lineIndex: number }
  | { kind: "list"; indent: number; text: string; lineIndex: number };

/**
 * 解析 Markdown 大纲正文为树：
 * - 忽略围栏代码块（``` / ~~~）；
 * - `#` ~ `######` 标题按级数建立父子层级；
 * - `- / * / +` 与 `1.` 缩进列表（含 `[ ]`/`[x]`）按相对缩进挂载；若位于标题下，则自然成为该标题的子节点；
 * - 普通段落行与空行忽略。
 */
export function parseOutlineBody(body: string): OutlineNode[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const tokens: BodyLineToken[] = [];
  let inFence = false;
  let fenceChar = "";

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = stripOutlineMetadata(lines[i] ?? "");
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      continue;
    }
    const fenceMatch = FENCE_RE.exec(trimmed);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1][0] ?? "";
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) {
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch?.[1] && headingMatch[2] !== undefined) {
      tokens.push({
        kind: "heading",
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
        lineIndex: i,
      });
      continue;
    }

    const { indent, rest } = splitIndent(rawLine);
    const unorderedMatch = UNORDERED_RE.exec(rest);
    if (unorderedMatch) {
      const rawText = unorderedMatch[1] ?? "";
      tokens.push({
        kind: "list",
        indent,
        text: stripTaskPrefix(rawText.trim()).trim(),
        lineIndex: i,
      });
      continue;
    }

    const orderedMatch = ORDERED_RE.exec(rest);
    if (orderedMatch?.[1] !== undefined) {
      tokens.push({
        kind: "list",
        indent,
        text: stripTaskPrefix(orderedMatch[1].trim()).trim(),
        lineIndex: i,
      });
    }
  }

  // 为每个连续列表段按局部缩进名次映射层级（兼容 2/4 空格、Tab 混用与标题分隔）
  const roots: OutlineNode[] = [];
  const headingStack: { level: number; node: OutlineNode }[] = [];
  let listStack: { rank: number; node: OutlineNode }[] = [];

  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (token.kind === "heading") {
      while (
        headingStack.length > 0 &&
        (headingStack[headingStack.length - 1]?.level ?? 0) >= token.level
      ) {
        headingStack.pop();
      }
      listStack = [];
      const node: OutlineNode = {
        ...createOutlineNode(token.text),
        lineIndex: token.lineIndex,
      };
      const parentHeading = headingStack[headingStack.length - 1];
      if (parentHeading) {
        parentHeading.node.children.push(node);
      } else {
        roots.push(node);
      }
      headingStack.push({ level: token.level, node });
      idx += 1;
      continue;
    }

    // 收集同一标题作用域内的连续列表项以计算局部缩进名次
    let endIdx = idx;
    const indentSet = new Set<number>();
    while (endIdx < tokens.length && tokens[endIdx]!.kind === "list") {
      indentSet.add((tokens[endIdx] as Extract<BodyLineToken, { kind: "list" }>).indent);
      endIdx += 1;
    }
    const sortedIndents = [...indentSet].sort((a, b) => a - b);
    const rankOf = new Map<number, number>();
    sortedIndents.forEach((indentVal, rank) => {
      rankOf.set(indentVal, rank);
    });

    const activeHeading = headingStack[headingStack.length - 1];
    for (let j = idx; j < endIdx; j += 1) {
      const listToken = tokens[j] as Extract<BodyLineToken, { kind: "list" }>;
      const rank = rankOf.get(listToken.indent) ?? 0;
      const node: OutlineNode = {
        ...createOutlineNode(listToken.text),
        lineIndex: listToken.lineIndex,
      };
      while (
        listStack.length > 0 &&
        (listStack[listStack.length - 1]?.rank ?? -1) >= rank
      ) {
        listStack.pop();
      }
      const parentList = listStack[listStack.length - 1];
      if (parentList) {
        parentList.node.children.push(node);
      } else if (activeHeading) {
        activeHeading.node.children.push(node);
      } else {
        roots.push(node);
      }
      listStack.push({ rank, node });
    }
    idx = endIdx;
  }

  return roots;
}

/**
 * 解析带可选 frontmatter 的流程图 Markdown 文档为大纲树。
 */
export function parseOutline(markdown: string): ParsedOutline {
  const { title, tags, status, body } = splitFrontmatter(markdown);
  const cleanBody = body.replace(/^\n+|\n+$/g, "");
  return {
    title,
    tags,
    status,
    body: cleanBody,
    nodes: parseOutlineBody(cleanBody),
  };
}

/**
 * 组装完整流程图文档：frontmatter（title + tags + status）+ 用户原始 Markdown 正文。
 * 与后端 `flowcharts::outline::compose_markdown_with_meta` 格式严格对齐。
 */
export function composeFlowchartMarkdown(
  title: string,
  body: string,
  meta?: { tags?: string[]; status?: NoteStatus },
): string {
  const lines: string[] = ["---", `title: ${formatYamlScalar(title)}`];
  const cleanTags = meta?.tags ? normalizeOutlineTags(meta.tags) : [];
  if (cleanTags.length > 0) {
    lines.push(`tags: [${cleanTags.map(formatFlowTag).join(", ")}]`);
  }
  if (meta?.status === "archived") {
    lines.push("status: archived");
  }
  lines.push("---", "");
  const trimmedBody = body.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
  if (trimmedBody === "") {
    return `${lines.join("\n")}\n`;
  }
  return `${lines.join("\n")}\n${trimmedBody}\n`;
}

/**
 * 精准替换 Markdown 大纲正文中指定行号（0-based）的节点文本，保留原有缩进、`#` 与列表前缀。
 */
export function replaceOutlineLineText(
  body: string,
  lineIndex: number,
  nextText: string,
): string {
  const trimmed = nextText.replace(/\r\n?|\n/g, " ").trim();
  if (trimmed === "" || lineIndex < 0) {
    return body;
  }
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const line = lines[lineIndex];
  if (line === undefined) {
    return body;
  }

  const metadata = readOutlineMetadata(line);
  const cleanLine = stripOutlineMetadata(line);
  const headingMatch = /^(\s*#{1,6}\s+)(.+?)(\s*#*)$/.exec(cleanLine);
  if (headingMatch?.[1] !== undefined) {
    const suffix = headingMatch[3] ?? "";
    lines[lineIndex] = writeOutlineMetadata(`${headingMatch[1]}${trimmed}${suffix}`, metadata);
    return lines.join("\n");
  }

  const listMatch = /^(\s*(?:[-*+]|\d+[.)])\s+(?:\[(?: |x|X)\]\s+)?)(.*)$/.exec(cleanLine);
  if (listMatch?.[1] !== undefined) {
    lines[lineIndex] = writeOutlineMetadata(`${listMatch[1]}${trimmed}`, metadata);
    return lines.join("\n");
  }

  const bareBulletMatch = /^(\s*[-*+])$/.exec(cleanLine);
  if (bareBulletMatch?.[1] !== undefined) {
    lines[lineIndex] = writeOutlineMetadata(`${bareBulletMatch[1]} ${trimmed}`, metadata);
    return lines.join("\n");
  }

  return body;
}

// ---------------------------------------------------------------------------
// 视图模式结构编辑（XMind 方块图快捷键 / 拖拽）：
// 与 replaceOutlineLineText 同一「带行号精准回写」模式——全部实现为 markdown
// 行级变换（行插入 / 删除 / 缩进调整），保留用户原有缩进与列表标记风格，
// 变换结果可被 parseOutlineBody 稳定重解析。
// ---------------------------------------------------------------------------

export interface OutlineTreeOpResult {
  /** 变换后的正文（无法执行时与入参相同） */
  body: string;
  /** 操作后目标节点（新节点 / 被移动节点）的 0-based 行号；不可定位为 null */
  lineIndex: number | null;
}

interface OutlineLineInfo {
  kind: "heading" | "list";
  /** 缩进列数（Tab 按 4 列制表位展开，与 splitIndent 一致） */
  indent: number;
  /** 标题级别（1-6），列表节点为 0 */
  level: number;
  /** 可复制的行前缀，如 `- ` / `* ` / `1. ` / `## ` */
  marker: string;
}

interface OutlineLineRecord {
  id: string;
  parentId: string | null;
  /** 节点自身行（0-based） */
  lineIndex: number;
  /** 节点子树最后一行（含后代，0-based） */
  endLine: number;
  info: OutlineLineInfo;
  childIds: string[];
}

function cleanNodeText(text: string): string {
  return text.replace(/\r\n?|\n/g, " ").trim();
}

/** 识别大纲节点行（标题 / 列表），返回缩进列数、层级与可复制的行前缀 */
function outlineLineInfo(line: string): OutlineLineInfo | null {
  const heading = /^([ \t]*)(#{1,6})[ \t]+(.*)$/.exec(line);
  if (heading) {
    const hashes = heading[2] ?? "";
    return {
      kind: "heading",
      indent: splitIndent(heading[1] ?? "").indent,
      level: hashes.length,
      marker: `${hashes} `,
    };
  }
  const unordered = /^([ \t]*)([-*+])(?:[ \t]+(.*))?$/.exec(line);
  if (unordered) {
    return {
      kind: "list",
      indent: splitIndent(unordered[1] ?? "").indent,
      level: 0,
      marker: `${unordered[2] ?? "-"} `,
    };
  }
  const ordered = /^([ \t]*)(\d+[.)])[ \t]+(.*)$/.exec(line);
  if (ordered) {
    return {
      kind: "list",
      indent: splitIndent(ordered[1] ?? "").indent,
      level: 0,
      marker: `${ordered[2] ?? "1."} `,
    };
  }
  return null;
}

/**
 * 解析正文并记录每个节点的父子关系与子树行区间。
 * 复用 parseOutlineBody（缩进 / 标题挂载规则单一来源），仅补充行区间信息。
 */
function buildOutlineLineRecords(body: string): {
  byLine: Map<number, OutlineLineRecord>;
  byId: Map<string, OutlineLineRecord>;
  rootIds: string[];
} {
  const tree = parseOutlineBody(body);
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const byId = new Map<string, OutlineLineRecord>();
  const byLine = new Map<number, OutlineLineRecord>();

  const build = (
    list: OutlineNode[],
    parentId: string | null,
  ): OutlineLineRecord[] => {
    const records: OutlineLineRecord[] = [];
    for (const node of list) {
      if (node.lineIndex === undefined) {
        continue;
      }
      const info = outlineLineInfo(lines[node.lineIndex] ?? "");
      if (info === null) {
        continue;
      }
      const children = build(node.children, node.id);
      const endLine = children.reduce(
        (max, child) => Math.max(max, child.endLine),
        node.lineIndex,
      );
      const record: OutlineLineRecord = {
        id: node.id,
        parentId,
        lineIndex: node.lineIndex,
        endLine,
        info,
        childIds: children.map((child) => child.id),
      };
      byId.set(node.id, record);
      byLine.set(node.lineIndex, record);
      records.push(record);
    }
    return records;
  };
  const roots = build(tree, null);

  return {
    byLine,
    byId,
    rootIds: roots.map((root) => root.id),
  };
}

function childRecordsOf(
  record: OutlineLineRecord,
  byId: Map<string, OutlineLineRecord>,
): OutlineLineRecord[] {
  const out: OutlineLineRecord[] = [];
  for (const id of record.childIds) {
    const child = byId.get(id);
    if (child) {
      out.push(child);
    }
  }
  return out;
}

/** `rootId` 子树内是否包含 `maybeChildId`（含自身返回 false，只查后代） */
function recordSubtreeContains(
  byId: Map<string, OutlineLineRecord>,
  rootId: string,
  maybeChildId: string,
): boolean {
  const stack: string[] = [...(byId.get(rootId)?.childIds ?? [])];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined) {
      break;
    }
    if (id === maybeChildId) {
      return true;
    }
    stack.push(...(byId.get(id)?.childIds ?? []));
  }
  return false;
}

/** 整行缩进平移 deltaColumns 列（负值删除行首空白，不足则截断到行首） */
function shiftLineIndent(line: string, deltaColumns: number): string {
  if (deltaColumns === 0 || line === "") {
    return line;
  }
  if (deltaColumns > 0) {
    return `${" ".repeat(deltaColumns)}${line}`;
  }
  let removed = 0;
  let i = 0;
  while (i < line.length && removed < -deltaColumns) {
    const ch = line[i];
    if (ch !== " " && ch !== "\t") {
      break;
    }
    removed += ch === "\t" ? 4 : 1;
    i += 1;
  }
  return line.slice(i);
}

function buildNodeLine(info: OutlineLineInfo, text: string): string {
  return `${" ".repeat(info.indent)}${info.marker}${cleanNodeText(text)}`;
}

/**
 * 计算在 `record` 下插入新子级行的锚点、缩进与行前缀：
 * - 列表节点：有子级 → 追加在最后一个子级子树之后（沿用其缩进与标记，保持兄弟关系）；
 *   无子级 → 紧跟自身行之后，缩进 +2（规范 2 空格缩进单位）；
 * - 标题节点：新子级为标题 → 与现有标题子级同层级（即为本节点的子级），
 *   无标题子级时降一级；新子级为列表 → 有列表子级沿用其缩进与标记，
 *   否则紧贴标题行之后插入（列表行挂为标题直接子级）。
 */
function childInsertPlan(
  record: OutlineLineRecord,
  byId: Map<string, OutlineLineRecord>,
  newKind: "heading" | "list",
): { insertAt: number; indent: number; marker: string } {
  const children = childRecordsOf(record, byId);
  if (record.info.kind === "list") {
    const last = children[children.length - 1];
    if (last) {
      return {
        insertAt: last.endLine + 1,
        indent: last.info.indent,
        marker: last.info.marker,
      };
    }
    return {
      insertAt: record.endLine + 1,
      indent: record.info.indent + 2,
      marker: record.info.marker,
    };
  }

  const headingChildren = children.filter(
    (child) => child.info.kind === "heading",
  );
  const listChildren = children.filter((child) => child.info.kind === "list");
  if (newKind === "heading") {
    const lastHeading = headingChildren[headingChildren.length - 1];
    const level = lastHeading
      ? lastHeading.info.level
      : Math.min(6, record.info.level + 1);
    return {
      insertAt: record.endLine + 1,
      indent: record.info.indent,
      marker: `${"#".repeat(Math.min(6, Math.max(1, level)))} `,
    };
  }
  const lastList = listChildren[listChildren.length - 1];
  if (lastList) {
    return {
      insertAt: lastList.endLine + 1,
      indent: lastList.info.indent,
      marker: lastList.info.marker,
    };
  }
  return {
    insertAt: record.lineIndex + 1,
    indent: record.info.indent,
    marker: "- ",
  };
}

/** 在 `lineIndex` 节点之后插入同级节点（插在其整个子树之后，缩进与标记一致） */
export function insertOutlineSibling(
  body: string,
  lineIndex: number,
  text: string,
): OutlineTreeOpResult {
  const { byLine } = buildOutlineLineRecords(body);
  const record = byLine.get(lineIndex);
  const clean = cleanNodeText(text);
  if (!record || clean === "") {
    return { body, lineIndex: null };
  }
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const insertAt = record.endLine + 1;
  lines.splice(insertAt, 0, buildNodeLine(record.info, clean));
  return { body: lines.join("\n"), lineIndex: insertAt };
}

/** 在 `lineIndex` 节点下插入子级节点（自动匹配子级缩进与标题 / 列表风格） */
export function insertOutlineChild(
  body: string,
  lineIndex: number,
  text: string,
): OutlineTreeOpResult {
  const { byLine, byId } = buildOutlineLineRecords(body);
  const record = byLine.get(lineIndex);
  const clean = cleanNodeText(text);
  if (!record || clean === "") {
    return { body, lineIndex: null };
  }
  const children = childRecordsOf(record, byId);
  const allHeadingChildren =
    children.length > 0 &&
    children.every((child) => child.info.kind === "heading");
  const newKind: "heading" | "list" =
    record.info.kind === "heading" && allHeadingChildren ? "heading" : "list";
  const plan = childInsertPlan(record, byId, newKind);
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  lines.splice(
    plan.insertAt,
    0,
    `${" ".repeat(plan.indent)}${plan.marker}${clean}`,
  );
  return { body: lines.join("\n"), lineIndex: plan.insertAt };
}

/**
 * 删除 `lineIndex` 节点，其子节点上提一级（与大纲删一行 markdown 语义一致）：
 * - 列表节点：直接子级整棵子树反缩进到节点自身缩进列；
 * - 标题节点：直接标题子级的 `#` 层级减一（列表子级行保持，重新挂到上级结构）。
 */
export function deleteOutlineNode(
  body: string,
  lineIndex: number,
): OutlineTreeOpResult {
  const { byLine, byId } = buildOutlineLineRecords(body);
  const record = byLine.get(lineIndex);
  if (!record) {
    return { body, lineIndex: null };
  }
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const children = childRecordsOf(record, byId);

  const output: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i === record.lineIndex) {
      continue;
    }
    const line = lines[i] ?? "";
    if (record.info.kind === "list") {
      const child = children.find(
        (item) => i >= item.lineIndex && i <= item.endLine,
      );
      if (child) {
        output.push(
          shiftLineIndent(line, -(child.info.indent - record.info.indent)),
        );
        continue;
      }
      output.push(line);
    } else {
      const ownHeadingChild = children.find(
        (item) => item.lineIndex === i && item.info.kind === "heading",
      );
      if (ownHeadingChild) {
        const nextLevel = Math.max(1, ownHeadingChild.info.level - 1);
        output.push(
          line.replace(/^([ \t]*)#{1,6}/, `$1${"#".repeat(nextLevel)}`),
        );
        continue;
      }
      output.push(line);
    }
  }
  return { body: output.join("\n"), lineIndex: null };
}

/** 在同级兄弟间移动节点：offset -1 与前一个兄弟子树换位，+1 与后一个换位 */
export function moveOutlineNode(
  body: string,
  lineIndex: number,
  offset: -1 | 1,
): OutlineTreeOpResult {
  const { byLine, byId, rootIds } = buildOutlineLineRecords(body);
  const record = byLine.get(lineIndex);
  if (!record) {
    return { body, lineIndex: null };
  }
  const parentRecord = record.parentId ? byId.get(record.parentId) : undefined;
  const siblingIds = parentRecord ? parentRecord.childIds : rootIds;
  const index = siblingIds.indexOf(record.id);
  const neighborId = index >= 0 ? siblingIds[index + offset] : undefined;
  const neighbor = neighborId ? byId.get(neighborId) : undefined;
  if (!neighbor) {
    return { body, lineIndex: null };
  }

  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const copyRange = (start: number, end: number): string[] =>
    lines.slice(start, end + 1);
  let next: string[];
  let newLineIndex: number;
  if (offset === -1) {
    // [head][前兄弟][间隙][我][尾] → [head][我][间隙][前兄弟][尾]
    next = [
      ...lines.slice(0, neighbor.lineIndex),
      ...copyRange(record.lineIndex, record.endLine),
      ...lines.slice(neighbor.endLine + 1, record.lineIndex),
      ...copyRange(neighbor.lineIndex, neighbor.endLine),
      ...lines.slice(record.endLine + 1),
    ];
    newLineIndex = neighbor.lineIndex;
  } else {
    // [head][我][间隙][后兄弟][尾] → [head][后兄弟][间隙][我][尾]
    next = [
      ...lines.slice(0, record.lineIndex),
      ...copyRange(neighbor.lineIndex, neighbor.endLine),
      ...lines.slice(record.endLine + 1, neighbor.lineIndex),
      ...copyRange(record.lineIndex, record.endLine),
      ...lines.slice(neighbor.endLine + 1),
    ];
    newLineIndex =
      record.lineIndex +
      (neighbor.endLine - neighbor.lineIndex + 1) +
      Math.max(0, neighbor.lineIndex - record.endLine - 1);
  }
  return { body: next.join("\n"), lineIndex: newLineIndex };
}

/** 拖拽重挂父级合法性：不能挂到自身 / 自身子树内；标题只能挂到更深一级可容纳它的标题下 */
export function canReparentOutline(
  body: string,
  draggedLineIndex: number,
  targetLineIndex: number,
): boolean {
  const { byLine, byId } = buildOutlineLineRecords(body);
  const dragged = byLine.get(draggedLineIndex);
  const target = byLine.get(targetLineIndex);
  if (!dragged || !target || dragged.id === target.id) {
    return false;
  }
  if (recordSubtreeContains(byId, dragged.id, target.id)) {
    return false;
  }
  if (dragged.info.kind === "heading") {
    return target.info.kind === "heading" && target.info.level < dragged.info.level;
  }
  return true;
}

/**
 * 把 `draggedLineIndex` 节点整棵子树移动为 `parentLineIndex` 节点的子级：
 * 摘除原行区间 → 按目标子级缩进整体平移 → 插入到目标子级插入锚点
 * （锚点规则与 insertOutlineChild 一致；标题节点保持原 `#` 层级不改缩进）。
 */
export function reparentOutlineNode(
  body: string,
  draggedLineIndex: number,
  parentLineIndex: number,
): OutlineTreeOpResult {
  if (!canReparentOutline(body, draggedLineIndex, parentLineIndex)) {
    return { body, lineIndex: null };
  }
  const { byLine, byId } = buildOutlineLineRecords(body);
  const dragged = byLine.get(draggedLineIndex);
  const parent = byLine.get(parentLineIndex);
  if (!dragged || !parent) {
    return { body, lineIndex: null };
  }

  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const rangeLength = dragged.endLine - dragged.lineIndex + 1;
  const subtree = lines.slice(dragged.lineIndex, dragged.endLine + 1);

  let anchor: number;
  let indent: number;
  if (dragged.info.kind === "heading") {
    // 标题子级：紧跟目标子树之后，靠层级差挂载，不改写行内容
    anchor = parent.endLine + 1;
    indent = dragged.info.indent;
  } else {
    const plan = childInsertPlan(parent, byId, "list");
    anchor = plan.insertAt;
    indent = plan.indent;
  }
  // 先摘除被拖区间，再把锚点平移到删减后的坐标
  const shiftAfterRemoved = (line: number): number =>
    line > dragged.endLine ? line - rangeLength : line;
  const insertAt = shiftAfterRemoved(anchor);
  const rest = [
    ...lines.slice(0, dragged.lineIndex),
    ...lines.slice(dragged.endLine + 1),
  ];
  const delta =
    dragged.info.kind === "heading" ? 0 : indent - dragged.info.indent;
  rest.splice(
    insertAt,
    0,
    ...subtree.map((line) => shiftLineIndent(line, delta)),
  );
  return { body: rest.join("\n"), lineIndex: insertAt };
}

function unquoteYamlScalar(value: string): string {
  if (
    value.length >= 2 &&
    value.startsWith('"') &&
    value.endsWith('"')
  ) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function normalizeOutlineTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = raw.trim().replace(/^#+/, "").trim();
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function parseFlowTags(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed) {
    return [];
  }
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length >= 2
      ? trimmed.slice(1, -1)
      : trimmed;
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (const ch of inner) {
    if (quote !== null) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === ",") {
      items.push(unquoteYamlScalar(current.trim()));
      current = "";
    } else {
      current += ch;
    }
  }
  items.push(unquoteYamlScalar(current.trim()));
  return normalizeOutlineTags(items);
}

/** 提取 frontmatter title / tags / status；无 frontmatter 时正文原样返回 */
function splitFrontmatter(markdown: string): {
  title: string;
  tags: string[];
  status: NoteStatus;
  body: string;
} {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---")) {
    return { title: "", tags: [], status: "draft", body: normalized };
  }
  const lines = normalized.split("\n");
  for (let i = 1; i < lines.length; i += 1) {
    const line = (lines[i] ?? "").trim();
    if (line !== "---") {
      continue;
    }
    let title = "";
    let tags: string[] = [];
    let status: NoteStatus = "draft";
    for (let j = 1; j < i; j += 1) {
      const trimmed = (lines[j] ?? "").trim();
      const titleMatch = /^title\s*:\s*(.*)$/.exec(trimmed);
      if (titleMatch?.[1] !== undefined) {
        title = unquoteYamlScalar(titleMatch[1].trim());
        continue;
      }
      const tagsMatch = /^tags\s*:\s*(.*)$/.exec(trimmed);
      if (tagsMatch?.[1] !== undefined) {
        tags = parseFlowTags(tagsMatch[1]);
        continue;
      }
      const statusMatch = /^status\s*:\s*(.*)$/.exec(trimmed);
      if (statusMatch?.[1] !== undefined) {
        const cleanStatus = unquoteYamlScalar(statusMatch[1].trim()).trim();
        status = cleanStatus === "archived" ? "archived" : "draft";
      }
    }
    return { title, tags, status, body: lines.slice(i + 1).join("\n") };
  }
  // 无闭合 --- ：按无 frontmatter 处理
  return { title: "", tags: [], status: "draft", body: normalized };
}

// parseOutline 已在上方导出并复用 parseOutlineBody

// ---------------------------------------------------------------------------
// 树 → markdown
// ---------------------------------------------------------------------------

function formatYamlScalar(value: string): string {
  const clean = value.replace(/\r\n?|\n/g, " ").trim();
  if (clean === "") {
    return '""';
  }
  // 含 YAML 特殊字符、以 - 开头或形如布尔/数字等字面量时加双引号
  // （转义反斜杠与引号），unquoteYamlScalar 可逆
  const needsQuote =
    /[:#{}[\]&*!|>'"%@`,]/.test(clean) ||
    /^[-?]/.test(clean) ||
    /^(?:true|false|null|yes|no|on|off|~|[-+]?\d+(?:\.\d+)?)$/i.test(clean);
  if (needsQuote) {
    return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }
  return clean;
}

function formatFlowTag(tag: string): string {
  const needsQuote = /[,[\]"']/.test(tag) || tag.trim() !== tag;
  return needsQuote ? `"${tag.replace(/"/g, '\\"')}"` : tag;
}

/**
 * 序列化为规范 markdown：frontmatter（title + 可选 tags + 非默认 status）+ 2 空格缩进嵌套列表。
 * parseOutline(serializeOutline(...)) 往返无损（id / collapsed 除外——不落盘）。
 */
export function serializeOutline(
  title: string,
  nodes: OutlineNode[],
  meta?: { tags?: string[]; status?: NoteStatus },
): string {
  const lines: string[] = ["---", `title: ${formatYamlScalar(title)}`];
  const cleanTags = meta?.tags ? normalizeOutlineTags(meta.tags) : [];
  if (cleanTags.length > 0) {
    lines.push(`tags: [${cleanTags.map(formatFlowTag).join(", ")}]`);
  }
  if (meta?.status === "archived") {
    lines.push("status: archived");
  }
  lines.push("---", "");
  const walk = (list: OutlineNode[], depth: number) => {
    for (const node of list) {
      const text = node.text.replace(/\r\n?|\n/g, " ").trim();
      lines.push(`${"  ".repeat(depth)}- ${text}`);
      walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  return `${lines.join("\n").replace(/\s+$/, "")}\n`;
}

// ---------------------------------------------------------------------------
// 树 → mermaid graph TD
// ---------------------------------------------------------------------------

export interface OutlineMermaidGeneration {
  code: string;
  /** 树节点 id → mermaid 节点 id（N1..Nn，按可见深度优先顺序） */
  idMap: Map<string, string>;
  visibleCount: number;
}

/** mermaid 标签转义：换行折叠为空格、双引号替换单引号、超长截断（design.md §3.2） */
function escapeMermaidLabel(raw: string): string {
  const singleLine = raw.replace(/\r\n?|\n/g, " ").trim();
  const escaped = singleLine.replace(/"/g, "'");
  const chars = Array.from(escaped);
  const truncated =
    chars.length > MERMAID_LABEL_MAX_CHARS
      ? [...chars.slice(0, MERMAID_LABEL_MAX_CHARS), "…"]
      : chars;
  return truncated.join("");
}

/**
 * 生成 `graph TD` 代码：父 → 子 `Ni --> Nj`，节点统一矩形 `["标签"]`。
 * collapsed 节点整个子树跳过（不生成节点与边）；可见节点超过上限返回 null，
 * 由调用方显示「节点过多」提示。
 */
export function outlineToMermaid(nodes: OutlineNode[]): OutlineMermaidGeneration | null {
  const visibleCount = countVisibleNodes(nodes);
  if (visibleCount > OUTLINE_MERMAID_MAX_NODES) {
    return null;
  }

  const idMap = new Map<string, string>();
  const nodeLines: string[] = [];
  const edgeLines: string[] = [];
  let seq = 0;
  const walk = (list: OutlineNode[], parentId: string | null) => {
    for (const node of list) {
      seq += 1;
      const mermaidId = `N${seq}`;
      idMap.set(node.id, mermaidId);
      nodeLines.push(`${mermaidId}["${escapeMermaidLabel(node.text)}"]`);
      if (parentId !== null) {
        edgeLines.push(`${parentId} --> ${mermaidId}`);
      }
      if (!node.collapsed) {
        walk(node.children, mermaidId);
      }
    }
  };
  walk(nodes, null);

  const code = ["graph TD", ...nodeLines, ...edgeLines].join("\n");
  return { code, idMap, visibleCount };
}
