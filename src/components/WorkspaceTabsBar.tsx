import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { documentTabKey, WORKSPACE_TAB, type DocumentTab } from "../lib/workspaceTabs";
import { CardIcon, CanvasIcon, DiagramIcon, DocumentIcon, DrawioIcon, LayoutGridIcon, LockIcon, PanelLeftIcon, SketchIcon, TableIcon, XIcon } from "./Icons";
import type { NoteKind } from "../lib/types";

interface Props {
  onOpenNavigation?: () => void;
  tabs: readonly DocumentTab[];
  lockedTabs: ReadonlySet<string>;
  active: string;
  titleFor: (tab: DocumentTab) => string;
  noteKindFor: (id: string) => NoteKind | undefined;
  onActivate: (key: string) => void;
  onClose: (keys: string[]) => void;
  onToggleLock: (key: string) => void;
}

export function WorkspaceTabsBar({ onOpenNavigation, tabs, lockedTabs, active, titleFor, noteKindFor, onActivate, onClose, onToggleLock }: Props): JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLDivElement>());
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const dismiss = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setMenu(null); }
    };
    document.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("pointerdown", dismiss); window.removeEventListener("keydown", escape, true); };
  }, [menu]);
  useEffect(() => { if (menu && !tabs.some((tab) => documentTabKey(tab) === menu.key)) setMenu(null); }, [menu, tabs]);
  useEffect(() => {
    const container = scrollRef.current;
    const element = tabRefs.current.get(active);
    if (!container || !element) return;
    const viewport = container.getBoundingClientRect();
    const target = element.getBoundingClientRect();
    if (target.left < viewport.left) container.scrollLeft -= viewport.left - target.left;
    else if (target.right > viewport.right) container.scrollLeft += target.right - viewport.right;
  }, [active, tabs]);
  return (
    <nav aria-label="工作区标签页" className="workspace-tab-bar">
      {onOpenNavigation && (
        <button type="button" aria-label="展开侧栏" aria-haspopup="dialog" title="展开侧栏" className="workspace-tab-bar__navigation" onClick={onOpenNavigation}>
          <PanelLeftIcon size={16} />
        </button>
      )}
      <button type="button" aria-current={active === WORKSPACE_TAB ? "page" : undefined} onClick={() => onActivate(WORKSPACE_TAB)} className="workspace-tab workspace-tab__label text-[13px] font-medium">
        <span className="workspace-tab__icon"><LayoutGridIcon size={13} /></span>
        工作区
      </button>
      <div ref={scrollRef} className="workspace-tab-bar__documents">
      {tabs.map((tab) => {
        const key = documentTabKey(tab);
        const title = titleFor(tab);
        const isActive = active === key;
        const kind = tab.kind === "note" ? noteKindFor(tab.id) : undefined;
        const Icon = tab.kind === "canvas" ? CanvasIcon : tab.kind === "flowchart" ? DiagramIcon : tab.kind === "sketch" ? SketchIcon : tab.kind === "drawio" ? DrawioIcon : kind === "table" ? TableIcon : kind === "long" ? DocumentIcon : CardIcon;
        return <div key={key} onContextMenu={(event) => { event.preventDefault(); setMenu({ key, x: event.clientX, y: event.clientY }); }} ref={(element) => { if (element) tabRefs.current.set(key, element); else tabRefs.current.delete(key); }} className="workspace-tab" data-active={isActive}>
          <button type="button" aria-current={isActive ? "page" : undefined} title={title} onClick={() => onActivate(key)} className="workspace-tab__label text-[13px]">
            <span className="workspace-tab__icon" data-kind={kind}><Icon size={13} /></span>
            <span className="truncate">{title}</span>
          </button>
          {lockedTabs.has(key) ? <span title="已锁定" aria-label="已锁定" className="workspace-tab__lock"><LockIcon size={12} /></span> : <button type="button" aria-label={`关闭标签页 ${title}`} title="关闭标签页" onClick={() => onClose([key])} className="workspace-tab__close"><XIcon size={13} /></button>}
        </div>;
      })}
      </div>
      {menu && createPortal((() => {
        const index = tabs.findIndex((tab) => documentTabKey(tab) === menu.key);
        const closeable = (items: readonly DocumentTab[]) => items.map(documentTabKey).filter((key) => !lockedTabs.has(key));
        const actions = [
          { label: "关闭", keys: closeable(tabs.slice(index, index + 1)) },
          { label: "关闭其他", keys: closeable(tabs.filter((_, i) => i !== index)) },
          { label: "关闭左边所有", keys: closeable(tabs.slice(0, index)) },
          { label: "关闭右边所有", keys: closeable(tabs.slice(index + 1)) },
        ];
        return <div ref={menuRef} role="menu" aria-label="标签页操作" className="fixed z-[100] w-40 rounded-md border border-border bg-elevated p-1 text-xs shadow-lg" style={{ left: Math.max(4, Math.min(menu.x, window.innerWidth - 164)), top: Math.max(4, Math.min(menu.y, window.innerHeight - 190)) }}>
          {actions.map(({ label, keys }) => <button key={label} type="button" role="menuitem" disabled={!keys.length} className="block w-full rounded px-3 py-2 text-left text-fg-secondary hover:bg-hover disabled:opacity-40" onClick={() => { setMenu(null); onClose(keys); }}>{label}</button>)}
          <button type="button" role="menuitem" className="block w-full rounded border-t border-border-subtle px-3 py-2 text-left text-fg-secondary hover:bg-hover" onClick={() => { setMenu(null); onToggleLock(menu.key); }}>{lockedTabs.has(menu.key) ? "解除锁定" : "锁定"}</button>
        </div>;
      })(), document.body)}
    </nav>
  );
}
