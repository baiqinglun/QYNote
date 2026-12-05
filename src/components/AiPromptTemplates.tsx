import { useEffect, useMemo, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { promptParameters, readPromptTemplates, renderPrompt, clearLegacyPromptTemplates, type AiPromptTemplate } from "../lib/aiPromptTemplates";
import { api } from "../lib/api";
import { ConfirmDialog } from "./ConfirmDialog";

export function AiPromptTemplates({ onInsert, onClose }: { onInsert: (text: string) => void; onClose: () => void }): JSX.Element {
  const [templates, setTemplates] = useState<AiPromptTemplate[]>([]);
  const [busy, setBusy] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const selected = templates.find((item) => item.id === selectedId);
  const parameters = useMemo(() => promptParameters(selected?.content ?? ""), [selected?.content]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | undefined;
    const refresh = async () => {
      try {
        const existing = await api.aiPromptTemplatesList();
        const legacy = readPromptTemplates();
        for (const item of legacy) {
          const same = existing.find((entry) => entry.id === item.id);
          if (same && (same.name !== item.name || same.content !== item.content)) {
            throw new Error("发现同 ID 的不同模板，本地旧模板已保留，请先处理冲突。");
          }
          if (!same) await api.aiPromptTemplatesSave(item, true);
        }
        const loaded = legacy.length ? await api.aiPromptTemplatesList() : existing;
        if (legacy.some((item) => !loaded.some((entry) => entry.id === item.id && entry.name === item.name && entry.content === item.content))) {
          throw new Error("迁移时模板发生冲突，本地旧模板已保留。");
        }
        if (legacy.length) clearLegacyPromptTemplates();
        if (!cancelled) setTemplates(loaded);
      } catch (err) { if (!cancelled) setError(`读取或迁移提示词模板失败：${err instanceof Error ? err.message : String(err)}`); }
      finally { if (!cancelled) setBusy(false); }
    };
    void refresh();
    void listen<{ stage: string }>("sync://progress", ({ payload }) => {
      if (payload.stage === "done" || payload.stage === "error") void refresh();
    }).then((stop) => { if (cancelled) stop(); else unlisten = stop; }).catch(() => {});
    return () => { cancelled = true; unlisten?.(); };
  }, []);
  const beginEdit = (item?: AiPromptTemplate) => {
    setSelectedId(item?.id ?? null); setName(item?.name ?? ""); setContent(item?.content ?? ""); setEditing(true); setError("");
  };
  const save = async () => {
    if (!name.trim() || !content.trim()) { setError("请填写模板名称和提示词内容。"); return; }
    const item = { id: selectedId ?? crypto.randomUUID(), name: name.trim(), content };
    setBusy(true);
    try {
      await api.aiPromptTemplatesSave(item);
      setTemplates(await api.aiPromptTemplatesList());
      setSelectedId(item.id); setValues({}); setEditing(false); setError("");
    } catch (err) { setError(`保存失败：${err instanceof Error ? err.message : String(err)}`); }
    finally { setBusy(false); }
  };
  const inputClass = "w-full rounded-md border border-border bg-canvas px-2 py-1.5 text-xs text-fg focus:border-accent focus:outline-none";
  const actionClass = "rounded-md border border-border px-2 py-1 text-xs text-fg-secondary hover:bg-hover hover:text-fg";
  return <div className="scrollable mb-2 max-h-[min(60vh,32rem)] overflow-y-auto rounded-lg border border-border bg-elevated p-2.5">
    <div className="mb-2 flex items-center justify-between"><span className="text-xs font-semibold text-fg">提示词模板</span><div className="flex gap-1"><button type="button" disabled={busy} className={actionClass} onClick={() => beginEdit()}>新建</button><button type="button" className={actionClass} onClick={onClose} aria-label="关闭提示词模板">关闭</button></div></div>
    {error && <p role="alert" className="mb-2 text-xs text-danger">{error}</p>}
    {editing ? <div className="space-y-2">
      <input className={inputClass} value={name} onChange={(event) => setName(event.target.value)} placeholder="模板名称" aria-label="模板名称" />
      <textarea className={`${inputClass} min-h-24 resize-y`} value={content} onChange={(event) => setContent(event.target.value)} placeholder="输入提示词，例如：请按 {{格式}} 总结 {{主题}}" aria-label="模板提示词" />
      <p className="text-[11px] text-fg-muted">用 {"{{参数名}}"} 标记需要填写的内容；不含参数的提示词也可以直接使用。</p>
      <div className="flex gap-2"><button type="button" disabled={busy} className={actionClass} onClick={() => void save()}>保存模板</button><button type="button" className={actionClass} onClick={() => { setEditing(false); setError(""); }}>取消</button></div>
    </div> : <>
      <select className={inputClass} value={selectedId ?? ""} onChange={(event) => { setSelectedId(event.target.value || null); setValues({}); setError(""); }} aria-label="选择提示词模板">
        <option value="">{busy ? "正在读取…" : templates.length ? "选择模板或提示词…" : "暂无模板，请先新建"}</option>
        {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      {selected && <div className="mt-2 space-y-2">
        <p className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded bg-subtle px-2 py-1.5 text-xs text-fg-secondary">{selected.content}</p>
        {parameters.map((param) => <label key={param} className="block text-[11px] text-fg-muted">{param}<input className={`${inputClass} mt-1`} value={values[param] ?? ""} onChange={(event) => setValues((prev) => ({ ...prev, [param]: event.target.value }))} /></label>)}
        <div className="flex flex-wrap gap-1.5"><button type="button" className={actionClass} onClick={() => {
          if (parameters.some((param) => !(values[param] ?? "").trim())) { setError("请先填写所有模板参数。"); return; }
          onInsert(renderPrompt(selected.content, values)); onClose();
        }}>填入对话</button><button type="button" className={actionClass} onClick={() => beginEdit(selected)}>编辑</button><button type="button" className={actionClass} onClick={() => setDeleting(true)}>删除</button></div>
      </div>}
    </>}
    <ConfirmDialog isOpen={deleting && !!selected} title="删除提示词模板？" description={`将删除「${selected?.name ?? ""}」，此操作无法撤销。`} isLoading={busy} onClose={() => setDeleting(false)} actions={[{ label: "取消", variant: "ghost", onClick: () => setDeleting(false) }, { label: "删除", variant: "danger", onClick: () => { if (!selected) return; setBusy(true); void api.aiPromptTemplatesDelete(selected.id).then(() => { setTemplates((prev) => prev.filter((item) => item.id !== selected.id)); setSelectedId(null); setDeleting(false); setError(""); }).catch((err: unknown) => setError(`删除失败：${err instanceof Error ? err.message : String(err)}`)).finally(() => setBusy(false)); } }]} />
  </div>;
}
