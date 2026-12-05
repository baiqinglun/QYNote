// latexHints 纯函数断言脚本（esbuild + node 直接运行，tsc --noEmit 一并检查）。
//
// 运行（仓库根目录）：
//   .\node_modules\.bin\esbuild.cmd src/lib/latexHints.test.ts --bundle --format=esm --platform=node --outfile=.tmp-latexhints-test.mjs && node .tmp-latexhints-test.mjs

import { detectLatexHintContext, filterLatexHints } from "./latexHints";

let passed = 0;
const failures: string[] = [];

function assert(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(detail === "" ? label : `${label}（${detail}）`);
  }
}

// 1. 行内公式与命令前缀检测
{
  const text = "面积为 $\\fr$";
  const cursor = text.indexOf("\\fr") + 3;
  const ctx = detectLatexHintContext(text, cursor);
  assert("识别为行内公式", ctx?.mode === "inline");
  assert("提取行内公式前缀 fr", ctx?.query === "fr");
  assert("标记存在反斜杠触发", ctx?.hasSlashPrefix === true);
  assert("替换区间覆盖 \\fr", text.slice(ctx?.replaceStart, ctx?.replaceEnd) === "\\fr");
}

// 2. 闭合行内公式之外返回 null
{
  const text = "公式 $a+b$ 后面是普通正文";
  const ctxOutside = detectLatexHintContext(text, text.length);
  assert("闭合公式后的普通正文不触发提示", ctxOutside === null);
}

// 3. 转义 \$ 与围栏代码块内忽略
{
  const escaped = "价格 \\$100 中的 \\al";
  assert("转义美元符不触发提示", detectLatexHintContext(escaped, escaped.length) === null);

  const fenced = "```tex\n$\\frac{1}{2}$\n```";
  const inFenceCursor = fenced.indexOf("\\frac") + 3;
  assert("代码块内不触发公式提示", detectLatexHintContext(fenced, inFenceCursor) === null);
}

// 4. 块级行间公式检测与多行公式文本提取
{
  const text = "推导：\n$$\n\\sum_{i=1}^{n} i = \\fr\n$$\n结尾";
  const cursor = text.indexOf("\\fr") + 3;
  const ctx = detectLatexHintContext(text, cursor);
  assert("识别为块级公式", ctx?.mode === "block");
  assert("提取块级命令前缀 fr", ctx?.query === "fr");
  assert("提取完整块级公式内容", ctx?.formulaTex.includes("\\sum_{i=1}^{n}") === true);
  assert("块级公式结束后返回 null", detectLatexHintContext(text, text.length) === null);
}

// 5. 未闭合块公式不跨空行蔓延
{
  const text = "$$\nx+y\n\n普通段落 \\al";
  assert("未闭合块公式遇到空行后失效", detectLatexHintContext(text, text.length) === null);
}

// 6. filterLatexHints 精确/前缀/中文关键词排序
{
  const frList = filterLatexHints("fr", 5);
  assert("前缀 fr 首选 frac", frList[0]?.command === "frac");

  const cnList = filterLatexHints("分式", 5);
  assert("中文关键词“分式”命中 frac", cnList.some((item) => item.command === "frac"));

  const sumList = filterLatexHints("sum", 5);
  assert("精确匹配 sum 排第一", sumList[0]?.command === "sum");
}

if (failures.length > 0) {
  console.error(`latexHints 单测失败（${failures.length} 项）：\n- ${failures.join("\n- ")}`);
  throw new Error("latexHints tests failed");
}

console.log(`latexHints 单测全部通过（${passed} 项断言）`);
