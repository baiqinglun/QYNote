// pdf.js 懒加载封装（design.md §3.1）：
// - pdfjs-dist 整体走动态 import，不进主 chunk（主包体积约束）；
// - worker 以 Vite `?url` 静态资源方式配置（不依赖 CDN）；
// - PDFDocumentProxy 按资源 id 做模块级缓存（Map 保序，容量上限 8，近似 LRU）；
// - pageRectFromSelection / selectionName 为纯函数（无 DOM 依赖），便于后续补测。

import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { ResourceItem } from "./types";

export type { PageViewport, PDFDocumentProxy, RenderTask } from "pdfjs-dist";

/** 单次 PDF 截图入库结果（弹层展示 + 插入笔记所需信息） */
export interface PdfCaptureResult {
  resource: ResourceItem;
  /** 截图缩略预览（data:image/png;base64,…） */
  thumbnailDataUrl: string;
  /** 截图来源页码（1 起） */
  page: number;
}

type PdfjsModule = typeof import("pdfjs-dist");

let pdfjsModulePromise: Promise<PdfjsModule> | null = null;

async function getPdfjs(): Promise<PdfjsModule> {
  if (pdfjsModulePromise === null) {
    pdfjsModulePromise = import("pdfjs-dist").then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      return pdfjs;
    });
  }
  return pdfjsModulePromise;
}

/** Extract a PDF's text layer for AI attachments; scanned pages require OCR. */
export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await getPdfjs();
  const doc = await pdfjs.getDocument({ data: bytes }).promise;
  try {
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = content.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
      if (text) pages.push(`第 ${pageNumber} 页：\n${text}`);
    }
    if (!pages.length) throw new Error("PDF 没有可提取的文字，扫描件请先进行 OCR");
    return pages.join("\n\n");
  } finally { await doc.destroy(); }
}

/** 文档缓存容量上限：超过按最早插入顺序销毁清理 */
const DOC_CACHE_LIMIT = 8;

interface DocCacheEntry {
  doc: PDFDocumentProxy;
  src: string;
}

const docCache = new Map<string, DocCacheEntry>();

function evictOldestDoc(): void {
  const oldestKey = docCache.keys().next().value;
  if (oldestKey === undefined) {
    return;
  }
  const entry = docCache.get(oldestKey);
  docCache.delete(oldestKey);
  if (entry) {
    void entry.doc.destroy().catch(() => {
      // 销毁失败可忽略：条目已移出缓存
    });
  }
}

/**
 * 按资源 id 加载（并缓存）PDF 文档。
 * - 同一 id 且 src 未变：直接复用缓存（blob URL 每次打开会重建，按 src 比对决定是否重建）；
 * - 加载失败不写入缓存，错误抛给调用方。
 */
export async function loadPdfDocument(
  resourceId: string,
  src: string,
): Promise<PDFDocumentProxy> {
  const cached = docCache.get(resourceId);
  if (cached && cached.src === src) {
    // 触达即刷新插入顺序（Map 保序，近似 LRU）
    docCache.delete(resourceId);
    docCache.set(resourceId, cached);
    return cached.doc;
  }
  if (cached) {
    void cached.doc.destroy().catch(() => {
      // 同上
    });
    docCache.delete(resourceId);
  }

  const pdfjs = await getPdfjs();
  const response = await fetch(src);
  if (!response.ok) {
    throw new Error(`读取 PDF 失败（HTTP ${response.status}）`);
  }
  const data = new Uint8Array(await response.arrayBuffer());
  const doc = await pdfjs.getDocument({ data }).promise;

  docCache.set(resourceId, { doc, src });
  while (docCache.size > DOC_CACHE_LIMIT) {
    evictOldestDoc();
  }
  return doc;
}

/** 屏幕像素矩形（截图框选结果，client 坐标系） */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 画布在屏幕上的位置与尺寸（getBoundingClientRect 的结构子集） */
export interface CanvasClientRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 导出画布上的像素裁剪矩形（原点左上） */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** pdf.js viewport 的最小结构（兼容 PageViewport，便于纯函数测试） */
export interface ViewportMetrics {
  width: number;
  height: number;
  scale: number;
}

/**
 * 将屏幕像素选区换算为导出尺度（exportScale）viewport 像素系的裁剪矩形。
 * 返回值可直接用于 drawImage 源区域：先映射回 scale=1 页面坐标并裁到页面边界，再乘 exportScale。
 */
export function pageRectFromSelection(
  screenRect: ScreenRect,
  canvasRect: CanvasClientRect,
  viewport: ViewportMetrics,
  exportScale = 2,
): PixelRect {
  if (
    canvasRect.width <= 0 ||
    canvasRect.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    viewport.scale <= 0 ||
    screenRect.width <= 0 ||
    screenRect.height <= 0
  ) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  const cssToViewport = viewport.width / canvasRect.width;
  const toPage = cssToViewport / viewport.scale;
  const pageX = (screenRect.x - canvasRect.left) * toPage;
  const pageY = (screenRect.y - canvasRect.top) * toPage;
  const pageWidth = screenRect.width * toPage;
  const pageHeight = screenRect.height * toPage;

  const pageMaxX = viewport.width / viewport.scale;
  const pageMaxY = viewport.height / viewport.scale;
  const x0 = Math.max(0, pageX);
  const y0 = Math.max(0, pageY);
  const x1 = Math.min(pageMaxX, pageX + pageWidth);
  const y1 = Math.min(pageMaxY, pageY + pageHeight);

  return {
    x: x0 * exportScale,
    y: y0 * exportScale,
    width: Math.max(0, x1 - x0) * exportScale,
    height: Math.max(0, y1 - y0) * exportScale,
  };
}

/** 截图默认导出倍率（D3：2 倍渲染，清晰度优先） */
export const PDF_CAPTURE_EXPORT_SCALE = 2;

/**
 * 离屏按 exportScale 渲染整页，再按 cropRect（exportScale 尺度像素，见 pageRectFromSelection）
 * 裁剪导出 PNG，返回 base64（不含 data URL 前缀）。
 */
export async function cropPageSelectionToPng(
  doc: PDFDocumentProxy,
  pageNumber: number,
  cropRect: PixelRect,
  exportScale = PDF_CAPTURE_EXPORT_SCALE,
): Promise<string> {
  if (cropRect.width < 1 || cropRect.height < 1) {
    throw new Error("选区过小，无法导出截图");
  }
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: exportScale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("无法创建离屏画布上下文");
  }
  // PDF 页面默认透明背景，先铺白底避免导出后透明区域变黑
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  try {
    const renderTask = page.render({ canvasContext: context, viewport });
    await renderTask.promise;
  } finally {
    page.cleanup();
  }

  const cropCanvas = document.createElement("canvas");
  cropCanvas.width = Math.max(1, Math.round(cropRect.width));
  cropCanvas.height = Math.max(1, Math.round(cropRect.height));
  const cropContext = cropCanvas.getContext("2d");
  if (!cropContext) {
    throw new Error("无法创建裁剪画布上下文");
  }
  cropContext.drawImage(
    canvas,
    cropRect.x,
    cropRect.y,
    cropRect.width,
    cropRect.height,
    0,
    0,
    cropCanvas.width,
    cropCanvas.height,
  );

  const blob = await new Promise<Blob | null>((resolve) => {
    cropCanvas.toBlob((result) => resolve(result), "image/png");
  });
  if (!blob) {
    throw new Error("导出 PNG 失败");
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("导出 PNG 编码失败"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("导出 PNG 编码失败"));
    reader.readAsDataURL(blob);
  });
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex === -1) {
    throw new Error("导出 PNG 编码异常");
  }
  return dataUrl.slice(commaIndex + 1);
}

/** 去掉资源名最后一个扩展名（`.hidden` 类首位点视为无扩展名） */
function stripExtension(name: string): string {
  const trimmed = name.trim();
  const dotIndex = trimmed.lastIndexOf(".");
  if (dotIndex <= 0) {
    return trimmed;
  }
  return trimmed.slice(0, dotIndex);
}

/**
 * 截图入库命名（D4）：`<PDF资源名去扩展名>-p<页码>.png`，
 * 与 existingNames（资料库现有文件名）冲突时自动追加 `-2`、`-3` 序号（大小写不敏感判重）。
 */
export function selectionName(
  pdfResourceName: string,
  page: number,
  existingNames: Iterable<string>,
): string {
  const taken = new Set<string>();
  for (const name of existingNames) {
    taken.add(name.trim().toLowerCase());
  }
  const candidateBase = `${stripExtension(pdfResourceName)}-p${page}`;
  if (!taken.has(`${candidateBase}.png`.toLowerCase())) {
    return `${candidateBase}.png`;
  }
  let suffix = 2;
  while (suffix < 1000) {
    const candidate = `${candidateBase}-${suffix}.png`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
    suffix += 1;
  }
  return `${candidateBase}-${Date.now()}.png`;
}
