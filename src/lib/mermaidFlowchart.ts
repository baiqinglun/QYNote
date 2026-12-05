// 零依赖 Mermaid 流程图（graph TD/TB/BT/LR/RL & flowchart）解析与自动分层布局引擎

export type FlowDirection = "TD" | "TB" | "BT" | "LR" | "RL";
export type NodeShape = "rect" | "round" | "stadium" | "diamond" | "circle" | "cylinder";
export type EdgeStyle = "solid" | "dashed" | "thick" | "line";

export interface FlowNode {
  id: string;
  labelLines: string[];
  shape: NodeShape;
  explicitLabel: boolean;
  subgraphId?: string;
}

export interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  style: EdgeStyle;
  hasArrow: boolean;
}

export interface FlowSubgraph {
  id: string;
  title: string;
  nodeIds: string[];
}

export interface LayoutNode {
  id: string;
  labelLines: string[];
  shape: NodeShape;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutEdge {
  id: string;
  path: string;
  label?: string;
  labelX: number;
  labelY: number;
  style: EdgeStyle;
  hasArrow: boolean;
}

export interface LayoutSubgraph {
  id: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowchartLayout {
  direction: FlowDirection;
  width: number;
  height: number;
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  subgraphs: LayoutSubgraph[];
}

interface ParsedFlowchart {
  direction: FlowDirection;
  nodes: Map<string, FlowNode>;
  nodeOrder: string[];
  edges: FlowEdge[];
  subgraphs: FlowSubgraph[];
}

interface EdgeOpMatch {
  length: number;
  style: EdgeStyle;
  hasArrow: boolean;
  label?: string;
}

const HEADER_RE = /^(?:graph|flowchart)\s+(TD|TB|LR|RL|BT)\b/i;

function unquoteLabel(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitLabelLines(raw: string): string[] {
  const unquoted = unquoteLabel(raw);
  const parts = unquoted
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/\\n/g, "\n")
    .split("\n")
    .map((line) => line.trim());
  const nonEmpty = parts.filter((line) => line !== "");
  return nonEmpty.length > 0 ? nonEmpty : [unquoted];
}

function parseNodeToken(rawToken: string): {
  id: string;
  shape: NodeShape;
  labelLines: string[];
  explicitLabel: boolean;
} | null {
  const cleaned = rawToken.trim().replace(/:::[a-zA-Z0-9_-]+$/, "").trim();
  if (cleaned === "") {
    return null;
  }

  // 带形状后缀的节点声明
  const patterns: { re: RegExp; shape: NodeShape }[] = [
    { re: /^([a-zA-Z0-9_.-]+)\s*\(\[([\s\S]*)\]\)$/, shape: "stadium" },
    { re: /^([a-zA-Z0-9_.-]+)\s*\[\(([\s\S]*)\)\]$/, shape: "cylinder" },
    { re: /^([a-zA-Z0-9_.-]+)\s*\(\(([\s\S]*)\)\)$/, shape: "circle" },
    { re: /^([a-zA-Z0-9_.-]+)\s*\{\{([\s\S]*)\}\}$/, shape: "diamond" },
    { re: /^([a-zA-Z0-9_.-]+)\s*\{([\s\S]*)\}$/, shape: "diamond" },
    { re: /^([a-zA-Z0-9_.-]+)\s*\(([\s\S]*)\)$/, shape: "round" },
    { re: /^([a-zA-Z0-9_.-]+)\s*\[([\s\S]*)\]$/, shape: "rect" },
  ];

  for (const entry of patterns) {
    const match = entry.re.exec(cleaned);
    if (match && match[1]) {
      const id = match[1];
      const inner = match[2] ?? id;
      return {
        id,
        shape: entry.shape,
        labelLines: splitLabelLines(inner),
        explicitLabel: true,
      };
    }
  }

  const bareMatch = /^([a-zA-Z0-9_.-]+)$/.exec(cleaned);
  if (bareMatch && bareMatch[1]) {
    const id = bareMatch[1];
    return {
      id,
      shape: "rect",
      labelLines: [id],
      explicitLabel: false,
    };
  }

  return null;
}

function matchEdgeOperator(rest: string): EdgeOpMatch | null {
  // 带行内标签的边：`-- text -->` / `-. text .->` / `== text ==>`
  const labeledSolid = /^--\s+([^|>\n]+?)\s+-->/.exec(rest);
  if (labeledSolid && labeledSolid[1] !== undefined) {
    return {
      length: labeledSolid[0].length,
      style: "solid",
      hasArrow: true,
      label: unquoteLabel(labeledSolid[1]),
    };
  }

  const labeledLine = /^--\s+([^|>\n]+?)\s+---/.exec(rest);
  if (labeledLine && labeledLine[1] !== undefined) {
    return {
      length: labeledLine[0].length,
      style: "line",
      hasArrow: false,
      label: unquoteLabel(labeledLine[1]),
    };
  }

  const labeledDashed = /^-\.\s*([^\n]+?)\s*\.->/.exec(rest);
  if (labeledDashed && labeledDashed[1] !== undefined) {
    return {
      length: labeledDashed[0].length,
      style: "dashed",
      hasArrow: true,
      label: unquoteLabel(labeledDashed[1]),
    };
  }

  const labeledThick = /^==\s+([^\n]+?)\s+==>/.exec(rest);
  if (labeledThick && labeledThick[1] !== undefined) {
    return {
      length: labeledThick[0].length,
      style: "thick",
      hasArrow: true,
      label: unquoteLabel(labeledThick[1]),
    };
  }

  // 管道标签：`-->|text|` / `-.->|text|` / `==>|text|` / `---|text|`
  const pipeSolid = /^--+>(?:\|([^|]*)\|)?/.exec(rest);
  if (pipeSolid) {
    return {
      length: pipeSolid[0].length,
      style: "solid",
      hasArrow: true,
      label: pipeSolid[1] !== undefined ? unquoteLabel(pipeSolid[1]) : undefined,
    };
  }

  const pipeDashed = /^-\.+->(?:\|([^|]*)\|)?/.exec(rest);
  if (pipeDashed) {
    return {
      length: pipeDashed[0].length,
      style: "dashed",
      hasArrow: true,
      label: pipeDashed[1] !== undefined ? unquoteLabel(pipeDashed[1]) : undefined,
    };
  }

  const pipeThick = /^==+>(?:\|([^|]*)\|)?/.exec(rest);
  if (pipeThick) {
    return {
      length: pipeThick[0].length,
      style: "thick",
      hasArrow: true,
      label: pipeThick[1] !== undefined ? unquoteLabel(pipeThick[1]) : undefined,
    };
  }

  const plainLine = /^---+(?:\|([^|]*)\|)?/.exec(rest);
  if (plainLine) {
    return {
      length: plainLine[0].length,
      style: "line",
      hasArrow: false,
      label: plainLine[1] !== undefined ? unquoteLabel(plainLine[1]) : undefined,
    };
  }

  const plainDashed = /^-\.-+(?:\|([^|]*)\|)?/.exec(rest);
  if (plainDashed) {
    return {
      length: plainDashed[0].length,
      style: "dashed",
      hasArrow: false,
      label: plainDashed[1] !== undefined ? unquoteLabel(plainDashed[1]) : undefined,
    };
  }

  const plainThick = /^===+(?:\|([^|]*)\|)?/.exec(rest);
  if (plainThick) {
    return {
      length: plainThick[0].length,
      style: "thick",
      hasArrow: false,
      label: plainThick[1] !== undefined ? unquoteLabel(plainThick[1]) : undefined,
    };
  }

  return null;
}

interface LineToken {
  nodeGroupRaw: string;
  nextEdge?: EdgeOpMatch;
}

/** 在顶层括号深度为 0 且引号外的位置按边操作符切分单行语句。 */
function tokenizeFlowStatement(line: string): LineToken[] {
  const tokens: LineToken[] = [];
  let bracketDepth = 0;
  let quoteChar: '"' | "'" | null = null;
  let segmentStart = 0;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === undefined) {
      continue;
    }

    if (quoteChar !== null) {
      if (ch === quoteChar && line[i - 1] !== "\\") {
        quoteChar = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      bracketDepth += 1;
      continue;
    }
    if ((ch === "]" || ch === ")" || ch === "}") && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }

    if (bracketDepth === 0) {
      const rest = line.slice(i);
      const op = matchEdgeOperator(rest);
      if (op) {
        const leftRaw = line.slice(segmentStart, i).trim();
        tokens.push({ nodeGroupRaw: leftRaw, nextEdge: op });
        i += op.length - 1;
        segmentStart = i + 1;
      }
    }
  }

  const tail = line.slice(segmentStart).trim();
  if (tail !== "") {
    tokens.push({ nodeGroupRaw: tail });
  }
  return tokens;
}

function splitAmpersandGroup(groupRaw: string): string[] {
  const parts: string[] = [];
  let bracketDepth = 0;
  let quoteChar: '"' | "'" | null = null;
  let start = 0;

  for (let i = 0; i < groupRaw.length; i += 1) {
    const ch = groupRaw[i];
    if (ch === undefined) {
      continue;
    }
    if (quoteChar !== null) {
      if (ch === quoteChar && groupRaw[i - 1] !== "\\") {
        quoteChar = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      bracketDepth += 1;
      continue;
    }
    if ((ch === "]" || ch === ")" || ch === "}") && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (ch === "&" && bracketDepth === 0) {
      parts.push(groupRaw.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(groupRaw.slice(start).trim());
  return parts.filter((p) => p !== "");
}

function upsertNode(
  nodes: Map<string, FlowNode>,
  nodeOrder: string[],
  tokenRaw: string,
  activeSubgraph: FlowSubgraph | undefined,
): string | null {
  const parsed = parseNodeToken(tokenRaw);
  if (!parsed) {
    return null;
  }

  const existing = nodes.get(parsed.id);
  if (!existing) {
    nodes.set(parsed.id, {
      id: parsed.id,
      labelLines: parsed.labelLines,
      shape: parsed.shape,
      explicitLabel: parsed.explicitLabel,
      subgraphId: activeSubgraph?.id,
    });
    nodeOrder.push(parsed.id);
  } else {
    if (parsed.explicitLabel) {
      existing.labelLines = parsed.labelLines;
      existing.shape = parsed.shape;
      existing.explicitLabel = true;
    }
    if (!existing.subgraphId && activeSubgraph) {
      existing.subgraphId = activeSubgraph.id;
    }
  }

  if (activeSubgraph && !activeSubgraph.nodeIds.includes(parsed.id)) {
    activeSubgraph.nodeIds.push(parsed.id);
  }
  return parsed.id;
}

/** 解析 Mermaid graph/flowchart 源代码。 */
function parseMermaidFlowchart(source: string): ParsedFlowchart | null {
  const lines = source
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/%%.*$/, "").trim())
    .filter((line) => line !== "");

  if (lines.length === 0) {
    return null;
  }

  const headerMatch = HEADER_RE.exec(lines[0] ?? "");
  if (!headerMatch || !headerMatch[1]) {
    return null;
  }

  const rawDir = headerMatch[1].toUpperCase();
  const direction: FlowDirection =
    rawDir === "LR" || rawDir === "RL" || rawDir === "BT" || rawDir === "TB"
      ? rawDir
      : "TD";

  const nodes = new Map<string, FlowNode>();
  const nodeOrder: string[] = [];
  const edges: FlowEdge[] = [];
  const subgraphs: FlowSubgraph[] = [];
  const subgraphStack: FlowSubgraph[] = [];

  for (let idx = 1; idx < lines.length; idx += 1) {
    const rawLine = (lines[idx] ?? "").replace(/;$/, "").trim();
    if (rawLine === "") {
      continue;
    }

    if (/^(style|classDef|class|linkStyle|click|direction)\b/i.test(rawLine)) {
      continue;
    }

    if (rawLine === "end") {
      subgraphStack.pop();
      continue;
    }

    const sgMatch = /^subgraph\s+([^\s\[]+)(?:\s*\[([^\]]+)\])?(?:\s+(.*))?$/i.exec(rawLine);
    if (sgMatch && sgMatch[1]) {
      const sgId = unquoteLabel(sgMatch[1]);
      const sgTitle = unquoteLabel(sgMatch[2] ?? sgMatch[3] ?? sgId);
      const sg: FlowSubgraph = { id: sgId, title: sgTitle || sgId, nodeIds: [] };
      subgraphs.push(sg);
      subgraphStack.push(sg);
      continue;
    }

    const activeSubgraph = subgraphStack[subgraphStack.length - 1];
    const chain = tokenizeFlowStatement(rawLine);
    if (chain.length === 0) {
      continue;
    }

    let prevIds: string[] = [];
    let pendingEdge: EdgeOpMatch | undefined;

    for (const part of chain) {
      const groupIds: string[] = [];
      for (const tokenRaw of splitAmpersandGroup(part.nodeGroupRaw)) {
        const id = upsertNode(nodes, nodeOrder, tokenRaw, activeSubgraph);
        if (id) {
          groupIds.push(id);
        }
      }

      if (pendingEdge && prevIds.length > 0 && groupIds.length > 0) {
        for (const from of prevIds) {
          for (const to of groupIds) {
            edges.push({
              from,
              to,
              label: pendingEdge.label,
              style: pendingEdge.style,
              hasArrow: pendingEdge.hasArrow,
            });
          }
        }
      }

      if (groupIds.length > 0) {
        prevIds = groupIds;
      }
      pendingEdge = part.nextEdge;
    }
  }

  if (nodeOrder.length === 0) {
    return null;
  }

  return { direction, nodes, nodeOrder, edges, subgraphs };
}

function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 127 ? 13 : 7.4;
  }
  return width;
}

function measureNode(node: FlowNode): { width: number; height: number } {
  const maxLineWidth = node.labelLines.reduce(
    (max, line) => Math.max(max, estimateTextWidth(line)),
    24,
  );
  const lineCount = Math.max(1, node.labelLines.length);

  switch (node.shape) {
    case "diamond": {
      const w = Math.max(96, Math.ceil(maxLineWidth * 1.35 + 44));
      const h = Math.max(64, Math.ceil(lineCount * 22 + 34));
      return { width: w, height: h };
    }
    case "circle": {
      const diameter = Math.max(62, Math.ceil(Math.max(maxLineWidth + 28, lineCount * 20 + 28)));
      return { width: diameter, height: diameter };
    }
    case "cylinder": {
      return {
        width: Math.max(88, Math.ceil(maxLineWidth + 32)),
        height: Math.max(48, lineCount * 19 + 28),
      };
    }
    case "stadium":
    case "round":
    case "rect": {
      return {
        width: Math.max(84, Math.ceil(maxLineWidth + 32)),
        height: Math.max(38, lineCount * 19 + 18),
      };
    }
  }
}

/** 识别环路回边并计算每个节点的拓扑层级。 */
function assignLayers(nodeOrder: string[], edges: FlowEdge[]): Map<string, number> {
  const adj = new Map<string, string[]>();
  for (const id of nodeOrder) {
    adj.set(id, []);
  }
  for (const edge of edges) {
    if (edge.from !== edge.to) {
      adj.get(edge.from)?.push(edge.to);
    }
  }

  // DFS 标记回边，形成无环 DAG
  const state = new Map<string, 0 | 1 | 2>();
  const dagEdges: { from: string; to: string }[] = [];

  const dfs = (u: string) => {
    state.set(u, 1);
    for (const v of adj.get(u) ?? []) {
      const vState = state.get(v) ?? 0;
      if (vState === 0) {
        dagEdges.push({ from: u, to: v });
        dfs(v);
      } else if (vState === 2) {
        dagEdges.push({ from: u, to: v });
      }
      // vState === 1 为回边，忽略以打破环路
    }
    state.set(u, 2);
  };

  for (const id of nodeOrder) {
    if ((state.get(id) ?? 0) === 0) {
      dfs(id);
    }
  }

  // DAG 最长路径分层
  const inDegree = new Map<string, number>();
  const dagAdj = new Map<string, string[]>();
  const layer = new Map<string, number>();
  for (const id of nodeOrder) {
    inDegree.set(id, 0);
    dagAdj.set(id, []);
    layer.set(id, 0);
  }
  for (const edge of dagEdges) {
    dagAdj.get(edge.from)?.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const id of nodeOrder) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }

  while (queue.length > 0) {
    const u = queue.shift();
    if (u === undefined) {
      break;
    }
    const uLayer = layer.get(u) ?? 0;
    for (const v of dagAdj.get(u) ?? []) {
      const nextLayer = Math.max(layer.get(v) ?? 0, uLayer + 1);
      layer.set(v, nextLayer);
      const deg = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, deg);
      if (deg === 0) {
        queue.push(v);
      }
    }
  }

  return layer;
}

/** 计算 Mermaid 流程图的完整几何布局，无法解析时返回 null。 */
export function layoutFlowchart(source: string): FlowchartLayout | null {
  const parsed = parseMermaidFlowchart(source);
  if (!parsed) {
    return null;
  }

  const { direction, nodes, nodeOrder, edges, subgraphs } = parsed;
  const isHorizontal = direction === "LR" || direction === "RL";
  const isReversed = direction === "BT" || direction === "RL";

  const sizes = new Map<string, { width: number; height: number }>();
  for (const id of nodeOrder) {
    const node = nodes.get(id);
    if (node) {
      sizes.set(id, measureNode(node));
    }
  }

  const layerMap = assignLayers(nodeOrder, edges);
  let maxLayer = 0;
  for (const value of layerMap.values()) {
    if (value > maxLayer) {
      maxLayer = value;
    }
  }

  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of nodeOrder) {
    const rawIdx = layerMap.get(id) ?? 0;
    const finalIdx = isReversed ? maxLayer - rawIdx : rawIdx;
    layers[finalIdx]?.push(id);
  }

  const NODE_GAP = 32;
  const LAYER_GAP = 58;
  const MARGIN = 28;
  const SUBGRAPH_HEADER = 24;
  const topPadding = subgraphs.length > 0 ? MARGIN + SUBGRAPH_HEADER : MARGIN;

  // 计算每层主轴厚度与交叉轴总长
  const layerThickness: number[] = layers.map((ids) => {
    let maxT = 0;
    for (const id of ids) {
      const sz = sizes.get(id) ?? { width: 84, height: 38 };
      maxT = Math.max(maxT, isHorizontal ? sz.width : sz.height);
    }
    return maxT;
  });

  const layerCrossSpan: number[] = layers.map((ids) => {
    if (ids.length === 0) {
      return 0;
    }
    let total = 0;
    for (const id of ids) {
      const sz = sizes.get(id) ?? { width: 84, height: 38 };
      total += isHorizontal ? sz.height : sz.width;
    }
    return total + (ids.length - 1) * NODE_GAP;
  });

  const maxCrossSpan = Math.max(120, ...layerCrossSpan);

  // 为节点分配坐标
  const layoutNodesMap = new Map<string, LayoutNode>();
  let mainOffset = isHorizontal ? MARGIN : topPadding;

  for (let l = 0; l < layers.length; l += 1) {
    const ids = layers[l] ?? [];
    const thickness = layerThickness[l] ?? 40;
    const crossSpan = layerCrossSpan[l] ?? 0;
    let crossOffset =
      (isHorizontal ? topPadding : MARGIN) + (maxCrossSpan - crossSpan) / 2;

    for (const id of ids) {
      const node = nodes.get(id);
      const sz = sizes.get(id) ?? { width: 84, height: 38 };
      if (!node) {
        continue;
      }
      const x = isHorizontal
        ? mainOffset + (thickness - sz.width) / 2
        : crossOffset;
      const y = isHorizontal
        ? crossOffset
        : mainOffset + (thickness - sz.height) / 2;

      layoutNodesMap.set(id, {
        id,
        labelLines: node.labelLines,
        shape: node.shape,
        x,
        y,
        width: sz.width,
        height: sz.height,
      });

      crossOffset += (isHorizontal ? sz.height : sz.width) + NODE_GAP;
    }
    mainOffset += thickness + LAYER_GAP;
  }

  const layoutNodes = nodeOrder
    .map((id) => layoutNodesMap.get(id))
    .filter((item): item is LayoutNode => item !== undefined);

  // 计算 Subgraph 包围盒
  const layoutSubgraphs: LayoutSubgraph[] = [];
  for (const sg of subgraphs) {
    const contained = sg.nodeIds
      .map((id) => layoutNodesMap.get(id))
      .filter((item): item is LayoutNode => item !== undefined);
    if (contained.length === 0) {
      continue;
    }
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const n of contained) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.width);
      maxY = Math.max(maxY, n.y + n.height);
    }
    const padX = 16;
    const padBottom = 14;
    layoutSubgraphs.push({
      id: sg.id,
      title: sg.title,
      x: minX - padX,
      y: minY - (SUBGRAPH_HEADER + 10),
      width: maxX - minX + padX * 2,
      height: maxY - minY + SUBGRAPH_HEADER + 10 + padBottom,
    });
  }

  // 计算边的 SVG 路径
  const layoutEdges: LayoutEdge[] = [];
  for (let idx = 0; idx < edges.length; idx += 1) {
    const edge = edges[idx];
    if (!edge) {
      continue;
    }
    const src = layoutNodesMap.get(edge.from);
    const dst = layoutNodesMap.get(edge.to);
    if (!src || !dst) {
      continue;
    }

    // 自环边
    if (src.id === dst.id) {
      const sx = src.x + src.width;
      const sy = src.y + src.height * 0.3;
      const ex = src.x + src.width;
      const ey = src.y + src.height * 0.75;
      const loopX = sx + 34;
      const path = `M ${sx} ${sy} C ${loopX} ${sy - 14}, ${loopX} ${ey + 14}, ${ex} ${ey}`;
      layoutEdges.push({
        id: `edge-${idx}`,
        path,
        label: edge.label,
        labelX: loopX + 4,
        labelY: (sy + ey) / 2,
        style: edge.style,
        hasArrow: edge.hasArrow,
      });
      continue;
    }

    const srcCx = src.x + src.width / 2;
    const srcCy = src.y + src.height / 2;
    const dstCx = dst.x + dst.width / 2;
    const dstCy = dst.y + dst.height / 2;

    if (isHorizontal) {
      const forward = srcCx <= dstCx;
      const sameCol = Math.abs(srcCx - dstCx) < 12;
      if (sameCol) {
        const sx = src.x + src.width;
        const sy = srcCy;
        const ex = dst.x + dst.width;
        const ey = dstCy;
        const arcX = Math.max(sx, ex) + 34;
        const path = `M ${sx} ${sy} C ${arcX} ${sy}, ${arcX} ${ey}, ${ex} ${ey}`;
        layoutEdges.push({
          id: `edge-${idx}`,
          path,
          label: edge.label,
          labelX: arcX - 8,
          labelY: (sy + ey) / 2,
          style: edge.style,
          hasArrow: edge.hasArrow,
        });
      } else {
        const sx = forward ? src.x + src.width : src.x;
        const sy = srcCy;
        const ex = forward ? dst.x : dst.x + dst.width;
        const ey = dstCy;
        const dx = Math.max(24, Math.abs(ex - sx) * 0.45);
        const c1x = forward ? sx + dx : sx - dx;
        const c2x = forward ? ex - dx : ex + dx;
        const path = `M ${sx} ${sy} C ${c1x} ${sy}, ${c2x} ${ey}, ${ex} ${ey}`;
        layoutEdges.push({
          id: `edge-${idx}`,
          path,
          label: edge.label,
          labelX: (sx + ex) / 2,
          labelY: (sy + ey) / 2 - (forward ? 0 : 12),
          style: edge.style,
          hasArrow: edge.hasArrow,
        });
      }
    } else {
      const forward = srcCy <= dstCy;
      const sameRow = Math.abs(srcCy - dstCy) < 12;
      if (sameRow) {
        const sx = srcCx;
        const sy = src.y + src.height;
        const ex = dstCx;
        const ey = dst.y + dst.height;
        const arcY = Math.max(sy, ey) + 30;
        const path = `M ${sx} ${sy} C ${sx} ${arcY}, ${ex} ${arcY}, ${ex} ${ey}`;
        layoutEdges.push({
          id: `edge-${idx}`,
          path,
          label: edge.label,
          labelX: (sx + ex) / 2,
          labelY: arcY - 6,
          style: edge.style,
          hasArrow: edge.hasArrow,
        });
      } else {
        const sx = srcCx;
        const sy = forward ? src.y + src.height : src.y;
        const ex = dstCx;
        const ey = forward ? dst.y : dst.y + dst.height;
        const dy = Math.max(24, Math.abs(ey - sy) * 0.45);
        const c1y = forward ? sy + dy : sy - dy;
        const c2y = forward ? ey - dy : ey + dy;
        const path = `M ${sx} ${sy} C ${sx} ${c1y}, ${ex} ${c2y}, ${ex} ${ey}`;
        layoutEdges.push({
          id: `edge-${idx}`,
          path,
          label: edge.label,
          labelX: (sx + ex) / 2 + (forward ? 0 : 12),
          labelY: (sy + ey) / 2,
          style: edge.style,
          hasArrow: edge.hasArrow,
        });
      }
    }
  }

  // 计算画布总包络尺寸（包含节点与 Subgraph）
  let totalMaxX = isHorizontal ? mainOffset - LAYER_GAP + MARGIN : maxCrossSpan + MARGIN * 2;
  let totalMaxY = isHorizontal ? maxCrossSpan + topPadding + MARGIN : mainOffset - LAYER_GAP + MARGIN;

  for (const n of layoutNodes) {
    totalMaxX = Math.max(totalMaxX, n.x + n.width + MARGIN);
    totalMaxY = Math.max(totalMaxY, n.y + n.height + MARGIN);
  }
  for (const sg of layoutSubgraphs) {
    totalMaxX = Math.max(totalMaxX, sg.x + sg.width + MARGIN);
    totalMaxY = Math.max(totalMaxY, sg.y + sg.height + MARGIN);
  }

  return {
    direction,
    width: Math.ceil(totalMaxX),
    height: Math.ceil(totalMaxY),
    nodes: layoutNodes,
    edges: layoutEdges,
    subgraphs: layoutSubgraphs,
  };
}
