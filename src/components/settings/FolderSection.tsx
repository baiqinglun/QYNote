import { useEffect, useState } from "react";
import {
  useLibraryInfo,
  useResetLibraryFolder,
  useSwitchLibraryFolder,
} from "../../hooks";
import { api } from "../../lib/api";
import { AlertIcon, CheckIcon, FolderOpenIcon, SpinnerIcon } from "../Icons";

interface FolderSectionProps {
  /** 弹窗打开中：控制查询与打开时的反馈重置 */
  isOpen: boolean;
  hasUnsavedChanges: boolean;
  onLibraryChanged: () => void;
}

type Feedback = { level: "ok" | "error"; text: string } | null;

/** 文件夹分区：库位置查看、切换与恢复默认。 */
export function FolderSection({
  isOpen,
  hasUnsavedChanges,
  onLibraryChanged,
}: FolderSectionProps): JSX.Element {
  const libraryQuery = useLibraryInfo(isOpen);
  const switchMutation = useSwitchLibraryFolder();
  const resetMutation = useResetLibraryFolder();

  const [draftPath, setDraftPath] = useState("");
  const [copyExisting, setCopyExisting] = useState(true);
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const info = libraryQuery.data;
  const isBusy = switchMutation.isPending || resetMutation.isPending || isPickingFolder;
  const trimmedDraft = draftPath.trim();
  const isSameAsCurrent =
    info !== undefined && trimmedDraft.toLowerCase() === info.currentRoot.trim().toLowerCase();

  useEffect(() => {
    if (isOpen && libraryQuery.data?.currentRoot) {
      setDraftPath(libraryQuery.data.currentRoot);
    }
  }, [isOpen, libraryQuery.data?.currentRoot]);

  const handlePickFolder = async () => {
    setFeedback(null);
    setIsPickingFolder(true);
    try {
      const picked = await api.pickLibraryFolder();
      if (picked) {
        setDraftPath(picked);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "选择文件夹失败";
      setFeedback({ level: "error", text: msg });
    } finally {
      setIsPickingFolder(false);
    }
  };

  const handleApplyFolder = async () => {
    if (trimmedDraft === "" || hasUnsavedChanges) {
      return;
    }
    setFeedback(null);
    try {
      const nextInfo = await switchMutation.mutateAsync({
        rootPath: trimmedDraft,
        copyExisting,
      });
      setDraftPath(nextInfo.currentRoot);
      setFeedback({
        level: "ok",
        text: copyExisting
          ? "已切换工作目录并移动全部数据，工作区已刷新"
          : "已切换项目文件夹，工作区数据已刷新",
      });
      onLibraryChanged();
    } catch (error) {
      const msg = error instanceof Error ? error.message : "切换项目文件夹失败";
      setFeedback({ level: "error", text: msg });
    }
  };

  const handleResetFolder = async () => {
    if (hasUnsavedChanges) {
      return;
    }
    setFeedback(null);
    try {
      const nextInfo = await resetMutation.mutateAsync(copyExisting);
      setDraftPath(nextInfo.currentRoot);
      setFeedback({
        level: "ok",
        text: copyExisting
          ? "已恢复默认目录并移动全部数据，工作区已刷新"
          : "已恢复默认项目文件夹，工作区已刷新",
      });
      onLibraryChanged();
    } catch (error) {
      const msg = error instanceof Error ? error.message : "恢复默认文件夹失败";
      setFeedback({ level: "error", text: msg });
    }
  };

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <FolderOpenIcon size={15} className="text-accent" />
          <h3 className="text-sm font-medium text-fg">项目文件夹</h3>
          {info ? (
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                info.isDefault ? "bg-subtle text-fg-secondary" : "bg-accent-soft text-accent"
              }`}
            >
              {info.isDefault ? "默认位置" : "自定义位置"}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          disabled={!info}
          onClick={() => void api.openLibraryFolder()}
          className="text-xs text-fg-muted transition-colors hover:text-accent disabled:opacity-40"
        >
          在文件管理器中打开
        </button>
      </div>

      {info ? (
        <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3 text-xs text-fg-secondary">
          <span>默认位置</span>
          <div className="min-w-0 break-all text-fg-muted" title={info.defaultRoot}>{info.defaultRoot}</div>
        </div>
      ) : null}

      <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3">
        <span className="pt-2 text-xs text-fg-secondary">项目文件夹</span>
        <div className="flex min-w-0 gap-1.5">
        <input
          type="text"
          value={draftPath}
          onChange={(event) => setDraftPath(event.target.value)}
          placeholder="输入或选择项目文件夹绝对路径…"
          aria-label="项目文件夹路径"
          disabled={isBusy}
          className="min-w-0 flex-1 rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none disabled:opacity-50"
        />
        <button
          type="button"
          disabled={isBusy}
          onClick={() => void handlePickFolder()}
          className="shrink-0 rounded-md border border-border bg-subtle px-2.5 py-1.5 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
        >
          {isPickingFolder ? "选择中…" : "浏览…"}
        </button>
        </div>
      </div>

      <label className="grid cursor-pointer grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3 text-xs text-fg-secondary">
        <span className="pt-0.5">迁移数据</span><span className="flex min-w-0 items-start gap-2">
        <input
          type="checkbox"
          checked={copyExisting}
          onChange={(event) => setCopyExisting(event.target.checked)}
          className="h-3.5 w-3.5 rounded border-border accent-accent"
        />
        <span>
          切换时将当前目录的全部数据移动到新文件夹（目标目录已有数据库时直接打开目标库，不覆盖原数据）
        </span></span>
      </label>

      {hasUnsavedChanges ? (
        <div className="flex items-center gap-1.5 rounded-md border border-warning/35 bg-warning-soft px-2.5 py-1.5 text-xs text-warning">
          <AlertIcon size={13} />
          <span>当前笔记有未保存更改，请先保存后再更换项目文件夹。</span>
        </div>
      ) : null}

      {feedback ? (
        <div
          className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs ${
            feedback.level === "ok"
              ? "border-success/30 bg-success-soft text-success"
              : "border-danger/30 bg-danger-soft text-danger"
          }`}
        >
          {feedback.level === "ok" ? <CheckIcon size={13} /> : <AlertIcon size={13} />}
          <span className="min-w-0 break-all">{feedback.text}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={isBusy || hasUnsavedChanges || info === undefined || info.isDefault}
          onClick={() => void handleResetFolder()}
          className="rounded-md border border-border bg-subtle px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
        >
          {resetMutation.isPending ? "恢复中…" : "恢复默认文件夹"}
        </button>

        <button
          type="button"
          disabled={isBusy || hasUnsavedChanges || trimmedDraft === "" || isSameAsCurrent}
          onClick={() => void handleApplyFolder()}
          className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {switchMutation.isPending ? <SpinnerIcon size={12} /> : null}
          <span>{switchMutation.isPending ? "切换中…" : "应用文件夹"}</span>
        </button>
      </div>
    </section>
  );
}
