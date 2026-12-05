import { layoutXMind, stripInlineMarkdown, wrapNodeText, type XMindNodeBox } from "./xmindLayout";
import type { OutlineNode } from "./types";

let passed = 0;
const failures: string[] = [];

function assert(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(detail === "" ? label : `${label}（${detail}）`);
  }
}

function n(id: string, text: string, children: OutlineNode[] = [], lineIndex?: number): OutlineNode {
  return { id, text, children, lineIndex };
}

function boxesOverlap(a: XMindNodeBox, b: XMindNodeBox): boolean {
  return !(
    a.x + a.width <= b.x ||
    b.x + b.width <= a.x ||
    a.y + a.height <= b.y ||
    b.y + b.height <= a.y
  );
}

function assertNoOverlaps(label: string, boxes: XMindNodeBox[]): void {
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      assert(
        `${label}（节点无重叠 ${boxes[i]!.id} vs ${boxes[j]!.id}）`,
        !boxesOverlap(boxes[i]!, boxes[j]!),
      );
    }
  }
}

// 1. 空树
{
  const res = layoutXMind([]);
  assert("空树 nodes 为空", res.nodes.length === 0);
  assert("空树 edges 为空", res.edges.length === 0);
}

// 2. 行内 Markdown 清理与自动折行
{
  assert(
    "清理加粗/斜体/代码/链接",
    stripInlineMarkdown("**重点** _方法_ `api` [文档](https://example.com)") ===
      "重点 方法 api 文档",
  );
  const wrapped = wrapNodeText("这是一个比较长的中文节点标题用于验证自动换行效果", 140, 13);
  assert("长中文自动折成多行", wrapped.length >= 2, JSON.stringify(wrapped));
}

// 3. 单根多分支 LR 布局：层级、分支色与无重叠
{
  const tree = [
    n(
      "r",
      "产品规划",
      [
        n("b1", "需求调研", [n("c1", "用户访谈", [], 2), n("c2", "竞品分析", [], 3)], 1),
        n("b2", "技术方案", [n("c3", "前端渲染", [], 5), n("c4", "后端存储", [], 6)], 4),
        n("b3", "上线节奏", [], 7),
      ],
      0,
    ),
  ];
  const res = layoutXMind(tree, { direction: "LR" });
  assert("LR 节点数正确", res.nodes.length === 8);
  assert("LR 连线数正确", res.edges.length === 7);
  assertNoOverlaps("LR 单根多分支", res.nodes);

  const root = res.nodes.find((box) => box.id === "r")!;
  const b1 = res.nodes.find((box) => box.id === "b1")!;
  const c1 = res.nodes.find((box) => box.id === "c1")!;
  const c3 = res.nodes.find((box) => box.id === "c3")!;
  assert("LR 子节点位于父节点右侧", b1.x > root.x + root.width && c1.x > b1.x + b1.width);
  assert("一级分支分配独立 branchIndex 并继承给子节点", b1.branchIndex === 0 && c1.branchIndex === 0);
  assert("第二个一级分支 branchIndex 为 1", c3.branchIndex === 1);
  assert("保留 lineIndex 供双击回写", c1.lineIndex === 2);
}

// 4. TB 向下架构图布局 + 多根无重叠
{
  const multi = [
    n("r1", "模块 A", [n("a1", "子项 1"), n("a2", "子项 2")]),
    n("r2", "模块 B", [n("b1", "子项 3")]),
  ];
  const res = layoutXMind(multi, { direction: "TB" });
  assert("TB 多根节点数正确", res.nodes.length === 5);
  assertNoOverlaps("TB 多根", res.nodes);
  const r1 = res.nodes.find((box) => box.id === "r1")!;
  const a1 = res.nodes.find((box) => box.id === "a1")!;
  assert("TB 子节点位于父节点下方", a1.y > r1.y + r1.height);
}

// 5. 折叠分支跳过子树并准确统计 hiddenDescendantCount
{
  const tree = [
    n("r", "主题", [
      n("b1", "折叠分支", [n("c1", "隐藏 1", [n("d1", "深层 1")]), n("c2", "隐藏 2")]),
      n("b2", "可见分支"),
    ]),
  ];
  const collapsed = new Set<string>(["b1"]);
  const res = layoutXMind(tree, { direction: "LR", collapsedIds: collapsed });
  assert("折叠后仅渲染可见节点", res.nodes.length === 3);
  const b1 = res.nodes.find((box) => box.id === "b1")!;
  assert("折叠标记与隐藏子孙计数正确", b1.collapsed === true && b1.hiddenDescendantCount === 3);
}

if (failures.length > 0) {
  const message = `xmindLayout 单测失败 ${failures.length} / ${passed + failures.length} 项：\n${failures
    .map((item) => `  - ${item}`)
    .join("\n")}`;
  console.error(message);
  throw new Error(message);
}
console.log(`xmindLayout 单测全部通过（${passed} 项断言）`);
