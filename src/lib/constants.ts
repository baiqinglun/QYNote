// 笔记类型的显示常量：单一来源，NoteList（过滤 tab / 列表徽标）与
// NoteEditor（类型下拉）共用，避免两处硬编码漂移（spec shared/code-quality.md
// 「避免重复定义」）。

import type { NoteKind } from "./types";

/** 类型显示名 */
export const KIND_LABELS: Record<NoteKind, string> = {
  card: "卡片",
  long: "长笔记",
};

/** 类型下拉选项（由 KIND_LABELS 派生，键顺序即 card、long） */
export const KIND_OPTIONS: { value: NoteKind; label: string }[] = (
  Object.keys(KIND_LABELS) as NoteKind[]
).map((value) => ({ value, label: KIND_LABELS[value] }));
