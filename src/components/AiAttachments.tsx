import { useRef, useState } from "react";
import { api } from "../lib/api";
import { extractPdfText } from "../lib/pdfjs";
import type { AiAttachment, NoteSummary, ResourceItem } from "../lib/types";
import { FileTextIcon, PlusIcon, SpinnerIcon, XIcon } from "./Icons";

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|xml|yaml|yml|html|css|js|ts|py|rs|log)$/i;
function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("读取图片失败")); reader.onerror = () => reject(new Error("读取图片失败")); reader.readAsDataURL(blob); });
}
function validateText(text: string): string {
  if (!text.trim()) throw new Error("文件没有可读取的内容");
  return text;
}
async function fromBlob(name: string, blob: Blob): Promise<Pick<AiAttachment, "kind" | "content">> {
  if (blob.type === "application/pdf" || /\.pdf$/i.test(name)) {
    return { kind: "text", content: validateText(await extractPdfText(new Uint8Array(await blob.arrayBuffer()))) };
  }
  if (/^image\/(png|jpeg|gif|webp)$/i.test(blob.type)) return { kind: "image", content: await dataUrl(blob) };
  if (blob.type.startsWith("text/") || TEXT_EXT.test(name)) return { kind: "text", content: validateText(await blob.text()) };
  throw new Error("暂支持文本、PDF 和 PNG/JPEG/GIF/WebP 图片");
}
async function fromResource(item: ResourceItem): Promise<Pick<AiAttachment, "kind" | "content">> {
  const preview = await api.readResourcePreview(item.id);
  if (preview.kind === "text") return { kind: "text", content: validateText(preview.textContent ?? "") };
  const isText = item.mimeType.startsWith("text/") || TEXT_EXT.test(item.name);
  if (preview.kind !== "pdf" && preview.kind !== "image" && !(preview.kind === "unsupported" && isText && preview.previewUrl)) throw new Error("该资料无法读取为文本、PDF 或图片");
  if (preview.dataBase64) {
    const binary = atob(preview.dataBase64); const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return fromBlob(item.name, new Blob([bytes], { type: preview.mimeType }));
  }
  if (!preview.previewUrl) throw new Error("无法读取该资料");
  const response = await fetch(preview.previewUrl);
  if (!response.ok) throw new Error("读取资料失败");
  const blob = await response.blob();
  return fromBlob(item.name, new Blob([blob], { type: preview.mimeType }));
}

export function AiAttachments({ notes, resources, attachments, onChange, onBusyChange, disabled }: { notes: NoteSummary[]; resources: ResourceItem[]; attachments: AiAttachment[]; onChange(value: AiAttachment[]): void; onBusyChange(value: boolean): void; disabled: boolean }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"notes" | "resources">("notes");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const add = async (items: { id: string; name: string; load: () => Promise<Pick<AiAttachment, "kind" | "content">> }[]) => {
    setBusy(true); onBusyChange(true); setError("");
    const next = [...attachments]; const failures: string[] = [];
    for (const item of items) {
      if (next.some((existing) => existing.id === item.id)) continue;
      if (next.length >= 5) { failures.push("最多添加 5 个附件"); break; }
      try { next.push({ id: item.id, name: item.name, ...await item.load() }); }
      catch (cause) { failures.push(`${item.name}：${cause instanceof Error ? cause.message : String(cause)}`); }
    }
    onChange(next); setError(failures.join("；")); setBusy(false); onBusyChange(false);
  };
  const filteredNotes = notes.filter((item) => item.title.toLowerCase().includes(query.toLowerCase()));
  const filteredResources = resources.filter((item) => item.name.toLowerCase().includes(query.toLowerCase()));
  return <div className="mb-2 space-y-1.5">
    {attachments.length > 0 && <div className="flex flex-wrap gap-1">{attachments.map((item) => <span key={item.id} className="inline-flex max-w-full items-center gap-1 rounded border border-border bg-elevated px-1.5 py-1 text-[11px] text-fg-secondary"><FileTextIcon size={12} /><span className="truncate" title={item.name}>{item.name}</span><button type="button" disabled={busy || disabled} aria-label={`移除附件 ${item.name}`} onClick={() => onChange(attachments.filter((entry) => entry.id !== item.id))}><XIcon size={12} /></button></span>)}</div>}
    <input ref={fileRef} type="file" multiple className="hidden" accept=".txt,.md,.markdown,.csv,.tsv,.json,.xml,.yaml,.yml,.html,.css,.js,.ts,.py,.rs,.log,.pdf,image/png,image/jpeg,image/gif,image/webp" onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; void add(files.map((file) => ({ id: `file:${file.name}:${file.size}:${file.lastModified}`, name: file.name, load: () => fromBlob(file.name, file) }))); }} />
    <div className="flex items-center gap-2"><button type="button" disabled={disabled || busy} onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-fg-secondary disabled:opacity-50"><PlusIcon size={12} />本地文件</button><button type="button" disabled={disabled || busy} onClick={() => setOpen(!open)} aria-expanded={open} className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-fg-secondary disabled:opacity-50"><PlusIcon size={12} />知识库</button>{busy && <span role="status" className="inline-flex items-center gap-1 text-xs text-fg-muted"><SpinnerIcon size={12} />读取中…</span>}</div>
    {open && <div className="rounded border border-border bg-elevated p-2"><div className="mb-2 flex gap-2 text-xs"><button type="button" className={tab === "notes" ? "text-accent" : "text-fg-muted"} onClick={() => setTab("notes")}>笔记</button><button type="button" className={tab === "resources" ? "text-accent" : "text-fg-muted"} onClick={() => setTab("resources")}>资料</button></div><input aria-label="搜索知识库附件" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称" className="mb-1 w-full rounded border border-border bg-canvas px-2 py-1 text-xs" /><div className="scrollable max-h-36 overflow-y-auto">{tab === "notes" ? filteredNotes.map((note) => <button key={note.id} type="button" disabled={busy || attachments.some((entry) => entry.id === `note:${note.id}`)} className="block w-full truncate rounded px-2 py-1 text-left text-xs hover:bg-hover disabled:opacity-40" onClick={() => void add([{ id: `note:${note.id}`, name: note.title || "无标题笔记", load: async () => ({ kind: "text", content: validateText((await api.getNote(note.id)).content) }) }])}>{note.title || "无标题笔记"}</button>) : filteredResources.map((item) => <button key={item.id} type="button" disabled={busy || attachments.some((entry) => entry.id === `resource:${item.id}`)} className="block w-full truncate rounded px-2 py-1 text-left text-xs hover:bg-hover disabled:opacity-40" onClick={() => void add([{ id: `resource:${item.id}`, name: item.name, load: () => fromResource(item) }])}>{item.name}</button>)}</div></div>}
    {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
    {attachments.some((item) => item.kind === "image") && <p className="text-[10px] text-fg-muted">图片需要所选 AI 模型支持视觉输入。</p>}
  </div>;
}
