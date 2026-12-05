import { useState } from "react";
import { normalizeTags, parseTags } from "../lib/format";
import { getColumnTypeLabel, parseResourceRelationId, toResourceRelationId, type TableCellValue, type TableColumn, type TableColumnType, type TableRow } from "../lib/tableDoc";
import type { NoteSummary, ResourceItem } from "../lib/types";
import { CompactDialog } from "./CompactDialog";
import { CalendarIcon, CheckSquareIcon, ChevronDownIcon, ExternalLinkIcon, HashIcon, LinkIcon, ListIcon, TableIcon, TagIcon, TypeIcon } from "./Icons";

function FieldIcon({ type }: { type: TableColumnType }): JSX.Element {
  const props = { size: 14, className: "text-table" };
  switch (type) {
    case "number": return <HashIcon {...props} />;
    case "select": return <ChevronDownIcon {...props} />;
    case "multiSelect": return <ListIcon {...props} />;
    case "tags": return <TagIcon {...props} />;
    case "checkbox": return <CheckSquareIcon {...props} />;
    case "date": return <CalendarIcon {...props} />;
    case "url": return <ExternalLinkIcon {...props} />;
    case "relation": return <LinkIcon {...props} />;
    default: return <TypeIcon {...props} />;
  }
}

interface Props {
  row: TableRow;
  columns: TableColumn[];
  notes: NoteSummary[];
  resources: ResourceItem[];
  currentNoteId: string;
  onCancel: () => void;
  onSave: (cells: Record<string, TableCellValue>) => void;
}

export function TableRowDialog({ row, columns, notes, resources, currentNoteId, onCancel, onSave }: Props): JSX.Element {
  const [cells, setCells] = useState<Record<string, TableCellValue>>(() => ({ ...row.cells }));
  const [tagDrafts, setTagDrafts] = useState<Record<string, string>>({});
  const [numberDrafts, setNumberDrafts] = useState<Record<string, string>>({});
  const [relationSearch, setRelationSearch] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [invalidColumnId, setInvalidColumnId] = useState<string | null>(null);
  const setCell = (id: string, value: TableCellValue) => setCells((prev) => ({ ...prev, [id]: value }));
  const fieldClass = "min-h-10 w-full rounded-lg border border-border bg-canvas px-3 py-2 text-sm text-fg shadow-sm transition-colors placeholder:text-fg-muted focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/30";
  const save = () => {
    const next = { ...cells };
    for (const col of columns) {
      if (col.type === "number" && col.id in numberDrafts) {
        const raw = (numberDrafts[col.id] ?? "").trim();
        if (raw !== "" && !Number.isFinite(Number(raw))) { setInvalidColumnId(col.id); setError("请输入有效数字。"); document.getElementById(`row-field-${col.id}`)?.focus(); return; }
        next[col.id] = raw === "" ? null : Number(raw);
      }
      if (col.type === "tags" && col.id in tagDrafts) next[col.id] = normalizeTags(parseTags(tagDrafts[col.id] ?? ""));
    }
    onSave(next);
  };
  return <CompactDialog label="编辑表格行" variant="card" className="table-row-dialog" onDismiss={onCancel}>
    <div className="space-y-3 p-4 sm:p-5">
      <div className="flex items-center gap-3 rounded-xl border border-table/20 bg-table-soft px-4 py-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-elevated text-table shadow-sm"><TableIcon size={19} /></span>
        <div className="min-w-0 flex-1"><p className="text-sm font-semibold text-fg">行属性</p><p className="mt-0.5 text-xs text-fg-secondary">修改后点击保存，更新此行的内容</p></div>
        <span className="shrink-0 rounded-full border border-table/20 bg-elevated px-2.5 py-1 text-xs font-medium text-table">{columns.length} 项</span>
      </div>
      {columns.map((col) => {
        const value = cells[col.id];
        const selected = Array.isArray(value) ? value : [];
        const toggle = (id: string, checked: boolean) => setCell(col.id, checked ? [...selected, id] : selected.filter((entry) => entry !== id));
        return <div key={col.id} className="grid grid-cols-1 items-start gap-x-4 gap-y-3 rounded-xl border border-border bg-elevated p-3.5 shadow-sm transition-colors focus-within:border-accent/50 min-[480px]:grid-cols-[minmax(7rem,10rem)_minmax(0,1fr)]">
          <div className="flex min-w-0 items-start gap-2.5 pt-0.5">
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-table-soft"><FieldIcon type={col.type} /></span>
            <div className="min-w-0"><label id={`row-label-${col.id}`} htmlFor={col.type === "multiSelect" || col.type === "relation" ? undefined : `row-field-${col.id}`} className="block break-words text-sm font-medium leading-5 text-fg">{col.name}</label><span className="mt-0.5 block text-xs text-fg-muted">{getColumnTypeLabel(col.type)}{col.hidden ? " · 隐藏列" : ""}</span></div>
          </div>
          <div className="min-w-0">
          {col.type === "checkbox" ? <label className="inline-flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-canvas px-3 text-sm text-fg transition-colors hover:bg-hover"><input id={`row-field-${col.id}`} type="checkbox" checked={value === true} onChange={(event) => setCell(col.id, event.target.checked)} className="h-4 w-4 accent-accent" /><span>{value === true ? "已勾选" : "未勾选"}</span></label>
            : col.type === "select" ? <select id={`row-field-${col.id}`} value={typeof value === "string" ? value : ""} onChange={(event) => setCell(col.id, event.target.value)} className={fieldClass}><option value="">（留空）</option>{typeof value === "string" && value && !col.options?.some((opt) => opt.id === value) ? <option value={value}>已删除的选项</option> : null}{col.options?.map((opt) => <option key={opt.id} value={opt.id}>{opt.label}</option>)}</select>
            : col.type === "multiSelect" ? <div id={`row-field-${col.id}`} role="group" aria-labelledby={`row-label-${col.id}`} className="flex min-h-10 flex-wrap items-center gap-2">{(col.options ?? []).map((opt) => <label key={opt.id} className={`inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-lg border px-3 text-xs transition-colors ${selected.includes(opt.id) ? "border-accent/40 bg-accent-soft text-accent" : "border-border bg-canvas text-fg-secondary hover:bg-hover"}`}><input type="checkbox" className="accent-accent" checked={selected.includes(opt.id)} onChange={(event) => toggle(opt.id, event.target.checked)} />{opt.label}</label>)}{selected.filter((id) => !col.options?.some((opt) => opt.id === id)).map((id) => <label key={id} className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-border px-3 text-xs text-fg-muted"><input type="checkbox" checked onChange={() => toggle(id, false)} />已删除选项（{id}）</label>)}{!col.options?.length && !selected.length && <span className="text-xs text-fg-muted">请先在列设置中添加选项</span>}</div>
            : col.type === "tags" ? <input id={`row-field-${col.id}`} className={fieldClass} value={tagDrafts[col.id] ?? selected.join(", ")} onChange={(event) => setTagDrafts((prev) => ({ ...prev, [col.id]: event.target.value }))} placeholder="使用逗号分隔标签" />
            : col.type === "relation" ? <div id={`row-field-${col.id}`} role="group" aria-labelledby={`row-label-${col.id}`} className="space-y-2">
              <input className={fieldClass} aria-label={`搜索${col.name}关联`} placeholder="搜索笔记或资料" value={relationSearch[col.id] ?? ""} onChange={(event) => setRelationSearch((prev) => ({ ...prev, [col.id]: event.target.value }))} />
              <div className="scrollable max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border bg-canvas p-2">
                {selected.filter((id) => { const res = parseResourceRelationId(id); return res ? !resources.some((item) => item.id === res) : id === currentNoteId || !notes.some((item) => item.id === id); }).map((id) => <label key={id} className="flex items-center gap-2 text-xs text-fg-muted"><input type="checkbox" checked onChange={() => toggle(id, false)} />{id === currentNoteId ? "当前表格" : "已删除的关联"}（{id}）</label>)}
                {[...notes.filter((item) => item.id !== currentNoteId).map((item) => ({ id: item.id, label: item.title, kind: "笔记" })), ...resources.map((item) => ({ id: toResourceRelationId(item.id), label: item.name, kind: "资料" }))].filter((item) => item.label.toLowerCase().includes((relationSearch[col.id] ?? "").trim().toLowerCase())).slice(0, 100).map((item) => <label key={item.id} className="flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-xs text-fg transition-colors hover:bg-hover"><input type="checkbox" className="accent-accent" checked={selected.includes(item.id)} onChange={(event) => toggle(item.id, event.target.checked)} /><span className="min-w-0 flex-1 truncate">{item.label}</span><span className="shrink-0 text-fg-muted">{item.kind}</span></label>)}
              </div><p className="text-[11px] text-fg-muted">已选 {selected.length} 项；候选项最多显示 100 条，可搜索查找。</p>
            </div>
            : col.type === "number" ? <><input id={`row-field-${col.id}`} type="text" inputMode="decimal" className={fieldClass} aria-invalid={invalidColumnId === col.id} aria-describedby={invalidColumnId === col.id ? `row-error-${col.id}` : undefined} value={numberDrafts[col.id] ?? (typeof value === "number" ? String(value) : "")} onChange={(event) => { setNumberDrafts((prev) => ({ ...prev, [col.id]: event.target.value })); if (invalidColumnId === col.id) { setInvalidColumnId(null); setError(""); } }} />{invalidColumnId === col.id && <p id={`row-error-${col.id}`} role="alert" className="mt-1.5 text-xs text-danger">{error}</p>}</>
            : col.type === "text" ? <textarea id={`row-field-${col.id}`} rows={3} className={`${fieldClass} resize-y`} value={typeof value === "string" ? value : ""} onChange={(event) => setCell(col.id, event.target.value)} />
            : <input id={`row-field-${col.id}`} type={col.type === "date" ? "date" : "text"} className={fieldClass} value={typeof value === "string" ? value : ""} onChange={(event) => setCell(col.id, event.target.value)} />}
          </div>
        </div>;
      })}
      <div className="sticky bottom-0 -mx-4 flex justify-end gap-2 border-t border-border-subtle bg-elevated px-4 py-3 sm:-mx-5 sm:px-5"><button type="button" onClick={onCancel} className="min-h-10 rounded-lg border border-border px-4 text-sm font-medium text-fg-secondary transition-colors hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">取消</button><button type="button" onClick={save} className="min-h-10 rounded-lg bg-accent px-5 text-sm font-semibold text-accent-fg shadow-sm transition-opacity hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">保存修改</button></div>
    </div>
  </CompactDialog>;
}
