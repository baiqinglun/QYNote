import { useWorkspaceViewMotion } from "../hooks/useWorkspaceViewMotion";
import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useCompactLayout } from "../hooks/useCompactLayout";
import { useResourcePreview, useTagStyle } from "../hooks";
import { api } from "../lib/api";
import { formatFileSize } from "../lib/format";
import { loadPdfDocument, type PdfCaptureResult } from "../lib/pdfjs";
import { PdfPageView } from "./PdfPageView";
import type { ResourceItem, ResourcePreview } from "../lib/types";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ExternalLinkIcon,
  FileTextIcon,
  FolderOpenIcon,
  ScreenShotIcon,
  SpinnerIcon,
  XIcon,
} from "./Icons";
import { ScreenshotMode } from "./ScreenshotMode";

/** 将预览响应解析为浏览器可直接展示的 PDF src（优先流式 HTTP URL，回退为安全释放的 Blob URL）。 */
export function useResolvedPdfSrc(preview: ResourcePreview | undefined): string | null {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!preview || preview.kind !== "pdf" || preview.previewUrl || !preview.dataBase64) {
      setBlobUrl(null);
      return;
    }

    let revoked = false;
    let createdUrl: string | null = null;
    try {
      const binary = atob(preview.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: "application/pdf" });
      createdUrl = URL.createObjectURL(blob);
      if (!revoked) {
        setBlobUrl(createdUrl);
      }
    } catch {
      setBlobUrl(null);
    }

    return () => {
      revoked = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [preview]);

  if (!preview || preview.kind !== "pdf") {
    return null;
  }
  return preview.previewUrl ?? blobUrl;
}

function CompactPdfReader({ resourceId, src }: { resourceId: string; src: string }): JSX.Element {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [zoomed, setZoomed] = useState(false);
  const pageScroll = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    void loadPdfDocument(resourceId, src).then((loaded) => {
      if (active) setDoc(loaded);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : "PDF 加载失败");
    });
    return () => { active = false; };
  }, [resourceId, src]);

  function changePage(nextPage: number) {
    setPage(nextPage);
    pageScroll.current?.scrollTo({ top: 0, left: 0 });
  }

  if (error) return <p role="alert" className="p-4 text-sm text-danger">{error}</p>;
  if (!doc) return <p role="status" className="p-4 text-sm text-fg-muted">正在载入 PDF…</p>;
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div ref={pageScroll} className="min-h-0 flex-1 overflow-auto">
        <div className={zoomed ? "w-[175%]" : "w-full"}>
          <PdfPageView doc={doc} pageNumber={page} fitWidth />
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-center gap-2 border-t border-border-subtle bg-list text-xs">
        <button type="button" className="compact-touch disabled:opacity-40" disabled={page === 1} aria-label="上一页" onClick={() => changePage(page - 1)}>
          <ArrowLeftIcon size={16} />
        </button>
        <span aria-live="polite">{page} / {doc.numPages}</span>
        <button type="button" className="compact-touch disabled:opacity-40" disabled={page === doc.numPages} aria-label="下一页" onClick={() => changePage(page + 1)}>
          <ArrowRightIcon size={16} />
        </button>
        <button type="button" className="compact-touch px-2" onClick={() => setZoomed((zoom) => !zoom)}>{zoomed ? "适宽" : "放大"}</button>
      </div>
    </div>
  );
}

interface ResourcePdfModalProps {
  resource: ResourceItem | null;
  onClose: () => void;
  /** 资料库现有文件名（截图命名判重） */
  existingNames: string[];
  /** 截图入库成功后上抛（弹层在 App 层接线展示） */
  onCaptureSaved: (result: PdfCaptureResult) => void;
}

/** 全屏/大视口内置 PDF 阅读弹窗：支持原生缩放、目录、选字与搜索；可切截图模式框选入库。 */
export function ResourcePdfModal({
  resource,
  onClose,
  existingNames,
  onCaptureSaved,
}: ResourcePdfModalProps): JSX.Element | null {
  const compactLayout = useCompactLayout();
  const previewQuery = useResourcePreview(resource ? resource.id : null);
  const pdfSrc = useResolvedPdfSrc(previewQuery.data);
  const { getTagPillProps } = useTagStyle();
  const [isCaptureMode, setIsCaptureMode] = useState(false);
  const pdfModeRef = useRef<HTMLDivElement>(null);
  useWorkspaceViewMotion(pdfModeRef, isCaptureMode ? "capture" : "read");

  // 切换资源时退出截图模式（弹窗常驻挂载，状态跨资源保留需显式重置）
  useEffect(() => {
    setIsCaptureMode(false);
  }, [resource]);

  useEffect(() => {
    if (!resource) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // 截图模式内 Esc 由 ScreenshotMode 处理（清选区 / 退出模式）
        if (isCaptureMode) {
          return;
        }
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [resource, onClose, isCaptureMode]);

  const handleCaptureSaved = (result: PdfCaptureResult) => {
    // 入库成功即退出截图模式：弹层接管后续操作，再次进入时从第 1 页重新框选
    setIsCaptureMode(false);
    onCaptureSaved(result);
  };

  if (!resource) {
    return null;
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`PDF 阅读器：${resource.name}`}
      onClick={onClose}
      className="compact-fullscreen fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
    >
      <div
        onClick={(event) => event.stopPropagation()}
        className="flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-2xl"
      >
        <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-subtle bg-list px-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <FileTextIcon size={16} className="shrink-0 text-accent" />
            <h2 className="truncate text-sm font-semibold text-fg">{resource.name}</h2>
            <span className="hidden shrink-0 rounded-full bg-subtle px-2 lg:inline py-0.5 text-[11px] tabular-nums text-fg-muted">
              {formatFileSize(resource.sizeBytes)}
            </span>
            {resource.tags.slice(0, 4).map((tag) => {
              const pill = getTagPillProps(tag);
              return (
                <span
                  key={tag}
                  style={pill.style}
                  className={`hidden shrink-0 items-center rounded-full border px-2 py-0.5 text-[10px] font-medium sm:inline-flex ${pill.className}`}
                >
                  #{tag}
                </span>
              );
            })}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setIsCaptureMode((prev) => !prev)}
              disabled={pdfSrc === null}
              title={isCaptureMode ? "退出截图模式" : "截图模式：框选页面区域存入资料库"}
              aria-label={isCaptureMode ? "退出截图模式" : "进入截图模式"}
              aria-pressed={isCaptureMode}
              className={`rounded-md border border-border bg-elevated p-1.5 transition-colors disabled:opacity-50 ${
                isCaptureMode
                  ? "bg-accent-soft text-accent"
                  : "text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              <ScreenShotIcon size={14} />
            </button>
            <button
              type="button"
              aria-label="默认程序打开"
              onClick={() => void api.openResource(resource.id)}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs font-medium text-fg transition-colors hover:bg-hover"
            >
              <ExternalLinkIcon size={13} />
              <span className="hidden lg:inline">默认程序打开</span>
            </button>
            <button
              type="button"
              onClick={() => void api.revealResource(resource.id)}
              title="在文件夹显示"
              aria-label="在文件夹显示"
              className="rounded-md border border-border bg-elevated p-1.5 text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
            >
              <FolderOpenIcon size={14} />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="关闭 PDF 阅读器 (Esc)"
              aria-label="关闭 PDF 阅读器"
              className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <XIcon size={16} />
            </button>
          </div>
        </header>

        <div ref={pdfModeRef} className="relative flex min-h-0 flex-1 bg-canvas">
          {previewQuery.isLoading ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted">
              <SpinnerIcon size={16} />
              <span>正在准备 PDF 阅读视图…</span>
            </div>
          ) : previewQuery.error ? (
            <div className="flex flex-1 items-center justify-center p-6 text-sm text-danger">
              加载 PDF 失败：
              {previewQuery.error instanceof Error ? previewQuery.error.message : "未知错误"}
            </div>
          ) : pdfSrc && isCaptureMode ? (
            <ScreenshotMode
              resourceId={resource.id}
              resourceName={resource.name}
              pdfSrc={pdfSrc}
              existingNames={existingNames}
              onCaptureSaved={handleCaptureSaved}
              onExit={() => setIsCaptureMode(false)}
            />
          ) : pdfSrc && compactLayout ? (
            <CompactPdfReader key={pdfSrc} resourceId={resource.id} src={pdfSrc} />
          ) : pdfSrc ? (
            <iframe
              src={pdfSrc}
              title={resource.name}
              className="h-full w-full flex-1 border-0 bg-canvas"
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-sm text-fg-secondary">当前环境暂无法内嵌展示该 PDF</p>
              <button
                type="button"
                onClick={() => void api.openResource(resource.id)}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-2 text-xs font-medium text-accent-fg hover:opacity-90"
              >
                <ExternalLinkIcon size={14} />
                <span>使用系统默认程序打开</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
