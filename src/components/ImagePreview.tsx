import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "../hooks/useDialogFocus";

export function ImagePreview({ src, label, onClose }: { src: string; label: string; onClose: () => void }): JSX.Element {
  const [zoom, setZoom] = useState(1);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const focusRef = useDialogFocus<HTMLDivElement>(true);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  const fit = size.width && size.height ? Math.min(1, (window.innerWidth - 48) / size.width, (window.innerHeight - 100) / size.height) : 1;
  const changeZoom = (delta: number) => setZoom((value) => Math.max(0.25, Math.min(4, Math.round((value + delta) * 100) / 100)));
  return createPortal(
    <div className="fixed inset-0 z-[100] flex flex-col bg-black/90 text-white" role="dialog" aria-modal="true" aria-label={`图片预览 ${label}`} ref={focusRef} tabIndex={-1}>
      <div className="flex items-center gap-3 px-4 py-3">
        <span className="min-w-0 flex-1 truncate" title={label}>{label || "图片预览"}</span>
        <button type="button" aria-label="缩小图片" onClick={() => changeZoom(-0.25)} className="rounded px-2 py-1 hover:bg-white/20">−</button>
        <button type="button" onClick={() => setZoom(1)} className="min-w-14 rounded px-2 py-1 text-sm hover:bg-white/20" title="恢复适合窗口">{Math.round(zoom * 100)}%</button>
        <button type="button" aria-label="放大图片" onClick={() => changeZoom(0.25)} className="rounded px-2 py-1 hover:bg-white/20">＋</button>
        <button type="button" aria-label="关闭图片预览" onClick={onClose} className="rounded px-2 py-1 hover:bg-white/20">✕</button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }} onWheel={(event) => { if (event.ctrlKey) { event.preventDefault(); changeZoom(event.deltaY < 0 ? 0.25 : -0.25); } }}>
        <div className="flex min-h-full min-w-full items-center justify-center p-4" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
          <img src={src} alt={label} referrerPolicy="no-referrer" draggable={false} onLoad={(event) => setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
            style={size.width ? { width: size.width * fit * zoom, height: size.height * fit * zoom, maxWidth: "none" } : undefined} />
        </div>
      </div>
    </div>, document.body,
  );
}
