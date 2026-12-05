import type { OutlineNode } from "./types";

export type XMindDirection = "LR" | "TB";

export interface XMindNodeBox {
  id: string;
  text: string;
  rawText: string;
  lines: string[];
  fontSize: number;
  lineHeight: number;
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
  depth: number;
  branchIndex: number;
  hasChildren: boolean;
  collapsed: boolean;
  hiddenDescendantCount: number;
  lineIndex?: number;
}

export interface XMindEdge {
  id: string;
  fromId: string;
  toId: string;
  path: string;
  branchIndex: number;
  depth: number;
}

export interface XMindLayoutResult {
  direction: XMindDirection;
  nodes: XMindNodeBox[];
  edges: XMindEdge[];
  width: number;
  height: number;
}

interface MeasuredNode {
  source: OutlineNode;
  rawText: string;
  text: string;
  lines: string[];
  fontSize: number;
  lineHeight: number;
  width: number;
  height: number;
  radius: number;
  depth: number;
  branchIndex: number;
  hasChildren: boolean;
  collapsed: boolean;
  hiddenDescendantCount: number;
  children: MeasuredNode[];
  subtreeWidth: number;
  subtreeHeight: number;
}

const CANVAS_PADDING = 44;
const ROOT_GAP = 32;

/** 清理节点文本中的常见行内 Markdown 语法，使方块视图清爽可读。 */
export function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function estimateCharWidth(ch: string, fontSize: number): number {
  const code = ch.codePointAt(0) ?? 0;
  // CJK / 全角标点按近似正方形宽度估算，ASCII 按比例字宽估算
  if (code > 0xff) {
    return fontSize * 1.02;
  }
  return fontSize * 0.58;
}

export function estimateTextLineWidth(line: string, fontSize: number): number {
  let width = 0;
  for (const ch of line) {
    width += estimateCharWidth(ch, fontSize);
  }
  return width;
}

/** 按目标最大宽度对中英文混合节点文本自动折行。 */
export function wrapNodeText(
  text: string,
  maxWidth: number,
  fontSize: number,
): string[] {
  const clean = text.trim() || "空节点";
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;

  for (const ch of clean) {
    const chWidth = estimateCharWidth(ch, fontSize);
    if (current !== "" && currentWidth + chWidth > maxWidth) {
      lines.push(current.trimEnd());
      const trimmedCh = ch.trimStart();
      current = trimmedCh;
      currentWidth = trimmedCh ? estimateCharWidth(trimmedCh, fontSize) : 0;
    } else {
      current += ch;
      currentWidth += chWidth;
    }
  }
  if (current !== "") {
    lines.push(current.trimEnd());
  }
  return lines.length > 0 ? lines : ["空节点"];
}

function countAllDescendants(node: OutlineNode): number {
  let count = 0;
  for (const child of node.children) {
    count += 1 + countAllDescendants(child);
  }
  return count;
}

function boxMetricsForDepth(depth: number): {
  fontSize: number;
  padX: number;
  padY: number;
  maxTextWidth: number;
  minWidth: number;
  radius: number;
} {
  if (depth === 0) {
    return {
      fontSize: 15,
      padX: 20,
      padY: 12,
      maxTextWidth: 220,
      minWidth: 100,
      radius: 10,
    };
  }
  if (depth === 1) {
    return {
      fontSize: 13.5,
      padX: 16,
      padY: 9,
      maxTextWidth: 210,
      minWidth: 82,
      radius: 8,
    };
  }
  return {
    fontSize: 12.5,
    padX: 13,
    padY: 7,
    maxTextWidth: 220,
    minWidth: 70,
    radius: 6,
  };
}

function measureTree(
  node: OutlineNode,
  depth: number,
  branchIndex: number,
  singleRoot: boolean,
  direction: XMindDirection,
  collapsedIds: ReadonlySet<string>,
  richSizes: ReadonlyMap<string, number>,
): MeasuredNode {
  const display = stripInlineMarkdown(node.text) || "空节点";
  const metrics = boxMetricsForDepth(depth);
  const lines = wrapNodeText(display, metrics.maxTextWidth, metrics.fontSize);
  const lineHeight = Math.ceil(metrics.fontSize * 1.42);
  let maxLinePx = 0;
  for (const line of lines) {
    maxLinePx = Math.max(maxLinePx, estimateTextLineWidth(line, metrics.fontSize));
  }

  const hasChildren = node.children.length > 0;
  const collapsed = hasChildren && collapsedIds.has(node.id);
  const hiddenDescendantCount = collapsed ? countAllDescendants(node) : 0;

  const badgeExtra = hasChildren ? 12 : 0;
  const richHeight = richSizes.get(node.id);
  const width = richHeight !== undefined ? 260 : Math.max(
    metrics.minWidth,
    Math.ceil(maxLinePx) + metrics.padX * 2 + badgeExtra,
  );
  const height = richHeight !== undefined ? Math.max(40, Math.ceil(richHeight) + 20) : Math.max(
    Math.ceil(metrics.fontSize + metrics.padY * 2),
    lines.length * lineHeight + metrics.padY * 2,
  );

  const measuredChildren: MeasuredNode[] = collapsed
    ? []
    : node.children.map((child, idx) => {
        const nextBranch =
          depth === 0 && singleRoot ? idx : branchIndex;
        return measureTree(
          child,
          depth + 1,
          nextBranch,
          singleRoot,
          direction,
          collapsedIds,
          richSizes,
        );
      });

  const hGap = depth === 0 ? 58 : 44;
  const vGap = 14;
  const hGapTb = 18;
  const vGapTb = depth === 0 ? 52 : 42;

  let subtreeWidth = width;
  let subtreeHeight = height;

  if (measuredChildren.length > 0) {
    if (direction === "LR") {
      let childrenH = vGap * (measuredChildren.length - 1);
      let maxChildW = 0;
      for (const child of measuredChildren) {
        childrenH += child.subtreeHeight;
        maxChildW = Math.max(maxChildW, child.subtreeWidth);
      }
      subtreeHeight = Math.max(height, childrenH);
      subtreeWidth = width + hGap + maxChildW;
    } else {
      let childrenW = hGapTb * (measuredChildren.length - 1);
      let maxChildH = 0;
      for (const child of measuredChildren) {
        childrenW += child.subtreeWidth;
        maxChildH = Math.max(maxChildH, child.subtreeHeight);
      }
      subtreeWidth = Math.max(width, childrenW);
      subtreeHeight = height + vGapTb + maxChildH;
    }
  }

  return {
    source: node,
    rawText: node.text,
    text: display,
    lines,
    fontSize: metrics.fontSize,
    lineHeight,
    width,
    height,
    radius: metrics.radius,
    depth,
    branchIndex,
    hasChildren,
    collapsed,
    hiddenDescendantCount,
    children: measuredChildren,
    subtreeWidth,
    subtreeHeight,
  };
}

/** 将大纲树计算为 XMind 风格无重叠方块坐标与平滑贝塞尔连线。 */
export function layoutXMind(
  nodes: OutlineNode[],
  options: {
    direction?: XMindDirection;
    collapsedIds?: ReadonlySet<string>;
    richSizes?: ReadonlyMap<string, number>;
  } = {},
): XMindLayoutResult {
  const direction: XMindDirection = options.direction ?? "LR";
  const collapsedIds = options.collapsedIds ?? new Set<string>();

  if (nodes.length === 0) {
    return { direction, nodes: [], edges: [], width: 0, height: 0 };
  }

  const singleRoot = nodes.length === 1;
  const measuredRoots = nodes.map((root, idx) =>
    measureTree(root, 0, idx, singleRoot, direction, collapsedIds, options.richSizes ?? new Map()),
  );

  const outNodes: XMindNodeBox[] = [];
  const outEdges: XMindEdge[] = [];

  const placeLR = (m: MeasuredNode, x: number, topY: number): void => {
    const y = topY + (m.subtreeHeight - m.height) / 2;
    outNodes.push({
      id: m.source.id,
      text: m.text,
      rawText: m.rawText,
      lines: m.lines,
      fontSize: m.fontSize,
      lineHeight: m.lineHeight,
      x,
      y,
      width: m.width,
      height: m.height,
      radius: m.radius,
      depth: m.depth,
      branchIndex: m.branchIndex,
      hasChildren: m.hasChildren,
      collapsed: m.collapsed,
      hiddenDescendantCount: m.hiddenDescendantCount,
      lineIndex: m.source.lineIndex,
    });

    if (m.children.length === 0) {
      return;
    }

    const hGap = m.depth === 0 ? 58 : 44;
    const vGap = 14;
    let childrenH = vGap * (m.children.length - 1);
    for (const child of m.children) {
      childrenH += child.subtreeHeight;
    }
    let curY = topY + (m.subtreeHeight - childrenH) / 2;
    const childX = x + m.width + hGap;
    const sx = x + m.width;
    const sy = y + m.height / 2;

    for (const child of m.children) {
      placeLR(child, childX, curY);
      const tx = childX;
      const ty = curY + child.subtreeHeight / 2;
      const cx = (sx + tx) / 2;
      outEdges.push({
        id: `${m.source.id}->${child.source.id}`,
        fromId: m.source.id,
        toId: child.source.id,
        path: `M ${sx} ${sy} C ${cx} ${sy}, ${cx} ${ty}, ${tx} ${ty}`,
        branchIndex: child.branchIndex,
        depth: child.depth,
      });
      curY += child.subtreeHeight + vGap;
    }
  };

  const placeTB = (m: MeasuredNode, leftX: number, y: number): void => {
    const x = leftX + (m.subtreeWidth - m.width) / 2;
    outNodes.push({
      id: m.source.id,
      text: m.text,
      rawText: m.rawText,
      lines: m.lines,
      fontSize: m.fontSize,
      lineHeight: m.lineHeight,
      x,
      y,
      width: m.width,
      height: m.height,
      radius: m.radius,
      depth: m.depth,
      branchIndex: m.branchIndex,
      hasChildren: m.hasChildren,
      collapsed: m.collapsed,
      hiddenDescendantCount: m.hiddenDescendantCount,
      lineIndex: m.source.lineIndex,
    });

    if (m.children.length === 0) {
      return;
    }

    const hGapTb = 18;
    const vGapTb = m.depth === 0 ? 52 : 42;
    let childrenW = hGapTb * (m.children.length - 1);
    for (const child of m.children) {
      childrenW += child.subtreeWidth;
    }
    let curX = leftX + (m.subtreeWidth - childrenW) / 2;
    const childY = y + m.height + vGapTb;
    const sx = x + m.width / 2;
    const sy = y + m.height;

    for (const child of m.children) {
      placeTB(child, curX, childY);
      const tx = curX + child.subtreeWidth / 2;
      const ty = childY;
      const cy = (sy + ty) / 2;
      outEdges.push({
        id: `${m.source.id}->${child.source.id}`,
        fromId: m.source.id,
        toId: child.source.id,
        path: `M ${sx} ${sy} C ${sx} ${cy}, ${tx} ${cy}, ${tx} ${ty}`,
        branchIndex: child.branchIndex,
        depth: child.depth,
      });
      curX += child.subtreeWidth + hGapTb;
    }
  };

  let totalW = 0;
  let totalH = 0;

  if (direction === "LR") {
    let curY = CANVAS_PADDING;
    let maxW = 0;
    for (const root of measuredRoots) {
      placeLR(root, CANVAS_PADDING, curY);
      maxW = Math.max(maxW, root.subtreeWidth);
      curY += root.subtreeHeight + ROOT_GAP;
    }
    totalW = CANVAS_PADDING * 2 + maxW + 18;
    totalH = curY - ROOT_GAP + CANVAS_PADDING;
  } else {
    let curX = CANVAS_PADDING;
    let maxH = 0;
    for (const root of measuredRoots) {
      placeTB(root, curX, CANVAS_PADDING);
      maxH = Math.max(maxH, root.subtreeHeight);
      curX += root.subtreeWidth + ROOT_GAP;
    }
    totalW = curX - ROOT_GAP + CANVAS_PADDING;
    totalH = CANVAS_PADDING * 2 + maxH + 18;
  }

  return {
    direction,
    nodes: outNodes,
    edges: outEdges,
    width: Math.ceil(totalW),
    height: Math.ceil(totalH),
  };
}
