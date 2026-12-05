import { useId, useRef, useState, type Dispatch, type KeyboardEvent, type SetStateAction } from "react";
import { useNotePropertyKeys } from "../hooks/useNoteInspector";
import { api } from "../lib/api";
import type { InlineLink } from "../lib/markdown";
import { splitPropertyLinks } from "../lib/propertyLinks";
import type { NoteProperty } from "../lib/types";
import { CheckSquareIcon, CalendarIcon, HashIcon, LinkIcon, TypeIcon, PlusIcon, TrashIcon } from "./Icons";

const fieldTypes = {
  text: { label: "文本", Icon: TypeIcon },
  url: { label: "网址", Icon: LinkIcon },
  date: { label: "日期", Icon: CalendarIcon },
  number: { label: "数字", Icon: HashIcon },
  checkbox: { label: "勾选", Icon: CheckSquareIcon },
};

const inputClass = "w-full min-w-0 rounded-md border border-border bg-canvas px-2 py-1.5 text-xs text-fg focus:border-accent focus:outline-none";
const labelClass = "block space-y-1 text-xs text-fg-secondary";
const valueClass = "whitespace-pre-wrap [overflow-wrap:anywhere]";
const MAX_SUGGESTIONS = 6;

interface PropertyNameInputProps {
  value: string;
  availableKeys: string[];
  autoFocus: boolean;
  onChange: (key: string) => void;
}

function PropertyNameInput({ value, availableKeys, autoFocus, onChange }: PropertyNameInputProps): JSX.Element {
  const listId = useId();
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const keyword = value.trim().toLowerCase();
  const suggestions = availableKeys.filter((key) => key.toLowerCase().includes(keyword)).slice(0, MAX_SUGGESTIONS);
  const showSuggestions = isOpen && suggestions.length > 0;

  function choose(key: string) {
    onChange(key);
    setIsOpen(false);
    setActiveIndex(-1);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!showSuggestions || event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setIsOpen(false);
      setActiveIndex(-1);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const last = suggestions.length - 1;
      setActiveIndex((index) => event.key === "ArrowDown"
        ? (index >= last ? 0 : index + 1)
        : (index <= 0 || index > last ? last : index - 1));
    } else if (event.key === "Enter" && suggestions[activeIndex] !== undefined) {
      event.preventDefault();
      choose(suggestions[activeIndex]);
    }
  }

  return (
    <div className="relative min-w-0">
      <label className={labelClass}><span>名称</span>
        <input
          autoFocus={autoFocus}
          className={inputClass}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={showSuggestions}
          aria-controls={showSuggestions ? listId : undefined}
          aria-activedescendant={showSuggestions && suggestions[activeIndex] !== undefined ? `${listId}-${activeIndex}` : undefined}
          autoComplete="off"
          placeholder="新属性"
          value={value}
          onFocus={() => setIsOpen(true)}
          onBlur={() => { setIsOpen(false); setActiveIndex(-1); }}
          onChange={(event) => {
            onChange(event.currentTarget.value);
            setIsOpen(true);
            setActiveIndex(-1);
          }}
          onKeyDown={handleKeyDown}
        />
      </label>
      {showSuggestions && (
        <ul id={listId} role="listbox" aria-label="已有属性" className="absolute inset-x-0 top-full z-10 mt-1 rounded-md border border-border bg-elevated p-1 shadow-md">
          {suggestions.map((key, index) => (
            <li key={key} id={`${listId}-${index}`} role="option" aria-selected={index === activeIndex} title={key}
              onMouseDown={(event) => event.preventDefault()} onClick={() => choose(key)}
              className={`cursor-pointer truncate rounded px-2 py-1.5 ${index === activeIndex ? "bg-accent-soft text-accent" : "text-fg hover:bg-hover"}`}>
              {key}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface NotePropertiesProps {
  properties: NoteProperty[];
  setProperties: Dispatch<SetStateAction<NoteProperty[]>>;
  onNavigateNote: (id: string) => void;
  onNavigateResource?: (id: string) => void;
}

export function NoteProperties({ properties, setProperties, onNavigateNote, onNavigateResource }: NotePropertiesProps): JSX.Element {
  const [editing, setEditing] = useState<number | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const propertyKeys = useNotePropertyKeys(editing !== null);
  const rowButtons = useRef<Array<HTMLButtonElement | null>>([]);
  const addButton = useRef<HTMLButtonElement>(null);

  function update(index: number, patch: Partial<NoteProperty>) {
    setProperties((rows) => rows.map((row, i) => i === index ? { ...row, ...patch } : row));
  }

  function add() {
    setEditing(properties.length);
    setProperties((rows) => [...rows, { key: "", type: "text", value: "" }]);
  }

  function close(index: number) {
    setEditing(null);
    requestAnimationFrame(() => rowButtons.current[index]?.focus());
  }

  function openLink(link: InlineLink) {
    setLinkError(null);
    if (link.type === "noteLink") onNavigateNote(link.noteId);
    else if (link.type === "resourceLink") onNavigateResource?.(link.resourceId);
    else void api.openExternalLink(link.href).catch((error: unknown) => {
      setLinkError(error instanceof Error ? error.message : "无法打开链接");
    });
  }

  return (
    <section aria-label="笔记字段" className="min-w-0 text-xs">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="font-medium text-fg-secondary">字段</h3>
        <button ref={addButton} type="button" onClick={add} className="inline-flex items-center gap-1 rounded px-2 py-1.5 text-accent hover:bg-accent-soft">
          <PlusIcon size={13} />添加属性
        </button>
      </div>
      <div className="divide-y divide-border-subtle border-y border-border-subtle">
        {properties.map((property, index) => {
          const { Icon } = fieldTypes[property.type];
          const name = property.key.trim() || "未命名属性";
          if (editing !== index) {
            const value = property.type === "checkbox" ? (property.value === "true" ? "已勾选" : "未勾选") : property.value;
            const parts = property.type === "url" || property.type === "text" ? splitPropertyLinks(value) : [value];
            const hasLinks = parts.some((part) => typeof part !== "string");
            return (
              <div key={index} className="grid grid-cols-[14px_minmax(0,4.5rem)_minmax(0,1fr)] items-baseline gap-2 rounded-sm px-1 leading-5 hover:bg-hover">
                <button ref={(element) => { rowButtons.current[index] = element; }}
                  type="button" aria-label={`编辑${name}，${value || "未填写"}`} onClick={() => setEditing(index)}
                  className={`grid items-baseline gap-2 rounded-sm py-2.5 text-left focus-visible:outline-accent ${hasLinks ? "col-span-2 grid-cols-[14px_minmax(0,1fr)]" : "col-span-3 grid-cols-[14px_minmax(0,4.5rem)_minmax(0,1fr)]"}`}>
                  <Icon size={13} className="self-start mt-1 text-fg-muted" />
                  <span className="break-words text-fg-secondary">{name}</span>
                  {!hasLinks && <span className={`${valueClass} ${value ? "text-fg" : "text-fg-muted"}`}>{value || "未填写"}</span>}
                </button>
                {hasLinks && (
                  <div className={`${valueClass} min-w-0 py-2.5 text-fg`}>
                    {parts.map((part, partIndex) => typeof part === "string" ? part : (
                      <button key={partIndex} type="button" title="按住 Ctrl 或 ⌘ 点击打开链接"
                        className={`${valueClass} inline max-w-full text-left text-accent underline underline-offset-2`}
                        onClick={(event) => {
                          if (event.ctrlKey || event.metaKey || event.detail === 0) openLink(part);
                          else setEditing(index);
                        }}>
                        {part.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          }
          const usedKeys = new Set(properties.filter((_, i) => i !== index).map((row) => row.key.trim()));
          const availableKeys = (propertyKeys.data ?? []).filter((key) => !usedKeys.has(key));
          return (
            <div key={index} className="space-y-2 bg-elevated px-2.5 py-3" onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                event.stopPropagation();
                close(index);
              }
            }}>
              <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-2">
                <PropertyNameInput value={property.key} availableKeys={availableKeys} autoFocus={property.key === ""}
                  onChange={(key) => update(index, { key })} />
                <label className={labelClass}><span>类型</span>
                  <select className={inputClass} value={property.type} onChange={(e) => update(index, { type: e.currentTarget.value as NoteProperty["type"] })}>
                    {Object.entries(fieldTypes).map(([type, { label }]) => <option key={type} value={type}>{label}</option>)}
                  </select>
                </label>
              </div>
              <label className={labelClass}><span>属性值</span>
                {property.type === "checkbox" ? (
                  <input autoFocus={property.key !== ""} type="checkbox" className="ms-2 accent-accent" checked={property.value === "true"} onChange={(e) => update(index, { value: String(e.currentTarget.checked) })} />
                ) : property.type === "text" ? (
                  <textarea autoFocus={property.key !== ""} rows={2} className={inputClass} value={property.value} onChange={(e) => update(index, { value: e.currentTarget.value })} />
                ) : (
                  <input autoFocus={property.key !== ""} type={property.type} className={inputClass} value={property.value} onChange={(e) => update(index, { value: e.currentTarget.value })} />
                )}
              </label>
              <div className="flex justify-between">
                <button type="button" aria-label={`删除${name}`} title="删除属性" className="rounded p-1.5 text-fg-muted hover:bg-danger-soft hover:text-danger" onClick={() => {
                  setEditing(null);
                  setProperties((rows) => rows.filter((_, i) => i !== index));
                  addButton.current?.focus();
                }}><TrashIcon size={14} /></button>
                <button type="button" className="rounded bg-accent-soft px-2.5 py-1 text-accent" onClick={() => close(index)}>完成</button>
              </div>
            </div>
          );
        })}
      </div>
      {linkError && <p role="alert" className="mt-2 text-danger">{linkError}</p>}
    </section>
  );
}
