import { useEffect, useId, useState } from "react";
import { useDialogFocus } from "../hooks/useDialogFocus";

interface FootnoteDialogProps { isOpen: boolean; onCancel: () => void; onSave: (text: string) => boolean }

export function FootnoteDialog({ isOpen, onCancel, onSave }: FootnoteDialogProps): JSX.Element | null {
  const titleId = useId();
  const inputId = useId();
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { if (isOpen) { setValue(""); setError(""); } }, [isOpen]);
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) { event.preventDefault(); onCancel(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onCancel]);
  if (!isOpen) return null;
  const submit = () => {
    if (!value.trim()) { setError("请输入脚注内容"); return; }
    if (!onSave(value)) setError("编辑内容已变化，请取消后重试");
  };
  return (
    <div role="dialog" aria-modal="true" aria-labelledby={titleId} className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={onCancel} />
      <div ref={dialogRef} className="relative z-10 w-full max-w-md rounded-lg border border-border bg-elevated p-5 shadow-lg">
        <h2 id={titleId} className="text-base font-semibold text-fg">添加脚注</h2>
        <p className="mt-1 text-xs text-fg-muted">脚注编号会按正文引用顺序自动更新。</p>
        <label htmlFor={inputId} className="mt-4 block text-sm text-fg-secondary">脚注内容</label>
        <textarea id={inputId} value={value} onChange={(event) => { setValue(event.target.value); setError(""); }} onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); } }} rows={4} placeholder="输入脚注内容" className="mt-1.5 w-full resize-y rounded-md border border-border bg-canvas px-3 py-2 text-sm text-fg outline-none focus:border-accent" />
        {error ? <p role="alert" className="mt-2 text-xs text-danger">{error}</p> : null}
        <div className="mt-5 flex justify-end gap-2"><button type="button" onClick={onCancel} className="rounded-md px-3.5 py-1.5 text-sm text-fg-secondary hover:bg-hover">取消</button><button type="button" onClick={submit} className="rounded-md bg-accent px-3.5 py-1.5 text-sm font-medium text-accent-fg hover:opacity-90">添加脚注</button></div>
      </div>
    </div>
  );
}
