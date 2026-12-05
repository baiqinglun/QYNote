// markdown 纯函数断言脚本（esbuild + node 直接运行，tsc --noEmit 一并检查）。
//
// 运行（仓库根目录）：
//   .\node_modules\.bin\esbuild.cmd src/lib/markdown.test.ts --bundle --format=esm --platform=node --outfile=.tmp-markdown-test.mjs && node .tmp-markdown-test.mjs

import { extractHeadings, parseInline } from "./markdown";

let passed = 0;
const failures: string[] = [];

function assert(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(detail === "" ? label : `${label}（${detail}）`);
  }
}

const RES_ID = "0f0e0d0c-0b0a-4938-8273-6f6e65000001";
const RES_ID_UPPER = "0F0E0D0C-0B0A-4938-8273-6F6E65000001";
const NOTE_ID = "11111111-2222-4333-8444-555555555555";

// 1. 解析普通资料库链接与图片嵌入（含尺寸修饰与大小写兼容）
{
  const nodes = parseInline(
    `[论文.pdf](resource://${RES_ID_UPPER}) 与 ![架构图|480x320](RESOURCE://${RES_ID}) 及 [笔记](./${NOTE_ID}.md)`,
  );
  assert("识别 resourceLink 节点", nodes[0]?.type === "resourceLink");
  if (nodes[0]?.type === "resourceLink") {
    assert("resourceLink label 正确", nodes[0].label === "论文.pdf");
    assert("resourceLink uuid 转小写", nodes[0].resourceId === RES_ID);
  }

  assert("识别 resourceImage 节点", nodes[2]?.type === "resourceImage");
  if (nodes[2]?.type === "resourceImage") {
    assert("resourceImage alt 正确", nodes[2].alt === "架构图");
    assert("resourceImage uuid 转小写", nodes[2].resourceId === RES_ID);
    assert("resourceImage 宽度正确", nodes[2].width === 480);
    assert("resourceImage 高度正确", nodes[2].height === 320);
  }

  assert("同句内保留 noteLink", nodes[4]?.type === "noteLink");
  if (nodes[4]?.type === "noteLink") {
    assert("noteLink id 正确", nodes[4].noteId === NOTE_ID);
  }
}

// 2. 非法 UUID 的 resource:// 链接不会被识别为 resourceLink/resourceImage
{
  const nodes = parseInline("[坏](resource://not-a-uuid) ![坏图](resource://123)");
  assert(
    "非法 resource UUID 不识别为资料引用",
    !nodes.some((n) => n.type === "resourceLink" || n.type === "resourceImage"),
  );
}

// 3. extractHeadings 对含资料引用的标题正确抽取纯文本
{
  const headings = extractHeadings(`# 参考 [说明书](resource://${RES_ID})`);
  assert("含资料引用的标题数量为 1", headings.length === 1);
  assert("含资料引用的标题纯文本正确", headings[0]?.text === "参考 说明书");
}

if (failures.length > 0) {
  console.error(`markdown 单测失败（${failures.length} 项）：\n- ${failures.join("\n- ")}`);
  throw new Error("markdown tests failed");
}

console.log(`markdown 单测全部通过（${passed} 项断言）`);
