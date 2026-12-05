import type { AnimationPlaybackControls } from "motion";
import { animate } from "motion/mini";
import { workspaceEnter } from "../lib/motionTiming";
import { useEffect, type RefObject } from "react";

// Match the breakpoints that change positions in compact.css and the card grids.
const layoutBreakpoints = [380, 640, 768, 1024, 1280, 1536];
const layoutElements = ".note-editor-actions, .note-editor-panel-toggle, [data-note-grid] > [role=button], [data-resource-grid] > [role=button]";
const maxAnimatedElements = 36;

interface Position {
  x: number;
  y: number;
}

function layoutBand(width: number): number {
  return layoutBreakpoints.findIndex((breakpoint) => width < breakpoint);
}

export function useResponsiveMotion(shellRef: RefObject<HTMLElement>): void {
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell || typeof ResizeObserver === "undefined") return;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const animations = new Map<HTMLElement, AnimationPlaybackControls>();
    const positions = new Map<HTMLElement, Position>();
    let lastWidth = -1;

    const observeLayout = (width: number, animateChanges: boolean) => {
      const previousWidth = lastWidth;
      lastWidth = width;
      const crossedBreakpoint = animateChanges && previousWidth >= 0 &&
        layoutBand(previousWidth) !== layoutBand(width);
      if (crossedBreakpoint) {
        for (const animation of animations.values()) animation.cancel();
        animations.clear();
      }

      const viewport = shell.getBoundingClientRect();
      const next = new Map<HTMLElement, Position>();
      const moves: { element: HTMLElement; x: number; y: number }[] = [];
      for (const element of shell.querySelectorAll<HTMLElement>(layoutElements)) {
        const rect = element.getBoundingClientRect();
        if (!rect.width || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
        const scroller = element.closest(".scrollable");
        const position = {
          x: rect.left - viewport.left + (scroller?.scrollLeft ?? 0),
          y: rect.top - viewport.top + (scroller?.scrollTop ?? 0),
        };
        next.set(element, position);
        const previous = positions.get(element);
        if (crossedBreakpoint && previous) {
          const x = previous.x - position.x;
          const y = previous.y - position.y;
          if (Math.abs(x) + Math.abs(y) >= 2) moves.push({ element, x, y });
        }
        if (next.size >= maxAnimatedElements) break;
      }

      positions.clear();
      for (const [element, position] of next) positions.set(element, position);
      if (moves.length === 0) return;
      for (const { element, x, y } of moves) {
        const animation = animate(element, {
          translate: [x + "px " + y + "px", "0px 0px"],
        }, {
          ...workspaceEnter,
          onComplete: () => animations.delete(element),
        });
        animations.set(element, animation);
      }
    };

    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const width = window.innerWidth;
      if (width !== lastWidth) observeLayout(width, !reducedMotion.matches);
    });
    observer.observe(shell);

    // Position snapshots also need to follow navigation, which can replace the grid without resizing.
    const views = new MutationObserver((records) => {
      const layoutChanged = records.some(({ addedNodes, removedNodes }) =>
        [...addedNodes, ...removedNodes].some((node) => node instanceof HTMLElement &&
          (node.matches(layoutElements) || node.querySelector(layoutElements))),
      );
      if (layoutChanged && lastWidth === window.innerWidth && animations.size === 0) observeLayout(lastWidth, false);
    });
    views.observe(shell, { childList: true, subtree: true });

    const stopMotion = () => {
      if (!reducedMotion.matches) return;
      for (const animation of animations.values()) animation.cancel();
      animations.clear();
    };
    reducedMotion.addEventListener("change", stopMotion);
    return () => {
      observer.disconnect();
      views.disconnect();
      reducedMotion.removeEventListener("change", stopMotion);
      for (const animation of animations.values()) animation.cancel();
    };
  }, [shellRef]);
}
