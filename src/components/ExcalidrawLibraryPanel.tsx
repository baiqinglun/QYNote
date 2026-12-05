import { useCallback, useEffect, useRef, useState } from "react";
import { exportToSvg, restoreElements } from "@excalidraw/excalidraw";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { BinaryFiles } from "@excalidraw/excalidraw/types";
import { api, type ExcallibCatalogItem, type ExcallibLocalItem } from "../lib/api";

export type LibraryItem = { elements: OrderedExcalidrawElement[]; name: string; files: BinaryFiles; missingImages: boolean };
function parseItems(raw: string): LibraryItem[] {
  const data: unknown = JSON.parse(raw);
  const extract = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (Array.isArray(obj.libraryItems)) return obj.libraryItems;
      if (Array.isArray(obj.library)) return obj.library;
      if (Array.isArray(obj.libraries)) return obj.libraries.flatMap(extract);
    }
    return [];
  };
  const rootFiles = data && typeof data === "object" && !Array.isArray(data) && "files" in data ? (data as { files?: BinaryFiles }).files ?? {} : {};
  return extract(data).flatMap((value, index) => {
    const obj = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
    const elements = Array.isArray(value) ? value : obj?.elements;
    if (!Array.isArray(elements)) return [];
    try {
      const restored = restoreElements(elements as Parameters<typeof restoreElements>[0], null, { repairBindings: true });
      const files = obj?.files && typeof obj.files === "object" ? { ...rootFiles, ...obj.files as BinaryFiles } : rootFiles;
      const missingImages = restored.some((element) => element.type === "image" && element.fileId !== null && !files[element.fileId]);
      return restored.length ? [{ elements: restored, files, missingImages, name: typeof obj?.name === "string" ? obj.name : `素材 ${index + 1}` }] : [];
    } catch { return []; }
  });
}

function Preview({ item }: { item: LibraryItem }): JSX.Element {
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void exportToSvg({ elements: item.elements.filter((el) => !el.isDeleted), files: item.files, appState: { exportBackground: false }, skipInliningFonts: true })
      .then((node: SVGSVGElement) => { if (alive) setSvg(new XMLSerializer().serializeToString(node)); }).catch(() => {});
    return () => { alive = false; };
  }, [item]);
  return <div className="flex h-20 items-center justify-center overflow-hidden" aria-hidden="true">{svg ? <img alt="" draggable={false} className="pointer-events-none max-h-full max-w-full" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} /> : <span className="text-xs text-fg-muted">预览中…</span>}</div>;
}

function DraggableItem({ item, onDropItem }: { item: LibraryItem; onDropItem: (item: LibraryItem, x: number, y: number) => void }): JSX.Element {
  const start = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  return <>
    <div
      onPointerDown={(event) => {
        if (item.missingImages || (event.pointerType === "mouse" && event.button !== 0)) return;
        event.preventDefault();
        start.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const origin = start.current;
        if (origin?.pointerId === event.pointerId && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 5) setDrag({ x: event.clientX, y: event.clientY });
      }}
      onPointerUp={(event) => {
        const origin = start.current;
        if (origin?.pointerId === event.pointerId && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 5) onDropItem(item, event.clientX, event.clientY);
        start.current = null;
        setDrag(null);
      }}
      onPointerCancel={() => { start.current = null; setDrag(null); }}
      onLostPointerCapture={() => { start.current = null; setDrag(null); }}
      title={item.missingImages ? "缺少图片数据，无法插入" : `拖动 ${item.name} 到画布`}
      className="select-none rounded border border-border bg-elevated p-1 cursor-grab active:cursor-grabbing"
      style={{ touchAction: "none" }}
    ><Preview item={item} /><div className="truncate text-center text-xs text-fg-muted">{item.name}</div>{item.missingImages && <div className="text-center text-xs text-danger">缺少图片数据</div>}</div>
    {drag && <div aria-hidden="true" className="pointer-events-none fixed z-[9999] rounded border border-border bg-elevated px-2 py-1 text-xs shadow-lg" style={{ left: drag.x + 12, top: drag.y + 12 }}>{item.name}</div>}
  </>;
}

export function ExcalidrawLibraryPanel({ onDropItem }: { onDropItem: (item: LibraryItem, x: number, y: number) => void }): JSX.Element {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ExcallibCatalogItem[]>([]);
  const [libraries, setLibraries] = useState<ExcallibLocalItem[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [items, setItems] = useState<LibraryItem[]>([]);
  const [shown, setShown] = useState(24);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => setLibraries(await api.excallibsList()), []);
  useEffect(() => { void refresh().catch((e: unknown) => setError(String(e))); }, [refresh]);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); } };
  return <aside className="flex h-full w-72 shrink-0 flex-col border-l border-border bg-canvas text-fg" aria-label="手绘素材库">
    <div className="border-b border-border p-3"><h2 className="mb-2 text-sm font-semibold">素材库</h2>
      <form className="flex gap-1" onSubmit={(e) => { e.preventDefault(); void run(async () => setResults((await api.excallibsSearch(query)).items)); }}>
        <input aria-label="搜索官方素材库" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索官方素材库" className="min-w-0 flex-1 rounded border border-border bg-elevated px-2 py-1 text-xs" />
        <button disabled={busy} className="rounded bg-accent px-2 text-xs text-white">搜索</button>
      </form>{error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto p-3" style={{ scrollbarGutter: "stable" }}>
      {results.length > 0 && <><h3 className="mb-2 text-xs font-semibold">搜索结果</h3>{results.map((item) => <div key={item.id} className="mb-2 rounded border border-border p-2"><div className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate text-xs font-medium">{item.name}</span><button type="button" disabled={busy} className="text-xs text-accent" onClick={() => void run(async () => { await api.excallibsDownload(item.sourceUrl, item.name); await refresh(); })}>下载</button></div><p className="mt-1 line-clamp-2 text-xs text-fg-muted">{item.description}</p></div>)}</>}
      <h3 className="mb-2 mt-2 text-xs font-semibold">已下载</h3>{libraries.length === 0 && <p className="text-xs text-fg-muted">暂无素材，搜索后下载使用。</p>}
      {libraries.map((lib) => <div key={lib.fileName} className="mb-2 rounded border border-border p-2"><div className="flex items-center gap-2"><button type="button" className="min-w-0 flex-1 truncate text-left text-xs" onClick={() => { if (expanded === lib.fileName) { setExpanded(null); return; } void run(async () => { const next = parseItems(await api.excallibsGet(lib.fileName)); setItems(next); setShown(24); setExpanded(lib.fileName); }); }}>{expanded === lib.fileName ? "▾" : "▸"} {lib.name} ({lib.itemCount})</button><button type="button" disabled={busy} className="text-xs text-danger" onClick={() => void run(async () => { await api.excallibsDelete(lib.fileName); if (expanded === lib.fileName) setExpanded(null); await refresh(); })}>删除</button></div>
        {expanded === lib.fileName && <><div className="mt-2 grid grid-cols-2 gap-2">{items.slice(0, shown).map((item, index) => <DraggableItem key={index} item={item} onDropItem={onDropItem} />)}</div>{shown < items.length && <button type="button" className="mt-2 text-xs text-accent" onClick={() => setShown(shown + 24)}>加载更多</button>}{items.length === 0 && <p className="mt-2 text-xs text-fg-muted">此库没有可用素材</p>}</>}
      </div>)}
    </div>
  </aside>;
}
