import { useState, type KeyboardEvent } from "react";
import { displayShortcut, resetShortcuts, setShortcuts, shortcutFromEvent, SHORTCUT_ACTIONS, useShortcuts, type ShortcutAction } from "../../hooks/useShortcuts";
import { KeyboardIcon } from "../Icons";

export function ShortcutsSection(): JSX.Element {
  const bindings = useShortcuts();
  const [recording, setRecording] = useState<string | null>(null);
  const [newAction, setNewAction] = useState<ShortcutAction>("create-table");
  const [error, setError] = useState("");

  function record(event: KeyboardEvent<HTMLButtonElement>, id: string, action: ShortcutAction) {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") { setRecording(null); setError(""); return; }
    const combo = shortcutFromEvent(event.nativeEvent);
    if (!combo) { setError("请同时按住 Ctrl、⌘ 或 Alt 和一个按键。"); return; }
    if (bindings.some((binding) => binding.id !== id && binding.combo === combo)) {
      setError(`${displayShortcut(combo)} 已被使用，请选择其他组合。`);
      return;
    }
    const existing = bindings.some((binding) => binding.id === id);
    setShortcuts(existing ? bindings.map((binding) => binding.id === id ? { ...binding, combo } : binding) : [...bindings, { id, action, combo }]);
    setRecording(null);
    setError("");
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5"><KeyboardIcon size={15} className="text-accent" /><h3 className="text-sm font-medium text-fg">键盘快捷键</h3></div>
        <button type="button" className="text-xs text-fg-muted hover:text-accent" onClick={() => { resetShortcuts(); setRecording(null); setError(""); }}>恢复默认</button>
      </div>
      <p className="text-xs text-fg-muted">点击快捷键后按下新的组合键，按 Esc 取消。</p>
      <ul className="divide-y divide-border-subtle">
        {bindings.map((binding) => {
          const action = SHORTCUT_ACTIONS.find((item) => item.id === binding.action);
          if (!action) return null;
          return <li key={binding.id} className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3 py-2.5 text-sm">
            <div><div className="text-fg">{action.label}</div><div className="text-[11px] text-fg-muted">{action.scope}</div></div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <button type="button" aria-label={`修改${action.label}快捷键`} aria-pressed={recording === binding.id} onClick={() => { setRecording(binding.id); setError(""); }} onBlur={() => setRecording(null)} onKeyDown={(event) => { if (recording === binding.id) record(event, binding.id, binding.action); }} className="rounded-md border border-border bg-subtle px-2.5 py-1 font-mono text-xs text-fg hover:border-accent focus-visible:outline-accent">{recording === binding.id ? "按下组合键…" : displayShortcut(binding.combo)}</button>
              <button type="button" aria-label={`删除${action.label}快捷键 ${displayShortcut(binding.combo)}`} onClick={() => { setShortcuts(bindings.filter((item) => item.id !== binding.id)); setRecording(null); setError(""); }} className="rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover hover:text-danger">删除</button>
            </div>
          </li>;
        })}
      </ul>
      <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3">
        <label htmlFor="shortcut-action" className="text-sm text-fg">新增快捷键</label>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <select id="shortcut-action" value={newAction} onChange={(event) => { setNewAction(event.currentTarget.value as ShortcutAction); setRecording(null); setError(""); }} className="min-w-0 flex-1 rounded-md border border-border bg-canvas px-2 py-1.5 text-xs text-fg">{SHORTCUT_ACTIONS.map((action) => <option key={action.id} value={action.id}>{action.label}</option>)}</select>
          <button type="button" aria-label="录制新快捷键" aria-pressed={recording === "new"} onClick={() => { setRecording("new"); setError(""); }} onBlur={() => setRecording(null)} onKeyDown={(event) => { if (recording === "new") record(event, `custom-${crypto.randomUUID()}`, newAction); }} className="rounded-md border border-border bg-subtle px-2.5 py-1.5 text-xs text-fg hover:border-accent">{recording === "new" ? "按下组合键…" : "录制"}</button>
        </div>
      </div>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    </section>
  );
}
