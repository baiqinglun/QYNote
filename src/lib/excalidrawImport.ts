// .excalidraw 场景文件导入校验（纯函数，无 React 依赖）：
// PRD R1「导入即新建」——读取文件文本 → 结构预检 → 透传场景字段。
// 校验语义与后端 sketches_save 侧一致（顶层必须是 JSON 对象且 elements 为数组）；
// 前端预检是为了给出文件名相关的明确报错、绝不产生半成品 sketch 文件。
// 映射结论（任务 research Q6）：elements / appState.viewBackgroundColor / files
// 三字段直接透传为项目存储字段，appState 其余键（scroll/zoom 等）自然丢弃。

import type { BinaryFiles } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";

/** QYNote 手绘默认画布背景色（与 useSketches SKETCH_DEFAULT_BACKGROUND 保持一致） */
const DEFAULT_BACKGROUND = "#ffffff";

/** 导入提取的场景（形状与 useSketches SketchScene 同构，直接进 composeSketchJson） */
export interface ExcalidrawImportScene {
  elements: readonly OrderedExcalidrawElement[];
  viewBackgroundColor: string;
  files: BinaryFiles;
}

export type ExcalidrawImportResult =
  | { ok: true; scene: ExcalidrawImportScene }
  | { ok: false; message: string };

/**
 * 解析 .excalidraw 文件文本：合法场景返回透传字段，否则返回明确错误信息。
 * 校验失败绝不返回部分可用数据（调用方直接走 notice，不落盘）。
 */
export function parseExcalidrawImport(text: string): ExcalidrawImportResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: "文件不是有效的 JSON 文本" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "文件顶层不是 JSON 对象，不是有效的 excalidraw 场景" };
  }
  const record = raw as {
    elements?: unknown;
    appState?: { viewBackgroundColor?: unknown } | null;
    files?: unknown;
  };
  if (!Array.isArray(record.elements)) {
    return { ok: false, message: "文件缺少 elements 数组，不是有效的 excalidraw 场景" };
  }
  return {
    ok: true,
    scene: {
      elements: record.elements as OrderedExcalidrawElement[],
      viewBackgroundColor:
        typeof record.appState?.viewBackgroundColor === "string"
          ? record.appState.viewBackgroundColor
          : DEFAULT_BACKGROUND,
      files:
        record.files !== null && typeof record.files === "object"
          ? (record.files as BinaryFiles)
          : {},
    },
  };
}

/** 文件名（含扩展名）→ 新建手绘标题：去 .excalidraw 扩展名，空回退默认名 */
export function titleFromExcalidrawFileName(fileName: string): string {
  const withoutExt = fileName.endsWith(".excalidraw")
    ? fileName.slice(0, -".excalidraw".length)
    : fileName;
  const trimmed = withoutExt.trim();
  return trimmed !== "" ? trimmed : "导入手绘";
}
