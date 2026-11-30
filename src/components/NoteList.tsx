import { useState } from "react";
import { useCreateNote, useNotes } from "../hooks";
import { KIND_LABELS } from "../lib/constants";
import type { NoteKind, NoteSummary } from "../lib/types";

const KIND_FILTERS: { value: NoteKind | "all"; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "card", label: KIND_LABELS.card },
  { value: "long", label: KIND_LABELS.long },
];

function formatTime(iso: string): string {
  return iso.replace("T", " ").slice(0, 19);
}

interface NoteListProps {
  selectedId: string | null;
  onSelect: (id: string) => void;
}

/** 左栏：类型过滤 tab + 新建按钮 + 笔记列表。 */
export function NoteList({ selectedId, onSelect }: NoteListProps): JSX.Element {
  const [filter, setFilter] = useState<NoteKind | "all">("all");
  const notesQuery = useNotes(filter === "all" ? undefined : filter);
  const createMutation = useCreateNote();

  const handleCreate = (kind: NoteKind) => {
    const title = kind === "card" ? "新建卡片" : "新建长笔记";
    createMutation.mutate({ kind, title }, { onSuccess: (note) => onSelect(note.id) });
  };

  const notes: NoteSummary[] = notesQuery.data ?? [];
  const loadError = notesQuery.error;

  return (
    <>
      <div className="space-y-2 border-b border-slate-200 p-3">
        <div className="flex gap-2">
          <button
            type="button"
            className="flex-1 rounded bg-blue-600 px-2 py-1.5 text-sm text-white hover:bg-blue-700 disabled:opacity-50"
            onClick={() => handleCreate("card")}
            disabled={createMutation.isPending}
          >
            新建卡片
          </button>
          <button
            type="button"
            className="flex-1 rounded bg-slate-700 px-2 py-1.5 text-sm text-white hover:bg-slate-800 disabled:opacity-50"
            onClick={() => handleCreate("long")}
            disabled={createMutation.isPending}
          >
            新建长笔记
          </button>
        </div>
        <div className="flex gap-1">
          {KIND_FILTERS.map((entry) => (
            <button
              key={entry.value}
              type="button"
              className={`rounded px-2 py-1 text-xs ${
                filter === entry.value
                  ? "bg-slate-800 text-white"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200"
              }`}
              onClick={() => setFilter(entry.value)}
            >
              {entry.label}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto p-2" style={{ scrollbarGutter: "stable" }}>
        {notesQuery.isLoading ? (
          <p className="p-2 text-sm text-slate-400">加载中…</p>
        ) : notes.length === 0 ? (
          <p className="p-2 text-sm text-slate-400">还没有笔记，先新建一条。</p>
        ) : (
          <ul className="space-y-1">
            {notes.map((note) => (
              <li key={note.id}>
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelect(note.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onSelect(note.id);
                    }
                  }}
                  className={`cursor-pointer rounded px-2 py-2 ${
                    selectedId === note.id
                      ? "bg-blue-50 ring-1 ring-blue-300"
                      : "hover:bg-slate-100"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium">{note.title}</span>
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                      {KIND_LABELS[note.kind]}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    v{note.saveVersion} · {formatTime(note.updatedAt)}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
        {loadError ? (
          <p className="p-2 text-sm text-red-600">
            加载失败：{loadError instanceof Error ? loadError.message : "未知错误"}
          </p>
        ) : null}
      </div>
    </>
  );
}
