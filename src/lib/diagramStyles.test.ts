import {
  DIAGRAM_STYLE_OPTIONS,
  isDiagramStyle,
  paletteForBranch,
  softTierFill,
  softTierText,
  SOFT_EDGE_COLOR,
  type DiagramStyle,
} from "./diagramStyles";

let passed = 0;
const failures: string[] = [];

function assert(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(detail === "" ? label : `${label}（${detail}）`);
  }
}

// 1. soft 样式选项：置于列表最前、label 正确、类型守卫放行
assert("soft 是样式切换器第一项", DIAGRAM_STYLE_OPTIONS[0]?.value === "soft");
assert("soft 选项 label 为「清新层级」", DIAGRAM_STYLE_OPTIONS[0]?.label === "清新层级");
assert("原有 8 种样式仍可切换（共 9 项）", DIAGRAM_STYLE_OPTIONS.length === 9);
assert("isDiagramStyle 放行 soft", isDiagramStyle("soft") === true);
assert("isDiagramStyle 仍拒绝未知值", isDiagramStyle("nope") === false);

// 2. soft 按层级取填充色：根淡紫 / 一级淡蓝 / 二级及更深薄荷绿
const fills = [softTierFill(0), softTierFill(1), softTierFill(2), softTierFill(5)];
assert("soft 填充 depth 0 用根节点淡紫变量", fills[0] === "hsl(var(--diagram-soft-root))", fills[0] ?? "");
assert("soft 填充 depth 1 用一级淡蓝变量", fills[1] === "hsl(var(--diagram-soft-primary))", fills[1] ?? "");
assert("soft 填充 depth 2 用深层薄荷绿变量", fills[2] === "hsl(var(--diagram-soft-child))", fills[2] ?? "");
assert("soft 填充 depth ≥2 复用薄荷绿", fills[3] === fills[2]);
assert("soft 三档填充色互不相同", new Set([fills[0], fills[1], fills[2]]).size === 3);

// 3. soft 按层级取文字色（深浅色主题由 CSS 变量切换）
const texts = [softTierText(0), softTierText(1), softTierText(2), softTierText(9)];
assert("soft 文字 depth 0 用根节点文字变量", texts[0] === "hsl(var(--diagram-soft-root-fg))", texts[0] ?? "");
assert("soft 文字 depth 1 用一级文字变量", texts[1] === "hsl(var(--diagram-soft-primary-fg))", texts[1] ?? "");
assert("soft 文字 depth 2 用深层文字变量", texts[2] === "hsl(var(--diagram-soft-child-fg))", texts[2] ?? "");
assert("soft 文字 depth ≥2 复用深层文字色", texts[3] === texts[2]);
assert("soft 三档文字色互不相同", new Set([texts[0], texts[1], texts[2]]).size === 3);

// 4. soft 统一连线色与 Record 完整性
assert("soft 连线用统一淡蓝变量", SOFT_EDGE_COLOR === "hsl(var(--diagram-soft-edge))");
const softPalette = paletteForBranch("soft", 0);
assert("soft 经 paletteForBranch 仍返回边线统一色", softPalette.edge.startsWith("hsl(var(--diagram-soft-edge))"), softPalette.edge);
const allStyles: DiagramStyle[] = DIAGRAM_STYLE_OPTIONS.map((option) => option.value);
assert("每种样式都有配色且非空", allStyles.every((style) => paletteForBranch(style, 0).stroke !== ""));

if (failures.length > 0) {
  const message = `diagramStyles 单测失败 ${failures.length} / ${passed + failures.length} 项：\n${failures
    .map((item) => `  - ${item}`)
    .join("\n")}`;
  console.error(message);
  throw new Error(message);
}
console.log(`diagramStyles 单测全部通过（${passed} 项断言）`);
