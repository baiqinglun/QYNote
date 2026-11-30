import { useState } from "react";
import { useDeleteNote, useNote, useSaveNote } from "../hooks";
import { KIND_OPTIONS } from "../lib/constants";
import type { NoteDetail, NoteKind, SaveStatus } from "../lib/types";
import { AppError } from "../lib/types";
import { StatusBar } from "./StatusBar";

/** 解析标签输入：中英文逗号分隔、去空白、去重。 */
export function parseTags(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，]/)) {
    const trimmed = part.trim();
    if (trimmed === "" || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

interface NoteEditorContainerProps {
  id: string;
  onDeleted: () => void;
}

/**
 * 编辑器容器：负责加载详情并持有「保存状态消息」。
 * 内部编辑器以 `key={note.updatedAt}` 挂载——库中内容变化（保存成功或版本冲突
 * 重新拉取）时编辑器重挂载为最新内容，而状态消息保留在本容器不被重置。
 */
export function NoteEditorContainer({ id, onDeleted }: NoteEditorContainerProps): JSX.Element {
  const noteQuery = useNote(id);
  const [status, setStatus] = useState<SaveStatus | null>(null);

  if (noteQuery.isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center text-slate-400">加载中…</div>
    );
  }
  if (noteQuery.error || !noteQuery.data) {
    const message =
      noteQuery.error instanceof Error ? noteQuery.error.message : "未知错误";
    return (
      <div className="flex flex-1 items-center justify-center text-red-600">
        打开笔记失败：{message}
      </div>
    );
  }

  return (
    <NoteEditor
      key={noteQuery.data.updatedAt}
      note={noteQuery.data}
      status={status}
      onStatus={setStatus}
      onDeleted={onDeleted}
    />
  );
}

interface NoteEditorProps {
  note: NoteDetail;
  status: SaveStatus | null;
  onStatus: (status: SaveStatus | null) => void;
  onDeleted: () => void;
}

/** 编辑器：标题 / 类型（卡片可转长笔记）/ 标签 / 正文 / 保存 / 删除。 */
export function NoteEditor({ note, status, onStatus, onDeleted }: NoteEditorProps): JSX.Element {
  const [title, setTitle] = useState(note.title);
  const [kind, setKind] = useState<NoteKind>(note.kind);
  const [content, setContent] = useState(note.content);
  const [tagsText, setTagsText] = useState(note.tags.join("，"));
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const saveMutation = useSaveNote();
  const deleteMutation = useDeleteNote();

  const handleSave = () => {
    onStatus(null);
    saveMutation.mutate(
      {
        id: note.id,
        baseVersion: note.saveVersion,
        title,
        kind,
        content,
        tags: parseTags(tagsText),
      },
      {
        onSuccess: (result) => {
          onStatus({ level: "ok", text: `已保存 v${result.saveVersion}` });
        },
        onError: (error) => {
          if (error instanceof AppError && error.code === "VERSION_CONFLICT") {
            onStatus({
              level: "error",
              text: `版本冲突：这条笔记已在库中被更新到 v${error.currentVersion ?? "?"}，编辑器已刷新为最新内容，请在此基础上修改后重新保存。`,
            });
          } else {
            const message = error instanceof Error ? error.message : "未知错误";
            onStatus({ level: "error", text: `保存失败：${message}` });
          }
        },
      },
    );
  };

  const handleDelete = () => {
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    deleteMutation.mutate(note.id, { onSuccess: onDeleted });
  };

  const handleKindChange = (value: string) => {
    const option = KIND_OPTIONS.find((entry) => entry.value === value);
    if (option) {
      setKind(option.value);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b border-slate-200 bg-white px-4 py-2">
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="标题"
          className="min-w-0 flex-1 rounded border border-slate-200 px-2 py-1.5 text-sm focus:border-blue-400 focus:outline-none"
        />
        <select
          value={kind}
          onChange={(event) => handleKindChange(event.target.value)}
          className="rounded border border-slate-200 px-2 py-1.5 text-sm"
          aria-label="笔记类型"
        >
          {KIND_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <input
          value={tagsText}
          onChange={(event) => setTagsText(event.target.value)}
          placeholder="标签（逗号分隔）"
          className="w-48 rounded border border-slate-200 px-2 py-1.5 text-sm focus:border-blue-400 focus:outline-none"
        />
        <button
          type="button"
          onClick={handleSave}
          disabled={saveMutation.isPending}
          className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-700 disabled:opacity-50"
        >
          {saveMutation.isPending ? "保存中…" : "保存"}
        </button>
        <button
          type="button"
          onClick={handleDelete}
          disabled={deleteMutation.isPending}
          className={`rounded px-3 py-1.5 text-sm disabled:opacity-50 ${
            confirmingDelete
              ? "bg-red-600 text-white hover:bg-red-700"
              : "border border-slate-200 text-slate-600 hover:bg-slate-100"
          }`}
        >
          {confirmingDelete ? "确认删除？" : "删除"}
        </button>
      </div>
      <textarea
        value={content}
        onChange={(event) => setContent(event.target.value)}
        placeholder="Markdown 正文…（链接格式：[标题](./目标笔记UUID.md)）"
        className="min-h-0 flex-1 resize-none bg-white p-4 font-mono text-sm focus:outline-none"
        spellCheck={false}
      />
      <StatusBar status={status} saveVersion={note.saveVersion} />
    </div>
  );
}
