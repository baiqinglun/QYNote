import { resourceReferenceMarkdown } from "./resourceRef";

const base = { id: "0f0e0d0c-0b0a-4938-8273-6f6e65000001", name: "论文.pdf" };

// 普通资料 → 链接引用
if (
  resourceReferenceMarkdown({ ...base, category: "document" }) !==
  `[论文.pdf](resource://${base.id})`
) {
  throw new Error("非图片资料应生成 [] 链接引用");
}

// 图片资料 → 内嵌图片引用
if (
  resourceReferenceMarkdown({ ...base, name: "图表.png", category: "image" }) !==
  `![图表.png](resource://${base.id})`
) {
  throw new Error("图片资料应生成 ![] 内嵌引用");
}

// 其他分类（音频/视频/存档/网页）都按链接处理
for (const category of ["audio", "video", "archive", "other", "web"] as const) {
  if (
    resourceReferenceMarkdown({ ...base, category }) !==
    `[论文.pdf](resource://${base.id})`
  ) {
    throw new Error(`${category} 分类应生成链接引用`);
  }
}

console.log("资料引用 Markdown 生成测试通过");
