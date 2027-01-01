import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { KIND_LABELS } from "../lib/constants";
import { formatFullLocalTime } from "../lib/format";
import type { LocalDraft } from "../lib/types";
import { activeDraftKeys, setPendingRestore } from "../hooks/useAutoSave";
import { ConfirmDialog } from "./ConfirmDialog";
import { AlertIcon } from "./Icons";

interface DraftRecoveryProps {
  /** 打开指定笔记；调用方应保证当前编辑器重新挂载以读取草稿 */
  onOpenNote: (draft: LocalDraft) => void;
}

/** 启动或返回时提示上次异常退出遗留的本地草稿，可恢复、导出或丢弃。 */
export function DraftRecovery({ onOpenNote }: DraftRecoveryProps): JSX.Element | null {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["local-drafts"],
    queryFn: () => api.listDrafts(),
    refetchInterval: 15_000,
  });
  const notesQuery = useQuery({
    queryKey: ["notes", null],
    queryFn: () => api.listNotes(),
  });
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState("");
  const [discard, setDiscard] = useState<LocalDraft | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    const refresh = () => void queryClient.invalidateQueries({ queryKey: ["local-drafts"] });
    window.addEventListener("qynote-drafts", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("qynote-drafts", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [queryClient]);

  const active = activeDraftKeys();
  const items = (query.data?.items ?? []).filter((draft) => !active.has(draft.key));
  const noteIds = new Set((notesQuery.data ?? []).map((note) => note.id));
  const unreadable = query.data?.unreadable ?? 0;

  if (items.length === 0 && unreadable === 0 && !notice) {
    return null;
  }

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["local-drafts"] });

  const exportDraft = async (draft: LocalDraft) => {
    setNotice(null);
    setBusy(draft.key);
    try {
      const folder = await api.pickLibraryFolder();
      if (!folder) return;
      const path = await api.exportDraft(folder, draft);
      setNotice({ text: `草稿已导出到 ${path}`, error: false });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "导出草稿失败", error: true });
    } finally {
      setBusy("");
    }
  };

  const discardDraft = async () => {
    if (!discard || !query.data) return;
    setBusy(discard.key);
    try {
      await api.storeDraft(query.data.libraryId, discard.key, null);
      setDiscard(null);
      await refresh();
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "丢弃草稿失败", error: true });
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="border-b border-warning/30 bg-warning-soft px-4 py-2 text-xs text-warning" role="alert">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2 leading-relaxed">
          <AlertIcon size={15} className="mt-0.5 shrink-0" />
          <div className="min-w-0 space-y-1">
            <p>
              {items.length > 0
                ? `发现 ${items.length} 份未保存的本地草稿，可能是上次异常退出时留下的。`
                : "本地草稿目录中有无法读取的文件。"}
            </p>
            {unreadable > 0 && <p>有 {unreadable} 个草稿文件无法读取，可在项目库的 .drafts 目录中检查。</p>}
            {notice && (
              <p role="status" className={notice.error ? "break-all text-danger" : "select-text break-all text-fg"}>
                {notice.text}
              </p>
            )}
            {expanded && items.length > 0 && (
              <ul className="mt-1.5 space-y-1.5">
                {items.map((draft) => {
                  const exists = noteIds.has(draft.noteId);
                  return (
                    <li key={draft.key} className="rounded-md border border-border bg-elevated p-2 text-fg-secondary">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate font-medium text-fg">
                            {draft.title.trim() || "（无标题）"}{" "}
                            <span className="text-[10px] font-normal text-fg-muted">{KIND_LABELS[draft.kind]}</span>
                          </p>
                          <p className="text-[10px] text-fg-muted">
                            {formatFullLocalTime(draft.savedAt)} · {draft.content.length} 字符
                          </p>
                          {!exists && (
                            <p className="text-[10px] text-warning">原笔记已不在库中，只能导出或丢弃。</p>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            disabled={!exists || busy !== ""}
                            onClick={() => { setPendingRestore(draft); onOpenNote(draft); }}
                            className="rounded border border-border bg-subtle px-2 py-0.5 text-[11px] font-medium text-fg hover:bg-hover disabled:opacity-40"
                          >
                            恢复编辑
                          </button>
                          <button
                            type="button"
                            disabled={busy !== ""}
                            onClick={() => void exportDraft(draft)}
                            className="rounded border border-border bg-subtle px-2 py-0.5 text-[11px] font-medium text-fg hover:bg-hover disabled:opacity-40"
                          >
                            导出
                          </button>
                          <button
                            type="button"
                            disabled={busy !== ""}
                            onClick={() => setDiscard(draft)}
                            className="rounded border border-border bg-subtle px-2 py-0.5 text-[11px] font-medium text-danger hover:bg-hover disabled:opacity-40"
                          >
                            丢弃
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
        {items.length > 0 && (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="shrink-0 rounded border border-warning/40 px-2 py-0.5 text-[11px] font-medium"
          >
            {expanded ? "收起" : "查看草稿"}
          </button>
        )}
      </div>
      <ConfirmDialog
        isOpen={discard !== null}
        isLoading={busy !== ""}
        title={`丢弃「${discard?.title?.trim() || "（无标题）"}」的草稿？`}
        description="丢弃后这份未保存的草稿将无法恢复；已保存到笔记库的内容不受影响。"
        onClose={() => setDiscard(null)}
        actions={[
          { label: "取消", variant: "secondary", onClick: () => setDiscard(null) },
          { label: "丢弃草稿", variant: "danger", onClick: () => void discardDraft() },
        ]}
      />
    </div>
  );
}
