// noteFilters 纯函数断言脚本（esbuild + node 直接运行，tsc --noEmit 一并检查）。
//
// 运行（仓库根目录）：
//   .\node_modules\.bin\esbuild.cmd src/lib/noteFilters.test.ts --bundle --format=esm --platform=node --outfile=.tmp-notefilters-test.mjs && node .tmp-notefilters-test.mjs

import {
  buildRulesFromQuickFilters,
  describeFilterRule,
  matchesFilterRule,
  matchesSavedFilter,
  normalizeSavedFilters,
  type FilterRule,
} from "./noteFilters";
import type { NoteGridItem } from "./types";

let passed = 0;
const failures: string[] = [];

function assert(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(detail === "" ? label : `${label}（${detail}）`);
  }
}

const NOW_MS = new Date(2026, 11, 1, 12, 0, 0, 0).getTime();

const cardNote: NoteGridItem = {
  id: "n1",
  kind: "card",
  title: "Deep Learning Paper",
  status: "draft",
  saveVersion: 1,
  createdAt: new Date(2026, 10, 29, 10, 0, 0).toISOString(), // 2 天前
  updatedAt: new Date(2026, 11, 1, 9, 0, 0).toISOString(), // 当天
  excerpt: "Transformer attention mechanism summary",
  tags: ["AI", "文献"],
  properties: [],
};

const longEmptyNote: NoteGridItem = {
  id: "n2",
  kind: "long",
  title: "会议纪要",
  status: "archived",
  saveVersion: 2,
  createdAt: new Date(2026, 9, 1, 10, 0, 0).toISOString(), // ~61 天前
  updatedAt: new Date(2026, 10, 1, 10, 0, 0).toISOString(), // 30 天前
  excerpt: "   ",
  tags: [],
  properties: [],
};

// 1. 类型 / 状态
assert(
  "kind is 命中",
  matchesFilterRule(cardNote, { id: "r1", field: "kind", operator: "is", value: "card" }, NOW_MS),
);
assert(
  "kind isNot 排除",
  !matchesFilterRule(cardNote, { id: "r2", field: "kind", operator: "isNot", value: "card" }, NOW_MS),
);
assert(
  "status is 命中",
  matchesFilterRule(longEmptyNote, { id: "r3", field: "status", operator: "is", value: "archived" }, NOW_MS),
);
assert(
  "status isNot 命中",
  matchesFilterRule(cardNote, { id: "r4", field: "status", operator: "isNot", value: "archived" }, NOW_MS),
);

// 2. 标签
assert(
  "tag contains 大小写不敏感",
  matchesFilterRule(cardNote, { id: "r5", field: "tag", operator: "contains", value: "ai" }, NOW_MS),
);
assert(
  "tag notContains 排除",
  !matchesFilterRule(cardNote, { id: "r6", field: "tag", operator: "notContains", value: "文献" }, NOW_MS),
);
assert(
  "tag isEmpty 对无标签笔记为 true",
  matchesFilterRule(longEmptyNote, { id: "r7", field: "tag", operator: "isEmpty", value: "" }, NOW_MS),
);
assert(
  "tag isNotEmpty 对有标签笔记为 true",
  matchesFilterRule(cardNote, { id: "r8", field: "tag", operator: "isNotEmpty", value: "" }, NOW_MS),
);

// 3. 标题 / 正文
assert(
  "title contains 大小写不敏感",
  matchesFilterRule(cardNote, { id: "r9", field: "title", operator: "contains", value: "learning" }, NOW_MS),
);
assert(
  "title equals 精确匹配",
  matchesFilterRule(cardNote, { id: "r10", field: "title", operator: "equals", value: "deep learning paper" }, NOW_MS),
);
assert(
  "title notContains",
  matchesFilterRule(longEmptyNote, { id: "r11", field: "title", operator: "notContains", value: "论文" }, NOW_MS),
);
assert(
  "content isEmpty 忽略纯空白",
  matchesFilterRule(longEmptyNote, { id: "r12", field: "content", operator: "isEmpty", value: "" }, NOW_MS),
);
assert(
  "content isNotEmpty",
  matchesFilterRule(cardNote, { id: "r13", field: "content", operator: "isNotEmpty", value: "" }, NOW_MS),
);
assert(
  "content contains",
  matchesFilterRule(cardNote, { id: "r14", field: "content", operator: "contains", value: "transformer" }, NOW_MS),
);

// 4. 创建时间 / 更新时间
assert(
  "createdAt withinDays=7 命中 2 天前笔记",
  matchesFilterRule(cardNote, { id: "r15", field: "createdAt", operator: "withinDays", value: "7" }, NOW_MS),
);
assert(
  "createdAt withinDays=7 不命中 61 天前笔记",
  !matchesFilterRule(longEmptyNote, { id: "r16", field: "createdAt", operator: "withinDays", value: "7" }, NOW_MS),
);
assert(
  "updatedAt after 命中当天",
  matchesFilterRule(cardNote, { id: "r17", field: "updatedAt", operator: "after", value: "2026-12-01" }, NOW_MS),
);
assert(
  "updatedAt before 命中过去日期",
  matchesFilterRule(longEmptyNote, { id: "r18", field: "updatedAt", operator: "before", value: "2026-11-05" }, NOW_MS),
);
assert(
  "空搜索词默认放行",
  matchesFilterRule(cardNote, { id: "r19", field: "title", operator: "contains", value: "   " }, NOW_MS),
);
assert(
  "无效天数值默认放行",
  matchesFilterRule(cardNote, { id: "r20", field: "createdAt", operator: "withinDays", value: "abc" }, NOW_MS),
);

// 5. all / any 组合模式与空规则
const rules: FilterRule[] = [
  { id: "c1", field: "kind", operator: "is", value: "card" },
  { id: "c2", field: "status", operator: "is", value: "archived" },
];
assert(
  "all 模式需全部满足",
  !matchesSavedFilter(cardNote, { matchMode: "all", rules }, NOW_MS),
);
assert(
  "any 模式满足任一即可",
  matchesSavedFilter(cardNote, { matchMode: "any", rules }, NOW_MS),
);
assert(
  "空规则集合返回 true",
  matchesSavedFilter(longEmptyNote, { matchMode: "all", rules: [] }, NOW_MS),
);

// 6. 描述文案 / 规范化 / 快速筛选种子
assert(
  "describeFilterRule 输出类型文案",
  describeFilterRule({ id: "d1", field: "kind", operator: "is", value: "card" }) === "类型 是 卡片",
);
assert(
  "describeFilterRule 支持画布类型文案",
  describeFilterRule({ id: "d1b", field: "kind", operator: "is", value: "canvas" }) ===
    "类型 是 画布",
);
assert(
  "matchesFilterRule 支持流程图类型与标签",
  matchesFilterRule(
    {
      kind: "flowchart",
      status: "archived",
      tags: ["架构"],
      title: "系统架构图",
      excerpt: "",
      createdAt: "2026-11-30T12:00:00.000Z",
      updatedAt: "2026-11-30T12:00:00.000Z",
    },
    { id: "rf", field: "kind", operator: "is", value: "flowchart" },
    NOW_MS,
  ),
);
assert(
  "describeFilterRule 输出时间文案",
  describeFilterRule({ id: "d2", field: "updatedAt", operator: "withinDays", value: "14" }) ===
    "更新时间 最近 14 天内",
);

const normalized = normalizeSavedFilters([
  null,
  {
    id: "f1",
    name: " 未归档文献 ",
    matchMode: "any",
    rules: [
      { id: "r1", field: "tag", operator: "contains", value: "文献" },
      { id: "r2", field: "invalid-field", operator: "bogus", value: "x" },
    ],
  },
  { id: "f1", name: "重复ID跳过", matchMode: "all", rules: [] },
]);
assert("normalizeSavedFilters 去重并过滤非法项", normalized.length === 1);
assert("normalizeSavedFilters trim 名称", normalized[0]!.name === "未归档文献");
assert("normalizeSavedFilters 非法字段回退 kind", normalized[0]!.rules[1]!.field === "kind");

const seeded = buildRulesFromQuickFilters({
  kindFilter: "long",
  statusFilter: "draft",
  selectedTag: "科研",
  searchQuery: "方法",
});
assert("buildRulesFromQuickFilters 生成 4 条规则", seeded.length === 4);
assert("seed 第一条为 kind", seeded[0]!.field === "kind" && seeded[0]!.value === "long");
assert("seed 第四条为 title", seeded[3]!.field === "title" && seeded[3]!.value === "方法");

if (failures.length > 0) {
  const message = `noteFilters 单测失败 ${failures.length} / ${passed + failures.length} 项：\n${failures
    .map((item) => `  - ${item}`)
    .join("\n")}`;
  console.error(message);
  throw new Error(message);
}
console.log(`noteFilters 单测全部通过（${passed} 项断言）`);
