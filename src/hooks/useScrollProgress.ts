import { useCallback, useEffect, useState, type RefObject } from "react";
import {
  measureScrollProgress,
  type ScrollProgressState,
} from "../components/ScrollProgressBar";

/** 追踪滚动容器进度并监听尺寸/内容变化，提供滚动回调与按比例跳转方法。 */
export function useScrollProgress(
  containerRef: RefObject<HTMLElement | null>,
  depsKey: string | number,
): ScrollProgressState & { handleScroll: () => void; seekTo: (ratio: number) => void } {
  const [state, setState] = useState<ScrollProgressState>({
    progress: 0,
    scrollable: false,
  });

  const refresh = useCallback(() => {
    const next = measureScrollProgress(containerRef.current);
    setState((prev) => {
      if (
        prev.scrollable === next.scrollable &&
        Math.abs(prev.progress - next.progress) <= 0.001
      ) {
        return prev;
      }
      return next;
    });
  }, [containerRef]);

  useEffect(() => {
    const el = containerRef.current;
    const rafId = window.requestAnimationFrame(refresh);
    if (!el || typeof ResizeObserver === "undefined") {
      return () => window.cancelAnimationFrame(rafId);
    }
    const observer = new ResizeObserver(() => {
      refresh();
    });
    observer.observe(el);
    if (el.firstElementChild) {
      observer.observe(el.firstElementChild);
    }
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [containerRef, depsKey, refresh]);

  const seekTo = useCallback(
    (ratio: number) => {
      const el = containerRef.current;
      if (!el) {
        return;
      }
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (maxScroll <= 1) {
        return;
      }
      const clamped = Math.min(1, Math.max(0, ratio));
      el.scrollTop = clamped * maxScroll;
      setState({ progress: clamped, scrollable: true });
    },
    [containerRef],
  );

  return {
    progress: state.progress,
    scrollable: state.scrollable,
    handleScroll: refresh,
    seekTo,
  };
}
