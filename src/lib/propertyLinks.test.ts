import type { InlineLink } from "./markdown";
import { splitPropertyLinks } from "./propertyLinks";

function assertParts(value: string, expected: (string | InlineLink)[]): void {
  const actual = splitPropertyLinks(value);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`属性链接解析失败：${value}\n实际结果：${JSON.stringify(actual)}`);
  }
}

const noteId = "11111111-2222-4333-8444-555555555555";
const resourceId = "0f0e0d0c-0b0a-4938-8273-6f6e65000001";
const url = "https://example.test/Reference_(2026)?view=full";

assertParts(`来源：${url}，另见 [原文](./${noteId}.md)\nresource://${resourceId.toUpperCase()}`, [
  "来源：",
  { type: "link", label: url, href: url },
  "，另见 ",
  { type: "noteLink", label: "原文", noteId },
  "\n",
  { type: "resourceLink", label: `resource://${resourceId.toUpperCase()}`, resourceId },
]);

assertParts("https://example.test/notice!", [
  { type: "link", label: "https://example.test/notice!", href: "https://example.test/notice!" },
]);

const unsupported = "原文 [链接](javascript:open) 和 file:///note.md、resource://missing";
assertParts(unsupported, [unsupported]);
assertParts("", []);
