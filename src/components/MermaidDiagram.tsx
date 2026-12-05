import { useId, useMemo, useState } from "react";
import {
  layoutFlowchart,
  type EdgeStyle,
  type LayoutNode,
} from "../lib/mermaidFlowchart";
import { CodeIcon, EyeIcon } from "./Icons";

interface MermaidDiagramProps {
  code: string;
  /** 双击节点的可选回调（流程图工作视图用于回写树数据）；缺省时行为与笔记预览一致 */
  onNodeDoubleClick?: (nodeId: string) => void;
}

function renderNodeShape(node: LayoutNode): JSX.Element {
  const { x, y, width, height, shape } = node;
  const fill = "hsl(var(--color-bg-elevated))";
  const stroke = "hsl(var(--color-accent) / 0.65)";

  switch (shape) {
    case "diamond": {
      const cx = x + width / 2;
      const cy = y + height / 2;
      const points = `${cx},${y} ${x + width},${cy} ${cx},${y + height} ${x},${cy}`;
      return (
        <polygon
          points={points}
          fill="hsl(var(--color-card-soft))"
          stroke="hsl(var(--color-card) / 0.7)"
          strokeWidth={1.5}
        />
      );
    }
    case "circle": {
      const cx = x + width / 2;
      const cy = y + height / 2;
      const r = Math.min(width, height) / 2;
      return (
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill={fill}
          stroke={stroke}
          strokeWidth={1.5}
        />
      );
    }
    case "stadium": {
      return (
        <rect
          x={x}
          y={y}
          width={width}
          height={height}
          rx={height / 2}
          ry={height / 2}
          fill={fill}
          stroke={stroke}
          strokeWidth={1.5}
        />
      );
    }
    case "cylinder": {
      const ry = 7;
      const bodyHeight = Math.max(12, height - ry * 2);
      const cx = x + width / 2;
      const rx = width / 2;
      return (
        <g>
          <path
            d={`M ${x} ${y + ry} L ${x} ${y + ry + bodyHeight} A ${rx} ${ry} 0 0 0 ${x + width} ${y + ry + bodyHeight} L ${x + width} ${y + ry} Z`}
            fill={fill}
            stroke={stroke}
            strokeWidth={1.5}
          />
          <ellipse
            cx={cx}
            cy={y + ry}
            rx={rx}
            ry={ry}
            fill="hsl(var(--color-accent-soft))"
            stroke={stroke}
            strokeWidth={1.5}
          />
        </g>
      );
    }
    case "round": {
      return (
        <rect
          x={x}
          y={y}
          width={width}
          height={height}
          rx={10}
          ry={10}
          fill={fill}
          stroke={stroke}
          strokeWidth={1.5}
        />
      );
    }
    case "rect": {
      return (
        <rect
          x={x}
          y={y}
          width={width}
          height={height}
          rx={6}
          ry={6}
          fill={fill}
          stroke={stroke}
          strokeWidth={1.5}
        />
      );
    }
  }
}

function getEdgeStrokeProps(style: EdgeStyle): {
  strokeWidth: number;
  strokeDasharray?: string;
} {
  switch (style) {
    case "dashed": {
      return { strokeWidth: 1.5, strokeDasharray: "5 4" };
    }
    case "thick": {
      return { strokeWidth: 2.6 };
    }
    case "solid":
    case "line": {
      return { strokeWidth: 1.5 };
    }
  }
}

/** Mermaid 流程图 SVG 渲染器：支持视图/源码切换及非流程图语法优雅降级。 */
export function MermaidDiagram({ code, onNodeDoubleClick }: MermaidDiagramProps): JSX.Element {
  const markerId = useId().replace(/:/g, "");
  const [showSource, setShowSource] = useState(false);

  const layout = useMemo(() => layoutFlowchart(code), [code]);

  if (!layout) {
    return (
      <div className="my-4 overflow-hidden rounded-lg border border-border bg-list">
        <div className="flex items-center justify-between border-b border-border-subtle px-3 py-1.5 text-[11px] text-fg-muted">
          <span>Mermaid（当前仅内置支持 graph / flowchart 流程图渲染）</span>
        </div>
        <pre className="!my-0 !border-0 !rounded-none">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div className="my-4 overflow-hidden rounded-lg border border-border bg-list/60">
      <div className="flex items-center justify-between border-b border-border-subtle bg-list px-3 py-1.5 text-[11px] text-fg-muted">
        <span className="font-medium text-fg-secondary">
          流程图 · {layout.direction}
        </span>
        <button
          type="button"
          onClick={() => setShowSource((prev) => !prev)}
          className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
        >
          {showSource ? <EyeIcon size={12} /> : <CodeIcon size={12} />}
          <span>{showSource ? "查看图表" : "查看源码"}</span>
        </button>
      </div>

      {showSource ? (
        <pre className="!my-0 !border-0 !rounded-none">
          <code>{code}</code>
        </pre>
      ) : (
        <div className="scrollable overflow-x-auto p-4">
          <svg
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            role="img"
            aria-label={`Mermaid 流程图 (${layout.direction})`}
            className="mx-auto block max-w-none select-none"
          >
            <defs>
              <marker
                id={`arrow-${markerId}`}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path
                  d="M 1 1.5 L 9 5 L 1 8.5 z"
                  fill="hsl(var(--color-fg-secondary))"
                />
              </marker>
            </defs>

            {/* Subgraph 背景框 */}
            {layout.subgraphs.map((sg) => (
              <g key={sg.id}>
                <rect
                  x={sg.x}
                  y={sg.y}
                  width={sg.width}
                  height={sg.height}
                  rx={8}
                  fill="hsl(var(--color-bg-subtle) / 0.45)"
                  stroke="hsl(var(--color-border))"
                  strokeDasharray="4 3"
                  strokeWidth={1.25}
                />
                <text
                  x={sg.x + 12}
                  y={sg.y + 18}
                  fill="hsl(var(--color-fg-secondary))"
                  fontSize={12}
                  fontWeight={600}
                >
                  {sg.title}
                </text>
              </g>
            ))}

            {/* 边路径与标签 */}
            {layout.edges.map((edge) => {
              const strokeProps = getEdgeStrokeProps(edge.style);
              const labelWidth = edge.label ? Math.max(32, edge.label.length * 10 + 14) : 0;
              return (
                <g key={edge.id}>
                  <path
                    d={edge.path}
                    fill="none"
                    stroke="hsl(var(--color-fg-secondary))"
                    strokeLinecap="round"
                    markerEnd={edge.hasArrow ? `url(#arrow-${markerId})` : undefined}
                    {...strokeProps}
                  />
                  {edge.label ? (
                    <g>
                      <rect
                        x={edge.labelX - labelWidth / 2}
                        y={edge.labelY - 10}
                        width={labelWidth}
                        height={20}
                        rx={4}
                        fill="hsl(var(--color-bg-canvas))"
                        stroke="hsl(var(--color-border-subtle))"
                        strokeWidth={1}
                      />
                      <text
                        x={edge.labelX}
                        y={edge.labelY}
                        textAnchor="middle"
                        dominantBaseline="central"
                        fill="hsl(var(--color-fg-secondary))"
                        fontSize={11}
                      >
                        {edge.label}
                      </text>
                    </g>
                  ) : null}
                </g>
              );
            })}

            {/* 节点形状与多行文本 */}
            {layout.nodes.map((node) => {
              const cx = node.x + node.width / 2;
              const cy = node.y + node.height / 2;
              const lineHeight = 18;
              const firstLineY =
                cy - ((node.labelLines.length - 1) * lineHeight) / 2;

              return (
                <g
                  key={node.id}
                  onDoubleClick={
                    onNodeDoubleClick ? () => onNodeDoubleClick(node.id) : undefined
                  }
                  className={onNodeDoubleClick ? "cursor-pointer" : undefined}
                >
                  {renderNodeShape(node)}
                  <text
                    x={cx}
                    textAnchor="middle"
                    dominantBaseline="central"
                    fill="hsl(var(--color-fg))"
                    fontSize={12.5}
                    fontWeight={500}
                  >
                    {node.labelLines.map((line, idx) => (
                      <tspan
                        key={idx}
                        x={cx}
                        y={firstLineY + idx * lineHeight}
                      >
                        {line}
                      </tspan>
                    ))}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}
