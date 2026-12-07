export type DiagramStyle = "soft" | "cards" | "bubble" | "outline" | "forest" | "ocean" | "sunset" | "ink" | "underline";

export interface BranchPalette {
  stroke: string;
  softFill: string;
  edge: string;
}

export const DIAGRAM_STYLE_OPTIONS: { value: DiagramStyle; label: string }[] = [
  { value: "soft", label: "清新层级" },
  { value: "cards", label: "彩色卡片" },
  { value: "bubble", label: "圆角气泡" },
  { value: "outline", label: "简约线框" },
  { value: "forest", label: "森林" },
  { value: "ocean", label: "海洋" },
  { value: "sunset", label: "暖阳" },
  { value: "ink", label: "墨色" },
  { value: "underline", label: "分支线条" },
];

const COLORS: Record<DiagramStyle, readonly string[]> = {
  soft: ["hsl(var(--diagram-soft-edge))"],
  cards: ["#6366f1", "#10b981", "#f59e0b", "#ec4899", "#0ea5e9", "#8b5cf6"],
  bubble: ["#6366f1", "#10b981", "#f59e0b", "#ec4899", "#0ea5e9", "#8b5cf6"],
  outline: ["#64748b"],
  forest: ["#15803d", "#4d7c0f", "#0f766e", "#65a30d", "#16a34a"],
  ocean: ["#0369a1", "#0891b2", "#2563eb", "#0f766e", "#4f46e5"],
  sunset: ["#c2410c", "#be123c", "#b45309", "#a21caf", "#b91c1c"],
  ink: ["#475569", "#64748b", "#78716c", "#52525b"],
  underline: ["#6366f1", "#10b981", "#f59e0b", "#ec4899", "#0ea5e9", "#8b5cf6"],
};

export function isDiagramStyle(value: string | null): value is DiagramStyle {
  return DIAGRAM_STYLE_OPTIONS.some((option) => option.value === value);
}

export function paletteForBranch(style: DiagramStyle, branchIndex: number): BranchPalette {
  const colors = COLORS[style];
  const stroke = colors[Math.abs(branchIndex) % colors.length] ?? colors[0] ?? "#6366f1";
  return { stroke, softFill: `${stroke}21`, edge: `${stroke}ad` };
}

/** soft「清新层级」按节点层级取填充色：根淡紫 / 一级淡蓝 / 二级及更深薄荷绿。 */
export function softTierFill(depth: number): string {
  if (depth === 0) return "hsl(var(--diagram-soft-root))";
  if (depth === 1) return "hsl(var(--diagram-soft-primary))";
  return "hsl(var(--diagram-soft-child))";
}

/** soft「清新层级」按节点层级取文字色（深浅色主题由 CSS 变量切换）。 */
export function softTierText(depth: number): string {
  if (depth === 0) return "hsl(var(--diagram-soft-root-fg))";
  if (depth === 1) return "hsl(var(--diagram-soft-primary-fg))";
  return "hsl(var(--diagram-soft-child-fg))";
}

/** soft「清新层级」统一连线色。 */
export const SOFT_EDGE_COLOR = "hsl(var(--diagram-soft-edge))";
