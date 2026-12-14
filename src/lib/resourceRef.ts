import type { ResourceItem } from "./types";

/**
 * 生成资料引用的 Markdown 片段：图片分类用 `![]` 内嵌，其余用 `[]` 链接。
 * 拖入文件入库后按此规则插入到笔记光标处。
 */
export function resourceReferenceMarkdown(
  resource: Pick<ResourceItem, "id" | "name" | "category">,
): string {
  const imageMarker = resource.category === "image" ? "!" : "";
  return `${imageMarker}[${resource.name}](resource://${resource.id})`;
}
