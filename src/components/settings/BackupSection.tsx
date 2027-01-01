import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLibraryInfo } from "../../hooks/useLibrary";
import { api } from "../../lib/api";
import { runExitFlushes } from "../../lib/autoSave";

const button = "rounded-md border border-border bg-subtle px-2.5 py-1 text-xs font-medium text-fg-secondary hover:bg-hover disabled:opacity-40";

export function BackupSection(): JSX.Element {
  const current = useLibraryInfo().data?.currentRoot;
  const backups = useQuery({
    queryKey: ["backups", current],
    queryFn: () => api.backupList(),
    enabled: Boolean(current),
    refetchInterval: 60_000,
  });
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  async function run(action: "create" | "export" | "restore", source?: string) {
    setNotice(null);
    setBusy("正在选择文件夹…");
    try {
      if (action === "restore") {
        const path = source ?? await api.pickLibraryFolder();
        if (!path) return;
        setBusy("请选择恢复副本的存放位置…");
        const destination = await api.pickLibraryFolder();
        if (!destination) return;
        setBusy("正在校验并恢复副本…");
        const restored = await api.backupRestore(path, destination);
        setNotice({ text: `已恢复到 ${restored}。请在项目文件夹中取消勾选迁移数据，再切换到该目录。副本已关闭自动同步和定时任务。`, error: false });
      } else {
        const destination = action === "export" ? await api.pickLibraryFolder() : null;
        if (action === "export" && !destination) return;
        setBusy("正在保存并备份，请稍候…");
        if (!(await runExitFlushes())) throw new Error("请先保存编辑中的内容");
        const path = await api.backupCreate(destination);
        setNotice({ text: `备份已保存到 ${path}`, error: false });
        await backups.refetch();
      }
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : "备份操作失败", error: true });
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="space-y-2 border-t border-border pt-4 text-xs text-fg-secondary">
      <h3 className="text-sm font-medium text-fg">整库备份与恢复</h3>
      <p>应用运行时每天自动备份一次，保留最近 7 份。手动备份长期保留。恢复会新建独立副本，当前库保持不变。</p>
      <p className="text-warning">备份含已保存的笔记、附件和配置，可能包含 AI、S3 等服务密钥。请妥善保管，仅从可信备份恢复。</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={!!busy} className={button} onClick={() => void run("create")}>立即备份</button>
        <button type="button" disabled={!!busy} className={button} onClick={() => void run("export")}>导出到文件夹…</button>
        <button type="button" disabled={!!busy} className={button} onClick={() => void run("restore")}>从备份文件夹恢复…</button>
      </div>
      {busy && <p role="status">{busy}</p>}
      {notice && <p role="status" className={notice.error ? "break-all text-danger" : "select-text break-all text-success"}>{notice.text}</p>}
      {backups.error && <p className="text-danger">{backups.error.message}</p>}
      {backups.data && (
        <>
          <p className="select-text break-all text-fg-muted">本地备份目录　{backups.data.directory}</p>
          {backups.data.entries.length === 0 && <p>当前库暂无本地备份。</p>}
          <ul className="max-h-40 space-y-1 overflow-auto">
            {backups.data.entries.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-1">
                <span>{entry.automatic ? "自动" : "手动"}　{new Date(entry.createdAt).toLocaleString()}</span>
                <button type="button" disabled={!!busy} className={button} onClick={() => void run("restore", entry.id)}>恢复到新目录…</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
