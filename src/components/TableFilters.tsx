import { useEffect, useState } from "react";
import { createTableId, type TableColumn, type TableFilterRule, type TableSavedFilter } from "../lib/tableDoc";
import { FILTER_OPERATORS, operatorsForColumn } from "../lib/tableFilters";
import { ConfirmDialog } from "./ConfirmDialog";
import { CompactDialog } from "./CompactDialog";

interface Props {
  columns: TableColumn[];
  filters: TableSavedFilter[];
  onSave: (filter: TableSavedFilter) => void;
  onDelete: (id: string) => void;
  onApply: (rules: TableFilterRule[]) => void;
  onChoose: () => void;
}

function newRule(column: TableColumn | undefined): TableFilterRule {
  return { columnId: column?.id ?? "", operator: column ? operatorsForColumn(column)[0] ?? "contains" : "contains", value: column?.type === "checkbox" ? "true" : "" };
}

export function TableFilters({ columns, filters, onSave, onDelete, onApply, onChoose }: Props): JSX.Element {
  const [activeId, setActiveId] = useState("");
  const [editing, setEditing] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [rules, setRules] = useState<TableFilterRule[]>([]);
  const [error, setError] = useState("");
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [open, setOpen] = useState(false);
  const active = filters.find((filter) => filter.id === activeId);
  const deleteTarget = filters.find((filter) => filter.id === deleteId);
  useEffect(() => { onApply(editing ? rules : active?.rules ?? []); }, [editing, rules, active, onApply]);
  useEffect(() => {
    if (!menu) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(null); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu]);
  const startEditing = (filter?: TableSavedFilter) => {
    setEditingId(filter?.id ?? null);
    setName(filter?.name ?? "");
    setRules(filter ? filter.rules.map((rule) => ({ ...rule })) : [newRule(columns[0])]);
    setError(""); setEditing(true); setOpen(true); setMenu(null);
  };
  const control = "min-w-0 rounded border border-border bg-canvas px-2 py-1 text-xs text-fg";
  const button = "rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40";
  const dismiss = () => { setEditing(false); setError(""); setOpen(false); };
  return <div className="mt-2 border-t border-border-subtle pt-2">
    <div className="flex flex-wrap items-center gap-1.5" aria-label="表格筛选视图">
      <button type="button" className={button} aria-haspopup="dialog" onClick={() => startEditing()}>＋ 筛选器</button>
      <button type="button" className={`${button} ${!activeId ? "border-accent bg-accent-soft text-accent" : ""}`} aria-pressed={!activeId} onClick={() => { onChoose(); setActiveId(""); }}>全部行</button>
      {filters.map((filter) => <button key={filter.id} type="button" aria-pressed={activeId === filter.id} title="左键查看，右键编辑或删除" className={`${button} ${activeId === filter.id ? "border-accent bg-accent-soft text-accent" : ""}`} onClick={() => { onChoose(); setActiveId(filter.id); }} onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); setMenu({ id: filter.id, x: event.clientX, y: event.clientY }); }}>{filter.name}</button>)}
    </div>
    {menu && <div className="fixed inset-0 z-[70]" onClick={() => setMenu(null)} onContextMenu={(event) => { event.preventDefault(); setMenu(null); }}>
      <div role="menu" aria-label="筛选器操作" className="fixed w-32 rounded-lg border border-border bg-elevated p-1 shadow-lg" style={{ left: Math.max(8, Math.min(menu.x, window.innerWidth - 136)), top: Math.max(8, Math.min(menu.y, window.innerHeight - 90)) }}>
        <button type="button" role="menuitem" className="block w-full rounded px-3 py-1.5 text-left text-xs text-fg hover:bg-hover" onClick={(event) => { event.stopPropagation(); const target = filters.find((filter) => filter.id === menu.id); if (target) startEditing(target); else setMenu(null); }}>编辑</button>
        <button type="button" role="menuitem" className="block w-full rounded px-3 py-1.5 text-left text-xs text-danger hover:bg-danger-soft" onClick={(event) => { event.stopPropagation(); setDeleteId(menu.id); setMenu(null); }}>删除</button>
      </div>
    </div>}
    {open && <CompactDialog label={editingId ? "编辑筛选器" : "新建筛选器"} variant="card" onDismiss={dismiss}>
    <div className="space-y-3 p-4">
    {editing && <div className="space-y-2 rounded-md border border-border bg-elevated p-2.5">
      <input className={`${control} w-full`} value={name} onChange={(event) => setName(event.target.value)} placeholder="筛选器名称" aria-label="筛选器名称" />
      <p className="text-[11px] text-fg-muted">同时满足以下条件，结果会实时预览。</p>
      {rules.map((rule, index) => {
        const column = columns.find((entry) => entry.id === rule.columnId);
        const needsValue = rule.operator !== "is_empty" && rule.operator !== "is_not_empty";
        return <div key={index} className="flex flex-wrap items-center gap-1.5">
          <select className={`${control} flex-1`} value={rule.columnId} aria-label={`条件 ${index + 1} 的列`} onChange={(event) => { const col = columns.find((entry) => entry.id === event.target.value); setRules((prev) => prev.map((item, i) => i === index ? newRule(col) : item)); }}>
            {!column && <option value={rule.columnId}>列已删除</option>}{columns.map((col) => <option key={col.id} value={col.id}>{col.name}</option>)}
          </select>
          <select className={control} value={rule.operator} aria-label={`条件 ${index + 1} 的比较方式`} onChange={(event) => setRules((prev) => prev.map((item, i) => i === index ? { ...item, operator: event.target.value as TableFilterRule["operator"] } : item))}>
            {column && !operatorsForColumn(column).includes(rule.operator) && <option value={rule.operator}>类型已变更</option>}
            {(column ? operatorsForColumn(column) : [rule.operator]).map((operator) => <option key={operator} value={operator}>{FILTER_OPERATORS[operator]}</option>)}
          </select>
          {needsValue && (column?.type === "select" || column?.type === "multiSelect" ? <select className={`${control} flex-1`} value={rule.value} aria-label={`条件 ${index + 1} 的值`} onChange={(event) => setRules((prev) => prev.map((item, i) => i === index ? { ...item, value: event.target.value } : item))}><option value="">选择选项</option>{column.options?.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}</select> : column?.type === "checkbox" ? <select className={control} value={rule.value} aria-label={`条件 ${index + 1} 的值`} onChange={(event) => setRules((prev) => prev.map((item, i) => i === index ? { ...item, value: event.target.value } : item))}><option value="true">已勾选</option><option value="false">未勾选</option></select> : <input type={column?.type === "number" ? "number" : column?.type === "date" ? "date" : "text"} className={`${control} flex-1`} value={rule.value} aria-label={`条件 ${index + 1} 的值`} onChange={(event) => setRules((prev) => prev.map((item, i) => i === index ? { ...item, value: event.target.value } : item))} placeholder="输入筛选值" />)}
          <button type="button" className={button} aria-label={`删除条件 ${index + 1}`} onClick={() => setRules((prev) => prev.filter((_, i) => i !== index))}>×</button>
        </div>;
      })}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <div className="flex flex-wrap gap-1.5"><button type="button" className={button} onClick={() => setRules((prev) => [...prev, newRule(columns[0])])}>添加条件</button><button type="button" className={button} onClick={() => {
        if (!name.trim() || rules.length === 0 || rules.some((rule) => {
          const col = columns.find((item) => item.id === rule.columnId);
          if (!col || !operatorsForColumn(col).includes(rule.operator)) return true;
          if (rule.operator === "is_empty" || rule.operator === "is_not_empty") return false;
          if (!rule.value.trim()) return true;
          if (col.type === "select" || col.type === "multiSelect") return !col.options?.some((option) => option.id === rule.value);
          return col.type === "number" && !Number.isFinite(Number(rule.value));
        })) { setError("请输入名称，并完整填写至少一个有效条件。"); return; }
        const id = editingId ?? createTableId("filter");
        onSave({ id, name: name.trim(), rules }); setActiveId(id); setEditing(false); setError(""); setOpen(false);
      }}>保存筛选器</button><button type="button" className={button} onClick={dismiss}>取消</button></div>
    </div>}
    </div>
    </CompactDialog>}
    <ConfirmDialog isOpen={!!deleteTarget} title="删除筛选器？" description={`将删除筛选器「${deleteTarget?.name ?? ""}」，表格数据不会删除。`} onClose={() => setDeleteId(null)} actions={[{ label: "取消", variant: "ghost", onClick: () => setDeleteId(null) }, { label: "删除", variant: "danger", onClick: () => { if (deleteTarget) { onDelete(deleteTarget.id); if (activeId === deleteTarget.id) setActiveId(""); } setDeleteId(null); } }]} />
  </div>;
}
