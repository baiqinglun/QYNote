import { useState } from "react";
import { useRecoveryReport } from "../hooks";
import { AlertIcon, InfoIcon, XIcon } from "./Icons";

/**
 * 顶部恢复提示条（AC4/AC6）：
 * - 自动补提交 / 回滚 → 强调信息提示；
 * - 恢复冲突（文件哈希与新旧均不符）或错误 → 警示提示，列出涉及笔记；
 * - 支持手动收起本次提示。
 */
export function RecoveryBanner(): JSX.Element | null {
  const { data } = useRecoveryReport();
  const [dismissed, setDismissed] = useState(false);

  if (!data || dismissed) {
    return null;
  }

  const { committed, rolledBack, conflicts, errors } = data;
  const hasIssues = conflicts.length > 0 || errors.length > 0;
  const hasActions = committed.length > 0 || rolledBack.length > 0;
  if (!hasIssues && !hasActions) {
    return null;
  }

  const toneClass = hasIssues
    ? "border-warning/30 bg-warning-soft text-warning"
    : "border-accent/25 bg-accent-soft text-accent";

  return (
    <div
      className={`flex items-start justify-between gap-3 border-b px-4 py-2 text-xs ${toneClass}`}
      role="alert"
    >
      <div className="flex items-start gap-2 leading-relaxed">
        {hasIssues ? (
          <AlertIcon size={15} className="mt-0.5" />
        ) : (
          <InfoIcon size={15} className="mt-0.5" />
        )}
        <div className="space-y-0.5">
          {hasActions ? (
            <p>
              启动恢复已完成：自动补提交 {committed.length} 条，回滚 {rolledBack.length}{" "}
              条未完成的保存。
            </p>
          ) : null}
          {conflicts.length > 0 ? (
            <div className="font-medium">
              <p>恢复冲突：请先复制保存下列文件，再比较内容并手动恢复。</p>
              {conflicts.map((conflict) => (
                <p key={conflict.noteId}>
                  笔记 {conflict.noteId}：原文件 {conflict.targetPath}；临时文件 {conflict.temporaryPath}
                  {conflict.temporaryHash ? `（SHA-256：${conflict.temporaryHash}）` : "（不存在）"}。
                </p>
              ))}
            </div>
          ) : null}
          {errors.length > 0 ? (
            <p className="font-medium">恢复过程出错：{errors.join("；")}</p>
          ) : null}
        </div>
      </div>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label="关闭恢复提示"
        className="rounded p-0.5 opacity-75 transition-opacity hover:opacity-100"
      >
        <XIcon size={14} />
      </button>
    </div>
  );
}
