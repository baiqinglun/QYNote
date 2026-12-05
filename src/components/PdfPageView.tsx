import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { SpinnerIcon } from "./Icons";

export interface PdfPageRenderedInfo {
  pageNumber: number;
  /** 本次渲染使用的 viewport（含 scale，供选区坐标换算） */
  viewport: {
    width: number;
    height: number;
    scale: number;
  };
}

interface PdfPageViewProps {
  doc: PDFDocumentProxy | null;
  pageNumber: number;
  /** 适应容器宽度（内部 ResizeObserver 监听容器尺寸变化） */
  fitWidth?: boolean;
  /** 固定目标宽度（CSS 像素）；与 fitWidth 同时给定时优先生效 */
  targetWidth?: number;
  loadingText?: string;
  errorText?: string;
  onPageRendered?: (info: PdfPageRenderedInfo) => void;
}

/** HiDPI 渲染倍率上限，避免超大画布占用内存 */
const MAX_DEVICE_PIXEL_RATIO = 2;
/** 初始加载/出错时的容器最小高度，保证加载指示可见 */
const FALLBACK_MIN_HEIGHT = 160;

function isRenderingCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "RenderingCancelledException";
}

/**
 * pdf.js 单页 canvas 渲染视图：
 * - 页码切换 / 卸载 / 宽度变化时取消进行中的 renderTask，防撕裂与泄漏；
 * - 自带加载与失败态；doc 为 null 时不渲染任何内容（由调用方决定加载/失败展示）。
 */
export function PdfPageView({
  doc,
  pageNumber,
  fitWidth = false,
  targetWidth,
  loadingText = "正在渲染页面…",
  errorText = "页面渲染失败，请重试。",
  onPageRendered,
}: PdfPageViewProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  /** 上一个 renderTask 的 promise：cancel 异步生效，新渲染前先等它落定，避免同一 canvas 并发渲染报错 */
  const lastTaskPromiseRef = useRef<Promise<unknown> | null>(null);
  const onPageRenderedRef = useRef(onPageRendered);

  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cssSize, setCssSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    onPageRenderedRef.current = onPageRendered;
  });

  // 适应宽度：监听容器宽度（引用 PdfPageView 的容器，宽度由外层布局决定，避免内容尺寸反馈循环）
  useEffect(() => {
    if (!fitWidth) {
      setContainerWidth(null);
      return;
    }
    const element = containerRef.current;
    if (!element) {
      return;
    }
    const measure = () => {
      const width = element.clientWidth;
      if (width > 0) {
        setContainerWidth((prev) => (prev === Math.floor(width) ? prev : Math.floor(width)));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [fitWidth]);

  const effectiveWidth = targetWidth ?? containerWidth ?? null;
  const clampedPageNumber =
    doc !== null
      ? Math.min(Math.max(1, Math.floor(pageNumber)), doc.numPages)
      : Math.max(1, Math.floor(pageNumber));

  useEffect(() => {
    if (doc === null || effectiveWidth === null || effectiveWidth <= 0) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setError(null);
    setIsLoading(true);

    void (async () => {
      try {
        const previousTask = lastTaskPromiseRef.current;
        if (previousTask !== null) {
          await previousTask.catch(() => {
            // 上一次任务被取消或失败，忽略其结果，仅为串行化渲染
          });
          if (cancelled) {
            return;
          }
        }
        const page = await doc.getPage(clampedPageNumber);
        if (cancelled) {
          return;
        }
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = effectiveWidth / baseViewport.width;
        if (!Number.isFinite(scale) || scale <= 0) {
          throw new Error("无效的页面缩放");
        }
        const viewport = page.getViewport({ scale });

        const canvas = canvasRef.current;
        const context = canvas?.getContext("2d");
        if (!canvas || !context) {
          return;
        }
        const deviceRatio = Math.min(window.devicePixelRatio || 1, MAX_DEVICE_PIXEL_RATIO);
        canvas.width = Math.max(1, Math.floor(viewport.width * deviceRatio));
        canvas.height = Math.max(1, Math.floor(viewport.height * deviceRatio));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const task = page.render({
          canvasContext: context,
          viewport,
          transform: deviceRatio !== 1 ? [deviceRatio, 0, 0, deviceRatio, 0, 0] : undefined,
        });
        renderTaskRef.current = task;
        const taskPromise = task.promise;
        lastTaskPromiseRef.current = taskPromise;
        // 预挂 no-op catch，防止任务被取消时的未处理 Promise 拒绝告警
        taskPromise.catch(() => {
          // 由下方 await 统一处理
        });
        await taskPromise;
        if (cancelled) {
          return;
        }
        renderTaskRef.current = null;
        const nextSize = {
          width: Math.floor(viewport.width),
          height: Math.floor(viewport.height),
        };
        setCssSize(nextSize);
        onPageRenderedRef.current?.({
          pageNumber: clampedPageNumber,
          viewport: {
            width: viewport.width,
            height: viewport.height,
            scale: viewport.scale,
          },
        });
      } catch (renderError) {
        if (!cancelled && !isRenderingCancelled(renderError)) {
          setError(renderError instanceof Error ? renderError.message : "未知错误");
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
    };
  }, [doc, clampedPageNumber, effectiveWidth]);

  return (
    <div
      ref={containerRef}
      className="relative"
      style={cssSize === null ? { minHeight: FALLBACK_MIN_HEIGHT } : undefined}
    >
      <canvas
        ref={canvasRef}
        className="block"
        style={error !== null ? { display: "none" } : undefined}
      />
      {error !== null ? (
        <div className="flex items-center justify-center px-3 py-6 text-xs text-fg-muted">
          <span>{errorText}</span>
        </div>
      ) : null}
      {isLoading && error === null ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="inline-flex items-center gap-2 rounded-full border border-border-subtle bg-elevated px-3 py-1 text-xs text-fg-secondary shadow-sm">
            <SpinnerIcon size={13} />
            <span>{loadingText}</span>
          </span>
        </div>
      ) : null}
    </div>
  );
}
