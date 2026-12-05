import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useAddResource } from "../hooks";
import {
  cropPageSelectionToPng,
  loadPdfDocument,
  pageRectFromSelection,
  PDF_CAPTURE_EXPORT_SCALE,
  selectionName,
  type PdfCaptureResult,
  type ScreenRect,
} from "../lib/pdfjs";
import type { ResourceItem } from "../lib/types";
import { ArrowLeftIcon, ArrowRightIcon, SpinnerIcon } from "./Icons";
import { PdfPageView, type PdfPageRenderedInfo } from "./PdfPageView";

/** 最小选区保护：宽或高小于该值（屏幕像素）的框选被忽略（D2） */
const MIN_SELECTION_SIZE = 10;

interface ScreenshotModeProps {
  resourceId: string;
  /** PDF 资源名（用于截图命名） */
  resourceName: string;
  /** 已解析的 PDF 可访问 src（useResolvedPdfSrc 产物） */
  pdfSrc: string;
  /** 资料库现有文件名列表（判重命名序号） */
  existingNames: string[];
  onCaptureSaved: (result: PdfCaptureResult) => void;
  onExit: () => void;
}

interface DragStartSnapshot {
  clientX: number;
  clientY: number;
  overlayLeft: number;
  overlayTop: number;
}

function normalizeRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): ScreenRect {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

interface SelectionOverlayProps {
  disabled: boolean;
  selection: ScreenRect | null;
  draft: ScreenRect | null;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

/** 框选遮罩层：覆盖页面渲染区，拖拽出选区（半透明遮罩 + 边框） */
function SelectionOverlay({
  disabled,
  selection,
  draft,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
}: SelectionOverlayProps): JSX.Element {
  const active = draft ?? selection;
  return (
    <div
      aria-hidden="true"
      className={`absolute inset-0 overflow-hidden ${disabled ? "cursor-default" : "cursor-crosshair"}`}
      style={disabled ? { pointerEvents: "none" } : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      {active !== null && active.width > 0 && active.height > 0 ? (
        <div
          className="pointer-events-none absolute rounded-[2px] border border-accent bg-accent/10"
          style={{
            left: active.x,
            top: active.y,
            width: active.width,
            height: active.height,
            boxShadow: "0 0 0 100000px rgba(0, 0, 0, 0.28)",
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * PDF 截图模式（design.md §3.2）：pdf.js 单页视图 + 页码导航 / 适应宽度，
 * 拖拽框选 → 2x 离屏渲染裁剪 → PNG 入库（Image 分类），结果经 onCaptureSaved 上抛。
 */
export function ScreenshotMode({
  resourceId,
  resourceName,
  pdfSrc,
  existingNames,
  onCaptureSaved,
  onExit,
}: ScreenshotModeProps): JSX.Element {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [docError, setDocError] = useState<string | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [selection, setSelection] = useState<ScreenRect | null>(null);
  const [draft, setDraft] = useState<ScreenRect | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** 最近一次渲染完成的页信息（选区坐标换算依据；state 保证遮罩可用性随渲染联动） */
  const [renderedPage, setRenderedPage] = useState<{
    pageNumber: number;
    viewport: { width: number; height: number; scale: number };
  } | null>(null);

  const pageAreaRef = useRef<HTMLDivElement>(null);
  const dragStartRef = useRef<DragStartSnapshot | null>(null);
  const unmountedRef = useRef(false);
  const addMutation = useAddResource();

  useEffect(() => {
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  // 文档加载：src 变化（弹窗重开生成新 blob URL）时重建
  useEffect(() => {
    let cancelled = false;
    setDoc(null);
    setDocError(null);
    setPageNumber(1);
    setPageInput("1");
    setSelection(null);
    setDraft(null);
    setSaveError(null);
    setRenderedPage(null);
    void loadPdfDocument(resourceId, pdfSrc)
      .then((loaded) => {
        if (!cancelled) {
          setDoc(loaded);
        }
      })
      .catch((loadError: unknown) => {
        if (!cancelled) {
          setDocError(loadError instanceof Error ? loadError.message : "未知错误");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [resourceId, pdfSrc]);

  // Esc：有选区/拖拽时先清除，再按退出截图模式（捕获阶段拦截，避免连带关闭阅读弹窗）
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (dragStartRef.current !== null) {
        dragStartRef.current = null;
        setDraft(null);
        return;
      }
      if (selection !== null) {
        setSelection(null);
        return;
      }
      onExit();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [selection, onExit]);

  const numPages = doc?.numPages ?? 1;

  const gotoPage = useCallback(
    (target: number) => {
      const floored = Math.floor(target);
      const clamped = Math.min(Math.max(Number.isNaN(floored) ? 1 : floored, 1), numPages);
      setPageNumber(clamped);
    },
    [numPages],
  );

  useEffect(() => {
    setPageInput(String(pageNumber));
  }, [pageNumber]);

  const commitPageInput = () => {
    const parsed = Number.parseInt(pageInput, 10);
    if (Number.isNaN(parsed)) {
      setPageInput(String(pageNumber));
      return;
    }
    gotoPage(parsed);
  };

  const handlePageRendered = useCallback((info: PdfPageRenderedInfo) => {
    setRenderedPage({
      pageNumber: info.pageNumber,
      viewport: info.viewport,
    });
  }, []);

  /** 选区完成：屏幕 rect → 导出尺度裁剪 rect → 离屏渲染导出 PNG → 入库 */
  const completeCapture = useCallback(
    async (screenRect: ScreenRect) => {
      const rendered = renderedPage;
      const currentDoc = doc;
      if (!rendered || !currentDoc || isSaving) {
        return;
      }
      const canvas = pageAreaRef.current?.querySelector("canvas");
      if (!canvas) {
        return;
      }
      const canvasRect = canvas.getBoundingClientRect();
      const cropRect = pageRectFromSelection(
        screenRect,
        canvasRect,
        rendered.viewport,
        PDF_CAPTURE_EXPORT_SCALE,
      );
      setIsSaving(true);
      setSaveError(null);
      try {
        const base64 = await cropPageSelectionToPng(
          currentDoc,
          rendered.pageNumber,
          cropRect,
          PDF_CAPTURE_EXPORT_SCALE,
        );
        const name = selectionName(resourceName, rendered.pageNumber, existingNames);
        const resource: ResourceItem = await addMutation.mutateAsync({
          name,
          mimeType: "image/png",
          dataBase64: base64,
        });
        if (unmountedRef.current) {
          return;
        }
        setSelection(null);
        onCaptureSaved({
          resource,
          thumbnailDataUrl: `data:image/png;base64,${base64}`,
          page: rendered.pageNumber,
        });
      } catch (captureError) {
        if (!unmountedRef.current) {
          setSaveError(captureError instanceof Error ? captureError.message : "未知错误");
        }
      } finally {
        if (!unmountedRef.current) {
          setIsSaving(false);
        }
      }
    },
    [doc, renderedPage, isSaving, resourceName, existingNames, addMutation, onCaptureSaved],
  );

  const isSelectionReady = doc !== null && renderedPage !== null && !isSaving;

  const handleOverlayPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isSelectionReady || event.button !== 0) {
      return;
    }
    event.preventDefault();
    const overlayRect = event.currentTarget.getBoundingClientRect();
    dragStartRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      overlayLeft: overlayRect.left,
      overlayTop: overlayRect.top,
    };
    setSelection(null);
    setDraft({ x: event.clientX - overlayRect.left, y: event.clientY - overlayRect.top, width: 0, height: 0 });
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  };

  const handleOverlayPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) {
      return;
    }
    setDraft(
      normalizeRect(
        start.clientX - start.overlayLeft,
        start.clientY - start.overlayTop,
        event.clientX - start.overlayLeft,
        event.clientY - start.overlayTop,
      ),
    );
  };

  const handleOverlayPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    if (element.hasPointerCapture(event.pointerId)) {
      element.releasePointerCapture(event.pointerId);
    }
    const start = dragStartRef.current;
    if (!start) {
      return;
    }
    dragStartRef.current = null;
    setDraft(null);
    const rect = normalizeRect(
      start.clientX - start.overlayLeft,
      start.clientY - start.overlayTop,
      event.clientX - start.overlayLeft,
      event.clientY - start.overlayTop,
    );
    if (rect.width < MIN_SELECTION_SIZE || rect.height < MIN_SELECTION_SIZE) {
      return;
    }
    setSelection(rect);
    void completeCapture({
      x: rect.x + start.overlayLeft,
      y: rect.y + start.overlayTop,
      width: rect.width,
      height: rect.height,
    });
  };

  const handleOverlayPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    const element = event.currentTarget;
    if (element.hasPointerCapture(event.pointerId)) {
      element.releasePointerCapture(event.pointerId);
    }
    dragStartRef.current = null;
    setDraft(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 页码导航条 */}
      <div className="flex h-10 shrink-0 items-center justify-center gap-2 border-b border-border-subtle bg-list px-3 text-xs">
        <button
          type="button"
          onClick={() => gotoPage(pageNumber - 1)}
          disabled={pageNumber <= 1 || isSaving}
          title="上一页"
          aria-label="上一页"
          className="rounded-md border border-border bg-elevated p-1 text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <ArrowLeftIcon size={13} />
        </button>
        <input
          type="number"
          min={1}
          max={numPages}
          value={pageInput}
          disabled={isSaving}
          onChange={(event) => setPageInput(event.target.value)}
          onBlur={commitPageInput}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitPageInput();
            }
          }}
          aria-label="跳转到页码"
          title="输入页码后回车跳转"
          className="w-12 rounded-md border border-border bg-elevated px-1 py-0.5 text-center text-xs tabular-nums text-fg disabled:opacity-50"
        />
        <span className="shrink-0 text-fg-muted tabular-nums">/ {numPages}</span>
        <button
          type="button"
          onClick={() => gotoPage(pageNumber + 1)}
          disabled={pageNumber >= numPages || isSaving}
          title="下一页"
          aria-label="下一页"
          className="rounded-md border border-border bg-elevated p-1 text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          <ArrowRightIcon size={13} />
        </button>
        {isSaving ? (
          <span className="ml-2 inline-flex items-center gap-1.5 text-fg-secondary">
            <SpinnerIcon size={12} />
            <span>正在保存截图…</span>
          </span>
        ) : (
          <span className="ml-2 hidden text-fg-muted sm:inline">
            拖拽框选图片区域 · Esc 取消选区 / 退出
          </span>
        )}
      </div>

      {saveError !== null ? (
        <div
          role="alert"
          className="shrink-0 border-b border-danger/30 bg-danger-soft px-3 py-1.5 text-xs text-danger"
        >
          截图保存失败：{saveError}
        </div>
      ) : null}

      {docError !== null ? (
        <div className="flex flex-1 items-center justify-center p-6 text-sm text-danger">
          加载 PDF 失败：{docError}
        </div>
      ) : doc === null ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted">
          <SpinnerIcon size={16} />
          <span>正在加载 PDF…</span>
        </div>
      ) : (
        <div
          className="scrollable min-h-0 flex-1 overflow-auto bg-canvas"
          style={{ scrollbarGutter: "stable" }}
        >
          <div className="mx-auto w-full px-4 py-4">
            <div ref={pageAreaRef} className="relative w-full">
              <PdfPageView
                doc={doc}
                pageNumber={pageNumber}
                fitWidth
                onPageRendered={handlePageRendered}
              />
              <SelectionOverlay
                disabled={!isSelectionReady}
                selection={selection}
                draft={draft}
                onPointerDown={handleOverlayPointerDown}
                onPointerMove={handleOverlayPointerMove}
                onPointerUp={handleOverlayPointerUp}
                onPointerCancel={handleOverlayPointerCancel}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
