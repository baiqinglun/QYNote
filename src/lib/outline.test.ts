// outline 纯函数断言脚本（仓库无测试框架，零新依赖约束下用 node 直接断言；
// 仅 import 本模块与类型，tsc --noEmit 一并对本文件做类型检查）。
//
// 运行（仓库根目录）：
//   npx esbuild src/lib/outline.test.ts --bundle --format=esm --platform=node \
//     --outfile=.tmp-outline-test.mjs && node .tmp-outline-test.mjs && rm .tmp-outline-test.mjs

import {
  canReparentOutline,
  composeFlowchartMarkdown,
  countVisibleNodes,
  createOutlineNode,
  deleteOutlineNode,
  insertOutlineChild,
  insertOutlineSibling,
  moveOutlineNode,
  outlineFingerprint,
  outlineToMermaid,
  parseOutline,
  parseOutlineBody,
  reparentOutlineNode,
  replaceOutlineLineText,
  serializeOutline,
} from "./outline";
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

function assertEqual(label: string, actual: unknown, expected: unknown): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  assert(label, actualJson === expectedJson, `期望 ${expectedJson}，实际 ${actualJson}`);
}

/** round-trip 只比较结构语义（text / children），id 与 collapsed 为前端态不参与 */
function stripEphemeral(list: OutlineNode[]): unknown {
  return list.map((node) => ({
    text: node.text,
    children: stripEphemeral(node.children),
  }));
}

function md(title: string, body: string): string {
  return `---\ntitle: ${title}\n---\n\n${body}\n`;
}

function node(text: string, children: OutlineNode[] = [], collapsed = false): OutlineNode {
  return { id: `t${text}`, text, children, ...(collapsed ? { collapsed: true } : {}) };
}

// ---------------------------------------------------------------------------
// 1. round-trip：parse → serialize → parse 结构无损
// ---------------------------------------------------------------------------

{
  const body = [
    "- 打开商城",
    "  - 浏览商品",
    "    - 加入购物车",
    "  - 搜索直达",
    "- 登录校验",
    "  - 已登录 → 下单",
    "- 支付",
  ].join("\n");
  const first = parseOutline(md("用户下单流程", body));
  const second = parseOutline(serializeOutline("用户下单流程", first.nodes));
  assertEqual(
    "round-trip 结构无损",
    stripEphemeral(second.nodes),
    stripEphemeral(first.nodes),
  );
  assertEqual("round-trip 标题无损", second.title, "用户下单流程");
  assertEqual(
    "serialize 规范 2 空格缩进",
    serializeOutline("t", parseOutline(`- A\n    - B`).nodes),
    "---\ntitle: t\n---\n\n- A\n  - B\n",
  );
}

// ---------------------------------------------------------------------------
// 2. frontmatter title 提取
// ---------------------------------------------------------------------------

assert("frontmatter 标题提取", parseOutline(md("流程标题", "- A")).title === "流程标题");
assert(
  "双引号标题反转义",
  parseOutline('---\ntitle: "含 \\"引号\\" 的标题"\n---\n\n- A\n').title === '含 "引号" 的标题',
);
assert("无 frontmatter", parseOutline("- A\n- B\n").title === "");
assert("空文档无节点", parseOutline("").nodes.length === 0);
assert("普通段落与代码块忽略", parseOutline("普通段落文字\n```md\n# 代码块标题\n- 忽略项\n```\n").nodes.length === 0);

// ---------------------------------------------------------------------------
// 2b. Markdown 标题层级 + 列表混排 + 精准行改写 + 原文保存组装
// ---------------------------------------------------------------------------
{
  const mdBody = [
    "# 中心主题",
    "## 核心流程",
    "- [ ] 第一步",
    "  - 细节 A",
    "- [x] 第二步",
    "## 补充说明",
    "1. 条目一",
    "2. 条目二",
  ].join("\n");
  const tree = parseOutlineBody(mdBody);
  assertEqual("Markdown 标题+列表解析树", stripEphemeral(tree), [
    {
      text: "中心主题",
      children: [
        {
          text: "核心流程",
          children: [
            { text: "第一步", children: [{ text: "细节 A", children: [] }] },
            { text: "第二步", children: [] },
          ],
        },
        {
          text: "补充说明",
          children: [
            { text: "条目一", children: [] },
            { text: "条目二", children: [] },
          ],
        },
      ],
    },
  ]);

  // lineIndex 准确对应原行，精准替换保留前缀与勾选状态
  const firstStep = tree[0]!.children[0]!.children[0]!;
  assertEqual("lineIndex 记录准确", firstStep.lineIndex, 2);
  const replaced = replaceOutlineLineText(mdBody, firstStep.lineIndex!, "准备环境");
  assert(
    "replaceOutlineLineText 保留列表与勾选前缀",
    replaced.split("\n")[2] === "- [ ] 准备环境",
    replaced,
  );
  const replacedHeading = replaceOutlineLineText(mdBody, 1, "主干步骤");
  assert(
    "replaceOutlineLineText 保留 ## 前缀",
    replacedHeading.split("\n")[1] === "## 主干步骤",
    replacedHeading,
  );

  // composeFlowchartMarkdown 保留原始正文往返一致
  const composed = composeFlowchartMarkdown("测试图", mdBody, {
    tags: ["设计"],
    status: "archived",
  });
  const reparsed = parseOutline(composed);
  assertEqual("composeFlowchartMarkdown 标题还原", reparsed.title, "测试图");
  assertEqual("composeFlowchartMarkdown 标签还原", reparsed.tags, ["设计"]);
  assertEqual("composeFlowchartMarkdown 状态还原", reparsed.status, "archived");
  assertEqual("composeFlowchartMarkdown 正文原样保留", reparsed.body, mdBody);
}

// 冒号 / YAML 字面量标题加引号序列化，往返可逆
for (const trickyTitle of ["流程: 阶段一", "true", "2024", "- 开头是短横线", "v1.2"]) {
  const roundTripped = parseOutline(serializeOutline(trickyTitle, [])).title;
  assert(`特殊标题往返「${trickyTitle}」`, roundTripped === trickyTitle, `得到「${roundTripped}」`);
}

// ---------------------------------------------------------------------------
// 3. 混合缩进（2/4 空格 + Tab）与非法超缩进
// ---------------------------------------------------------------------------

{
  // A(0) → B(4, 视为层级1) → C(8, 层级2)；D(2, 层级1) 挂 A
  const mixed = parseOutline("- A\n    - B\n\t\t- C\n  - D");
  assertEqual("混合缩进归一", stripEphemeral(mixed.nodes), [
    {
      text: "A",
      children: [
        { text: "B", children: [{ text: "C", children: [] }] },
        { text: "D", children: [] },
      ],
    },
  ]);
}
{
  // 超缩进（6 空格，跳过层级 2/3）挂最近合法父级 A
  const over = parseOutline("- A\n      - B\n  - C");
  assertEqual("非法超缩进挂最近合法父级", stripEphemeral(over.nodes), [
    {
      text: "A",
      children: [
        { text: "B", children: [] },
        { text: "C", children: [] },
      ],
    },
  ]);
}
{
  const tabs = parseOutline("- A\n\t- B\n\t\t- C");
  assertEqual("纯 Tab 缩进", stripEphemeral(tabs.nodes), [
    { text: "A", children: [{ text: "B", children: [{ text: "C", children: [] }] }] },
  ]);
}

// ---------------------------------------------------------------------------
// 4. mermaid 生成：转义 / 截断 / 映射一致性 / collapsed 跳过 / 上限保护
// ---------------------------------------------------------------------------

{
  const gen = outlineToMermaid([
    node('第一 "步" [特殊]', [node("下一\n行")]),
    node("y".repeat(45)),
  ]);
  assert("200 以内生成", gen !== null);
  if (gen) {
    assert(
      "双引号转义为单引号",
      gen.code.includes('N1["第一 \'步\' [特殊]"]'),
      gen.code,
    );
    assert("换行折叠为空格", gen.code.includes('N2["下一 行"]'), gen.code);
    assert("超长截断 40 字符加省略号", gen.code.includes(`N3["${"y".repeat(40)}…"]`), gen.code);
    assertEqual("映射表与可见节点数一致", gen.idMap.size, 3);
    assertEqual("可见节点计数", gen.visibleCount, 3);
    // id 连续 N1..Nn 且映射指向自身序号
    let sequential = true;
    let index = 1;
    for (const mermaidId of gen.idMap.values()) {
      if (mermaidId !== `N${index}`) {
        sequential = false;
        break;
      }
      index += 1;
    }
    assert("mermaid id 连续 N1..Nn", sequential, [...gen.idMap.values()].join(","));
    assert("父子边生成", gen.code.includes("N1 --> N2"), gen.code);
  }
}
{
  // collapsed 子树整体跳过：不生成节点、不生成边、不进映射
  const collapsedRoot = node("根", [node("隐藏", [node("更深")])], true);
  const gen = outlineToMermaid([collapsedRoot, node("可见")]);
  assert("collapsed 生成", gen !== null);
  if (gen) {
    assertEqual("collapsed 子树跳过映射", gen.idMap.size, 2);
    assertEqual("collapsed visibleCount", gen.visibleCount, 2);
    assert("collapsed 不产生隐藏边", !gen.code.includes("隐藏"), gen.code);
  }
}
{
  // >200 可见节点返回 null
  const big: OutlineNode[] = [];
  for (let i = 0; i < 201; i += 1) {
    big.push(createOutlineNode(`节点${i}`));
  }
  assert("超 200 节点返回 null", outlineToMermaid(big) === null);
  assertEqual("超限计数仍准确", countVisibleNodes(big), 201);
  const ok: OutlineNode[] = [];
  for (let i = 0; i < 200; i += 1) {
    ok.push(createOutlineNode(`节点${i}`));
  }
  assert("恰好 200 节点可生成", outlineToMermaid(ok) !== null);
}
{
  assert("空树指纹稳定", outlineFingerprint([node("a")]) === outlineFingerprint([node("a")]));
  assert("指纹随文本变化", outlineFingerprint([node("a")]) !== outlineFingerprint([node("b")]));
  assert(
    "指纹区分兄弟与父子",
    outlineFingerprint([node("a", [node("b")])]) !== outlineFingerprint([node("a"), node("b")]),
  );
}

// ---------------------------------------------------------------------------
// 5. 视图模式结构编辑：插入同级 / 插入子级 / 删除上提 / 同级换位 / 重挂父级
// ---------------------------------------------------------------------------

{
  const body = ["- A", "  - A1", "  - A2", "- B", "  - B1"].join("\n");
  const treeOf = (text: string): unknown[] =>
    stripEphemeral(parseOutlineBody(text)) as unknown[];

  // 5.1 插入同级：位置在锚点整个子树之后，缩进 / 标记与锚点一致
  const sib = insertOutlineSibling(body, 0, "新节点");
  assertEqual(
    "sibling 插在子树之后",
    sib.body,
    ["- A", "  - A1", "  - A2", "- 新节点", "- B", "  - B1"].join("\n"),
  );
  assertEqual("sibling 返回新行号", sib.lineIndex, 3);
  assertEqual("sibling 树结构", treeOf(sib.body), [
    {
      text: "A",
      children: [{ text: "A1", children: [] }, { text: "A2", children: [] }],
    },
    { text: "新节点", children: [] },
    { text: "B", children: [{ text: "B1", children: [] }] },
  ]);

  // 5.2 插入子级（有子级）：追加在最后一个子级子树之后，缩进与其一致
  const childOfB = insertOutlineChild(body, 3, "新节点");
  assertEqual(
    "child 追加到最后子级之后",
    childOfB.body,
    ["- A", "  - A1", "  - A2", "- B", "  - B1", "  - 新节点"].join("\n"),
  );
  assertEqual("child 返回新行号", childOfB.lineIndex, 5);
  assertEqual("child 树结构", treeOf(childOfB.body)[1], {
    text: "B",
    children: [{ text: "B1", children: [] }, { text: "新节点", children: [] }],
  });

  // 5.3 插入子级（叶子）：缩进 +2（与大纲 2 空格缩进单位一致）
  const childOfLeaf = insertOutlineChild(body, 4, "新节点");
  assertEqual(
    "child 叶子缩进 +2",
    childOfLeaf.body,
    ["- A", "  - A1", "  - A2", "- B", "  - B1", "    - 新节点"].join("\n"),
  );
  assertEqual("child 叶子树结构", treeOf(childOfLeaf.body)[1], {
    text: "B",
    children: [{ text: "B1", children: [{ text: "新节点", children: [] }] }],
  });

  // 5.4 标题树：标题下插标题子级（与现有标题子级同层 = 挂为本节点子级）
  const hBody = ["# 中心", "## 分支一", "- 步骤", "## 分支二"].join("\n");
  const hChild = insertOutlineChild(hBody, 0, "新分支");
  assertEqual(
    "标题子级与现有子级同层",
    hChild.body,
    ["# 中心", "## 分支一", "- 步骤", "## 分支二", "## 新分支"].join("\n"),
  );
  assertEqual("标题子级树结构", treeOf(hChild.body), [
    {
      text: "中心",
      children: [
        { text: "分支一", children: [{ text: "步骤", children: [] }] },
        { text: "分支二", children: [] },
        { text: "新分支", children: [] },
      ],
    },
  ]);

  // 5.5 标题叶子下插入子级 → 列表行紧贴标题行，挂为标题直接子级
  const hLeafChild = insertOutlineChild(["# 中心", "## 分支"].join("\n"), 1, "新节点");
  assertEqual(
    "标题叶子子级为列表行",
    hLeafChild.body,
    ["# 中心", "## 分支", "- 新节点"].join("\n"),
  );
  assertEqual("标题叶子子级树结构", treeOf(hLeafChild.body), [
    {
      text: "中心",
      children: [
        { text: "分支", children: [{ text: "新节点", children: [] }] },
      ],
    },
  ]);

  // 5.6 删除列表节点：直接子级上提到节点缩进列，孙级相对层级保持
  const del = deleteOutlineNode(body, 0);
  assertEqual(
    "删除列表节点子级上提",
    del.body,
    ["- A1", "- A2", "- B", "  - B1"].join("\n"),
  );
  assertEqual("删除返回 lineIndex null", del.lineIndex, null);
  assertEqual("删除列表树结构", treeOf(del.body), [
    { text: "A1", children: [] },
    { text: "A2", children: [] },
    { text: "B", children: [{ text: "B1", children: [] }] },
  ]);

  // 5.7 删除标题节点：直接标题子级 # 层级减一
  const hTree = ["# 根", "## 分支", "### 子分支", "- 明细"].join("\n");
  const hDel = deleteOutlineNode(hTree, 1);
  assertEqual(
    "删除标题子级升级",
    hDel.body,
    ["# 根", "## 子分支", "- 明细"].join("\n"),
  );
  assertEqual("删除标题树结构", treeOf(hDel.body), [
    { text: "根", children: [{ text: "子分支", children: [{ text: "明细", children: [] }] }] },
  ]);

  // 5.8 同级换位：上移与前一个兄弟子树整体换位
  const up = moveOutlineNode(body, 3, -1);
  assertEqual(
    "move -1 换位",
    up.body,
    ["- B", "  - B1", "- A", "  - A1", "  - A2"].join("\n"),
  );
  assertEqual("move -1 新行号", up.lineIndex, 0);
  assertEqual("move -1 树结构", treeOf(up.body), [
    { text: "B", children: [{ text: "B1", children: [] }] },
    {
      text: "A",
      children: [{ text: "A1", children: [] }, { text: "A2", children: [] }],
    },
  ]);

  // 5.9 同级换位：下移与后一个兄弟换位（含子树整体搬移）
  const down = moveOutlineNode(body, 0, 1);
  assertEqual(
    "move +1 换位",
    down.body,
    ["- B", "  - B1", "- A", "  - A1", "  - A2"].join("\n"),
  );
  assertEqual("move +1 新行号", down.lineIndex, 2);

  // 5.10 换位边界：无前 / 后兄弟时原样返回
  assertEqual("move 边界上移", moveOutlineNode(body, 0, -1), { body, lineIndex: null });
  assertEqual("move 边界下移", moveOutlineNode(body, 4, 1), { body, lineIndex: null });
  assertEqual(
    "兄弟间隙（空行）在换位后保留",
    moveOutlineNode("- A\n\n- B\n  - B1", 0, 1).body,
    ["- B", "  - B1", "", "- A"].join("\n"),
  );

  // 5.11 重挂父级：整棵子树搬移并整体平移到目标子级缩进
  const rep = reparentOutlineNode(body, 3, 0); // - B 挂到 - A 下
  assertEqual(
    "reparent 子树搬移缩进平移",
    rep.body,
    ["- A", "  - A1", "  - A2", "  - B", "    - B1"].join("\n"),
  );
  assertEqual("reparent 新行号", rep.lineIndex, 3);
  assertEqual("reparent 树结构", treeOf(rep.body), [
    {
      text: "A",
      children: [
        { text: "A1", children: [] },
        { text: "A2", children: [] },
        { text: "B", children: [{ text: "B1", children: [] }] },
      ],
    },
  ]);

  // 5.12 重挂父级非法目标：自身 / 自身子树内原样返回
  assertEqual("reparent 挂到自己", reparentOutlineNode(body, 0, 0), { body, lineIndex: null });
  assertEqual("reparent 挂到自身子树", reparentOutlineNode(body, 0, 1), { body, lineIndex: null });
  assert("canReparent 拒绝自身子树", canReparentOutline(body, 0, 1) === false);
  assert("canReparent 允许跨分支", canReparentOutline(body, 0, 3) === true);

  // 5.13 重挂到标题目标：列表子树插在标题行后（挂为标题直接子级）
  const repHeading = reparentOutlineNode("# 中心\n## 分支", 1, 0); // ## 分支 挂回 # 中心 下已是子级 → 移到子级末尾
  assertEqual(
    "reparent 标题到标题父级",
    repHeading.body,
    ["# 中心", "## 分支"].join("\n"),
  );

  // 5.14 标题层级规则：同级标题不能挂为子级
  const hSame = "# A\n## B";
  assert("canReparent 同级标题拒绝", canReparentOutline(hSame, 0, 1) === false);
  assert("canReparent 深级标题允许", canReparentOutline(hSame, 1, 0) === true);

  // 5.15 混合缩进（Tab / 4 空格）下删除上提仍按列对齐（\t\t→\t 保持 4 列缩进）
  const mixedDel = deleteOutlineNode("- A\n    - B\n\t\t- C", 0);
  assertEqual(
    "混合缩进删除上提",
    mixedDel.body,
    ["- B", "\t- C"].join("\n"),
  );
  assertEqual("混合缩进删除树结构", treeOf(mixedDel.body), [
    { text: "B", children: [{ text: "C", children: [] }] },
  ]);

  // 5.16 无效行号原样返回
  assertEqual("sibling 无效行号", insertOutlineSibling(body, 99, "x"), { body, lineIndex: null });
  assertEqual("child 无效行号", insertOutlineChild(body, -1, "x"), { body, lineIndex: null });
  assertEqual("delete 无效行号", deleteOutlineNode(body, 99), { body, lineIndex: null });
}

// ---------------------------------------------------------------------------
// 结果汇总（失败时抛错使进程以非零码退出）
// ---------------------------------------------------------------------------

if (failures.length > 0) {
  const message = `outline 单测失败 ${failures.length} / ${passed + failures.length} 项：\n${failures
    .map((item) => `  - ${item}`)
    .join("\n")}`;
  console.error(message);
  throw new Error(message);
}
console.log(`outline 单测全部通过（${passed} 项断言）`);
