import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

export interface ScrollProgressState {
  progress: number;
  scrollable: boolean;
}

/** 计算容器当前纵向滚动进度（0~1）以及是否处于可滚动状态。 */
export function measureScrollProgress(el: HTMLElement | null): ScrollProgressState {
  if (!el) {
    return { progress: 0, scrollable: false };
  }
  const maxScroll = el.scrollHeight - el.clientHeight;
  if (maxScroll <= 1) {
    return { progress: 0, scrollable: false };
  }
  const progress = Math.min(1, Math.max(0, el.scrollTop / maxScroll));
  return { progress, scrollable: true };
}

interface ScrollProgressBarProps {
  progress: number;
  scrollable: boolean;
  onSeek?: (ratio: number) => void;
  label?: string;
}

/** 交互式细条滑动进度条：实时显示阅读/浏览进度，支持点击、拖动与方向键跳转。 */
export function ScrollProgressBar({
  progress,
  scrollable,
  onSeek,
  label = "滚动进度",
}: ScrollProgressBarProps): JSX.Element {
  const trackRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  const clamped = Math.min(1, Math.max(0, progress));
  const percent = Math.round(clamped * 100);
  const canSeek = scrollable && Boolean(onSeek);

  const seekFromClientX = (clientX: number) => {
    const track = trackRef.current;
    if (!track || !onSeek || !scrollable) {
      return;
    }
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) {
      return;
    }
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onSeek(ratio);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!canSeek || event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setIsDragging(true);
    seekFromClientX(event.clientX);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!isDragging || !canSeek) {
      return;
    }
    seekFromClientX(event.clientX);
  };

  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!isDragging) {
      return;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setIsDragging(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!canSeek || !onSeek) {
      return;
    }
    let nextRatio: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextRatio = Math.min(1, clamped + 0.05);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextRatio = Math.max(0, clamped - 0.05);
    } else if (event.key === "Home") {
      nextRatio = 0;
    } else if (event.key === "End") {
      nextRatio = 1;
    }
    if (nextRatio !== null) {
      event.preventDefault();
      onSeek(nextRatio);
    }
  };

  return (
    <div
      ref={trackRef}
      role={canSeek ? "slider" : "progressbar"}
      tabIndex={canSeek ? 0 : undefined}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={scrollable ? percent : 0}
      title={canSeek ? `${label} ${percent}%（点击或拖动跳转）` : undefined}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onKeyDown={handleKeyDown}
      className={`group relative h-[3px] w-full shrink-0 select-none bg-border-subtle/70 ${
        canSeek ? "cursor-pointer" : ""
      }`}
    >
      {canSeek ? (
        <div aria-hidden="true" className="absolute -inset-y-1.5 inset-x-0 z-10" />
      ) : null}

      <div
        className={`h-full bg-gradient-to-r from-accent/75 to-accent ${
          isDragging ? "transition-none" : "transition-[width] duration-75 ease-out"
        }`}
        style={{ width: `${scrollable ? clamped * 100 : 0}%` }}
      />

      {canSeek ? (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute top-1/2 z-20 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent shadow-sm ring-2 ring-canvas transition-opacity duration-150 ${
            isDragging
              ? "scale-110 opacity-100"
              : "opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
          }`}
          style={{ left: `clamp(5px, ${clamped * 100}%, calc(100% - 5px))` }}
        />
      ) : null}
    </div>
  );
}
