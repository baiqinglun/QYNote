import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { KIND_LABELS } from "../../lib/constants";
import { formatFullLocalTime } from "../../lib/format";
import { BackupSection } from "./BackupSection";

const button = "rounded-md border border-border bg-subtle px-2.5 py-1 text-xs font-medium text-fg-secondary hover:bg-hover disabled:opacity-40";

/** 数据保护：30 天回收站 + 整库本地/导出备份（恢复只新建独立副本）。 */
export function ProtectionSection({ isOpen }: { isOpen: boolean }): JSX.Element {
  const queryClient = useQueryClient();
  const trash = useQuery({
    queryKey: ["deleted-notes"],
    queryFn: () => api.listDeletedNotes(),
    enabled: isOpen,
  });
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  const restore = async (id: string, title: string) => {
    setBusy(id);
    setNotice(null);
    try {
      await api.restoreDeletedNote(id);
      setNotice({ text: `已恢复「${title || "（无标题）"}」，可在笔记列表中打开。`, error: false });
      for (const key of ["notes", "note-cards", "deleted-notes", "tags", "templates", "note-links", "resource-backlinks", "resource-reference-counts"]) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
      void queryClient.invalidateQueries({ queryKey: ["note"] });
      void queryClient.invalidateQueries({ queryKey: ["note-changelog"] });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "恢复失败", error: true });
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="space-y-4">
      <section className="space-y-2 text-xs text-fg-secondary">
        <h3 className="text-sm font-medium text-fg">回收站</h3>
        <p>删除的笔记与表格在此保留 30 天，期间可恢复；恢复后引用链接重新生效。同一笔记再次删除会生成新的回收站条目。</p>
        {trash.error && <p className="text-danger">{trash.error.message}</p>}
        {trash.data && trash.data.length === 0 && <p>回收站为空。</p>}
        {trash.data && trash.data.length > 0 && (
          <ul className="max-h-56 space-y-1 overflow-auto">
            {trash.data.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-elevated px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium text-fg">{item.title || "（无标题）"}</p>
                  <p className="text-[10px] text-fg-muted">
                    {KIND_LABELS[item.kind]} · 删除于 {formatFullLocalTime(item.deletedAt)}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy !== ""}
                  onClick={() => void restore(item.id, item.title)}
                  className={button}
                >
                  {busy === item.id ? "恢复中…" : "恢复"}
                </button>
              </li>
            ))}
          </ul>
        )}
        {notice && (
          <p role="status" className={notice.error ? "break-all text-danger" : "break-all text-success"}>
            {notice.text}
          </p>
        )}
      </section>
      <BackupSection />
    </div>
  );
}
