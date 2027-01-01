// 笔记类型、状态与界面视图常量：单一来源，避免多处硬编码漂移。

import type { NoteKind, NoteStatus, ResourceCategory } from "./types";

/** 笔记类型显示名 */
export const KIND_LABELS: Record<NoteKind, string> = {
  card: "卡片",
  long: "长笔记",
  table: "表格",
};

/** 笔记类型选项（键顺序：card、long） */
export const KIND_OPTIONS: { value: NoteKind; label: string }[] = (
  Object.keys(KIND_LABELS) as NoteKind[]
).map((value) => ({ value, label: KIND_LABELS[value] }));

/** 笔记状态显示名 */
export const STATUS_LABELS: Record<NoteStatus, string> = {
  draft: "草稿",
  archived: "已归档",
};

/** 笔记状态选项 */
export const STATUS_OPTIONS: { value: NoteStatus; label: string }[] = (
  Object.keys(STATUS_LABELS) as NoteStatus[]
).map((value) => ({ value, label: STATUS_LABELS[value] }));

/** 全库统一内容类别：卡片、长笔记、表格、画布、流程图、手绘、DrawIO */
export type ContentCategory = NoteKind | "canvas" | "flowchart" | "sketch" | "drawio";

export const CATEGORY_LABELS: Record<ContentCategory, string> = {
  ...KIND_LABELS,
  canvas: "画布",
  flowchart: "流程图",
  sketch: "手绘",
  drawio: "DrawIO",
};

export const CATEGORY_OPTIONS: { value: ContentCategory; label: string }[] = (
  ["card", "long", "table", "canvas", "flowchart", "sketch", "drawio"] as ContentCategory[]
).map((value) => ({ value, label: CATEGORY_LABELS[value] }));

export type KindFilter = "all" | ContentCategory;
export type StatusFilter = "all" | NoteStatus;
export type SortOrder = "updatedDesc" | "createdDesc" | "titleAsc";

/**
 * 编辑器视图模式（三期 D7 模式简化）：编辑（实时渲染）↔ 预览两态。
 * 旧版三分栏的 "split" 已移除；localStorage 中遗留的历史值由消费侧归一化。
 */
export type EditorMode = "edit" | "preview";

export const SORT_OPTIONS: { value: SortOrder; label: string }[] = [
  { value: "updatedDesc", label: "最近更新" },
  { value: "createdDesc", label: "最近创建" },
  { value: "titleAsc", label: "按标题" },
];

export const EDITOR_MODE_OPTIONS: { value: EditorMode; label: string }[] = [
  { value: "edit", label: "编辑" },
  { value: "preview", label: "预览" },
];

export type WorkspaceSection =
  | "notes"
  | "canvas"
  | "resources"
  | "templates"
  | "tags"
  | "pipelines"
  | "flowcharts"
  | "sketches"
  | "drawio"
  | "diary"
  | "todos"
  | "review";

/** 流程图工作视图双模式（流程图渲染 / 大纲树编辑，同源数据） */
export type FlowchartMode = "diagram" | "outline";

export const FLOWCHART_MODE_OPTIONS: { value: FlowchartMode; label: string }[] = [
  { value: "outline", label: "大纲" },
  { value: "diagram", label: "视图" },
];

/** 设置弹窗分区标识（左导航项，与 SettingsDialog 分区组件一一对应） */
export type SettingsSection =
  | "appearance"
  | "editor"
  | "folders"
  | "sync"
  | "protection"
  | "ai"
  | "integrations"
  | "mcp"
  | "shortcuts";

export type GridDensity = "comfortable" | "compact";
export type ResourceViewMode = "grid" | "list";
export type ResourceCategoryFilter = "all" | ResourceCategory;
export type ResourceSortOrder = "updatedDesc" | "nameAsc" | "sizeDesc";

export const RESOURCE_CATEGORY_LABELS: Record<ResourceCategory, string> = {
  document: "文档",
  image: "图片",
  audio: "音频",
  video: "视频",
  archive: "压缩包",
  other: "其他",
  web: "网页",
};

export const RESOURCE_CATEGORY_OPTIONS: { value: ResourceCategory; label: string }[] = (
  Object.keys(RESOURCE_CATEGORY_LABELS) as ResourceCategory[]
).map((value) => ({ value, label: RESOURCE_CATEGORY_LABELS[value] }));

export const RESOURCE_SORT_OPTIONS: { value: ResourceSortOrder; label: string }[] = [
  { value: "updatedDesc", label: "最近添加" },
  { value: "nameAsc", label: "按名称" },
  { value: "sizeDesc", label: "按大小" },
];
