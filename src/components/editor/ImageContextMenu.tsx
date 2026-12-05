import { useState } from "react";
import type { EditorView } from "@codemirror/view";
import { api } from "../../lib/api";
import { formatImageOptions, parseImageOptions, type ImageAlignment } from "../../lib/imageOptions";
import { SpinnerIcon } from "../Icons";
import { ImagePreview } from "../ImagePreview";

export interface ImageMenuTarget { x: number; y: number; from: number; to: number; raw: string; src: string }

export function ImageContextMenu({ target, view, onClose }: { target: ImageMenuTarget; view: EditorView; onClose(): void }): JSX.Element {
  const [mode, setMode] = useState<"menu" | "link" | "zoom">("menu");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const match = /^!\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)$/.exec(target.raw);
  const originalSrc = match?.[2] ?? "";
  const options = parseImageOptions(match?.[1] ?? "");
  const resource = /^resource:\/\/([0-9a-f-]{36})$/i.exec(originalSrc);
  const replace = (text: string) => {
    if (view.state.doc.sliceString(target.from, target.to) !== target.raw) { setError("图片内容已更改，请重新打开菜单"); return false; }
    view.dispatch({ changes: { from: target.from, to: target.to, insert: text } });
    onClose();
    return true;
  };
  const update = (alt: string, src = originalSrc) => replace(`![${alt}](${src}${match?.[3] ?? ""})`);
  const upload = async () => {
    if (!resource?.[1] || busy) return;
    setBusy(true); setError("");
    const originalDocument = view.state.doc.toString();
    try {
      const result = await api.uploadPicgoImage(resource[1]);
      if (view.state.doc.toString() !== originalDocument) { setError("上传期间正文已更改，请重新打开菜单后重试"); return; }
      update(match?.[1] ?? "", result.url);
    } catch (cause) {
      setError(`上传失败：${cause instanceof Error ? cause.message : typeof cause === "object" && cause !== null && "message" in cause ? String(cause.message) : String(cause)}`);
    } finally { setBusy(false); }
  };
  const item = "rounded px-2 py-1.5 text-left hover:bg-subtle disabled:opacity-40";
  if (mode === "zoom") return <ImagePreview src={target.src} label={options.alt || originalSrc} onClose={onClose} />;
  return <div className="fixed inset-0 z-50" onClick={onClose} onContextMenu={(event) => { event.preventDefault(); onClose(); }} onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}>
    <div role={mode === "menu" ? "menu" : "dialog"} aria-label={mode === "menu" ? "图片操作" : "编辑图片链接"} className="fixed max-h-[calc(100vh-8px)] w-56 overflow-y-auto rounded-lg border border-border bg-elevated p-2 text-sm shadow-lg" style={{ left: Math.max(4, Math.min(target.x, window.innerWidth - 232)), top: Math.max(4, Math.min(target.y, window.innerHeight - 350)) }} onClick={(event) => event.stopPropagation()}>
      {mode === "link" ? <form onSubmit={(event) => { event.preventDefault(); if (/^(https?:\/\/|resource:\/\/|data:image\/(?!svg\+xml))/i.test(link.trim()) && !/[\s)]/.test(link.trim())) update(match?.[1] ?? "", link.trim()); else setError("请输入有效的图片链接"); }} className="flex flex-col gap-2"><label htmlFor="image-url">图片链接</label><input id="image-url" autoFocus value={link} onChange={(event) => setLink(event.target.value)} className="w-full rounded border border-border bg-subtle px-2 py-1" /><div className="flex justify-end gap-2"><button type="button" onClick={() => { setMode("menu"); setError(""); }}>取消</button><button type="submit" className="text-accent">保存</button></div></form> : <div className="flex flex-col">
        <button type="button" role="menuitem" disabled={!resource || busy} title={!resource ? "仅资料库中的本地图片可上传" : undefined} className={item} onClick={() => void upload()}>{busy ? <span className="inline-flex items-center gap-2"><SpinnerIcon size={14} />上传中…</span> : "PicGo 上传"}</button>
        <button type="button" role="menuitem" className={item} onClick={() => { setLink(originalSrc); setMode("link"); }}>编辑链接</button>
        <button type="button" role="menuitem" className={item} onClick={() => setMode("zoom")}>放大</button>
        <div className="mt-1 border-t border-border pt-2 text-xs text-fg-muted">位置</div><div className="flex gap-1">{([ ["left", "居左"], ["center", "居中"], ["right", "居右"] ] as [ImageAlignment, string][]).map(([value, label]) => <button key={value} type="button" className={`${item} flex-1 ${options.align === value ? "text-accent" : ""}`} onClick={() => update(formatImageOptions({ ...options, align: value }))}>{label}</button>)}</div>
        <div className="mt-1 border-t border-border pt-2 text-xs text-fg-muted">调整尺寸</div><div className="flex gap-1">{[20, 50, 70, 100].map((value) => <button key={value} type="button" className={`${item} flex-1 ${options.widthPercent === value ? "text-accent" : ""}`} onClick={() => update(formatImageOptions({ ...options, width: undefined, height: undefined, widthPercent: value }))}>{value}%</button>)}</div>
      </div>}
      {error && <p role="alert" className="mt-2 break-words text-xs text-danger">{error}</p>}
    </div>
  </div>;
}
