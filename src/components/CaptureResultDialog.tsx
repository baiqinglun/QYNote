import { useEffect, useId, useRef } from "react";
import type { PdfCaptureResult } from "../lib/pdfjs";
import { ImageIcon, XIcon } from "./Icons";

interface CaptureResultDialogProps {
  result: PdfCaptureResult | null;
  /** 插入按钮禁用原因；null 表示可用（当前有可插入的打开笔记） */
  insertDisabledReason: string | null;
  onClose: () => void;
  onInsert: () => void;
}

/**
 * 截图入库完成弹层（design.md §3.3）：缩略图 + 资源名，
 * 「插入到当前笔记」经 App 下发到 NoteEditor 光标处插入；「完成」仅关闭。
 * 在 App 层接线（z 高于 PDF 阅读弹窗）。
 */
export function CaptureResultDialog({
  result,
  insertDisabledReason,
  onClose,
  onInsert,
}: CaptureResultDialogProps): JSX.Element | null {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (result === null) {
      return;
    }
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = dialogRef.current;
    container?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      previousFocus?.focus();
    };
  }, [result, onClose]);

  if (result === null) {
    return null;
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={onClose} />
      <div
        ref={dialogRef}
        className="relative z-10 w-full max-w-sm rounded-lg border border-border bg-elevated p-5 shadow-lg"
      >
        <div className="flex items-start justify-between gap-2">
          <h2 id={titleId} className="text-base font-semibold text-fg">
            截图已存入资料库
          </h2>
          <button
            type="button"
            onClick={onClose}
            title="关闭"
            aria-label="关闭截图结果"
            className="rounded-md p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <XIcon size={14} />
          </button>
        </div>

        <div className="mt-3 flex justify-center rounded-md border border-border-subtle bg-subtle/40 p-2">
          <img
            src={result.thumbnailDataUrl}
            alt={result.resource.name}
            className="max-h-48 w-auto max-w-full rounded border border-border-subtle bg-elevated object-contain"
          />
        </div>

        <p className="mt-3 flex items-center gap-1.5 text-xs text-fg-secondary">
          <ImageIcon size={13} className="shrink-0 text-card" />
          <span className="truncate" title={result.resource.name}>
            {result.resource.name}
          </span>
          <span className="shrink-0 text-fg-muted">· 第 {result.page} 页</span>
        </p>

        <div className="mt-4 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3.5 py-1.5 text-sm font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            完成
          </button>
          <button
            type="button"
            onClick={onInsert}
            disabled={insertDisabledReason !== null}
            title={
              insertDisabledReason !== null
                ? `无法插入：${insertDisabledReason}`
                : "在当前笔记光标处插入该截图"
            }
            className="rounded-md bg-accent px-3.5 py-1.5 text-sm font-medium text-accent-fg transition-colors hover:opacity-90 disabled:opacity-50"
          >
            插入到当前笔记
          </button>
        </div>
      </div>
    </div>
  );
}
