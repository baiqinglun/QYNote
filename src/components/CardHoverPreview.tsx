import { useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

/** Hold Control while pointing at a grid card to show a larger, non-interactive copy. */
export function CardHoverPreview({ containerRef }: { containerRef: RefObject<HTMLElement> }): JSX.Element | null {
  const hovered = useRef<HTMLElement | null>(null);
  const control = useRef(false);
  const [card, setCard] = useState<HTMLElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const over = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>(".workspace-grid-card") : null;
      hovered.current = target && container.contains(target) ? target : null;
      if (control.current) setCard(hovered.current);
    };
    const out = (event: PointerEvent) => {
      if (event.relatedTarget instanceof Node && container.contains(event.relatedTarget)) return;
      hovered.current = null;
      setCard(null);
    };
    const down = (event: KeyboardEvent) => {
      if (event.key === "Control" && !event.repeat && !event.altKey && !event.metaKey) {
        control.current = true;
        setCard(hovered.current);
      } else if (event.key !== "Control") setCard(null);
    };
    const up = (event: KeyboardEvent) => { if (event.key === "Control") { control.current = false; setCard(null); } };
    const clear = () => { control.current = false; hovered.current = null; setCard(null); };
    container.addEventListener("pointerover", over);
    container.addEventListener("pointerout", out);
    container.addEventListener("scroll", clear, { passive: true });
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", clear);
    return () => {
      container.removeEventListener("pointerover", over);
      container.removeEventListener("pointerout", out);
      container.removeEventListener("scroll", clear);
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", clear);
    };
  }, [containerRef]);
  useEffect(() => {
    if (!content.current || !card) return;
    const clone = card.firstElementChild?.cloneNode(true);
    if (!(clone instanceof HTMLElement)) return;
    clone.classList.remove("overflow-hidden", "flex-1", "min-h-0");
    clone.querySelectorAll<HTMLElement>(".overflow-hidden").forEach((el) => el.classList.remove("overflow-hidden", "min-h-0", "flex-1"));
    clone.querySelectorAll<HTMLElement>("[class*='line-clamp-']").forEach((el) => {
      for (const name of [...el.classList]) if (name.startsWith("line-clamp-")) el.classList.remove(name);
    });
    clone.querySelectorAll<HTMLImageElement>("img").forEach((img) => { img.style.height = "auto"; img.style.maxHeight = "50vh"; });
    content.current.replaceChildren(clone);
  }, [card]);
  if (!card) return null;
  return createPortal(<div role="tooltip" aria-label="卡片预览" className="pointer-events-none fixed inset-0 z-[100] flex items-center justify-center p-5">
    <div className="max-h-[75vh] w-[min(32rem,90vw)] overflow-hidden rounded-xl border border-border bg-elevated p-5 text-fg shadow-2xl">
      <div className="mb-3 text-xs text-fg-muted">卡片预览 · 松开 Ctrl 关闭</div>
      <div ref={content} className="max-h-[65vh] overflow-hidden" />
    </div>
  </div>, document.body);
}
