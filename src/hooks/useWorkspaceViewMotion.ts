import { animate } from "motion/mini";
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { prefersReducedMotion, workspaceEnter } from "../lib/motionTiming";

export function useWorkspaceViewMotion(viewRef: RefObject<HTMLElement>, viewKey: string, moveHeader = false): void {
  const previousView = useRef(viewKey);
  useLayoutEffect(() => {
    if (previousView.current === viewKey) return;
    previousView.current = viewKey;
    const view = viewRef.current;
    if (!view || prefersReducedMotion()) return;

    const fade = animate(view, { opacity: [0.55, 1] }, workspaceEnter);
    const header = moveHeader
      ? view.querySelector<HTMLElement>(".note-grid-view > header, .note-editor-header, .resource-library-header")
      : null;
    const slide = header
      ? animate(header, { translate: ["0px 6px", "0px 0px"] }, workspaceEnter)
      : undefined;

    return () => {
      fade.cancel();
      slide?.cancel();
    };
  }, [viewRef, viewKey, moveHeader]);
}

/** Add entrance motion to the app's custom dialogs without changing their focus or dismissal logic. */
export function useWorkspaceModalMotion(shellRef: RefObject<HTMLElement>): void {
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    const selector = '[role="dialog"][aria-modal="true"]';
    const seen = new WeakSet<Element>();
    const enter = (element: Element) => {
      if (seen.has(element)) return;
      seen.add(element);
      if (!prefersReducedMotion()) animate(element, { opacity: [0, 1] }, workspaceEnter);
    };
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.matches(selector)) enter(node);
          for (const dialog of node.querySelectorAll(selector)) enter(dialog);
        }
      }
    });
    observer.observe(shell, { subtree: true, childList: true });
    return () => observer.disconnect();
  }, [shellRef]);
}
