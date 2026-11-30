import { useRecoveryReport } from "../hooks";

/**
 * 顶部恢复提示条（AC4/AC6）：
 * - 自动补提交 / 回滚 → 蓝色信息；
 * - 恢复冲突（文件哈希与新旧均不符）→ 黄色警示，列出涉及笔记；
 * - 恢复过程错误 → 红色错误。
 */
export function RecoveryBanner(): JSX.Element | null {
  const { data } = useRecoveryReport();
  if (!data) {
    return null;
  }
  const { committed, rolledBack, conflicts, errors } = data;
  const hasIssues = conflicts.length > 0 || errors.length > 0;
  const hasActions = committed.length > 0 || rolledBack.length > 0;
  if (!hasIssues && !hasActions) {
    return null;
  }

  return (
    <div
      className={`space-y-1 px-4 py-2 text-xs ${
        conflicts.length > 0 || errors.length > 0
          ? "bg-amber-50 text-amber-800"
          : "bg-blue-50 text-blue-700"
      }`}
      role="alert"
    >
      {hasActions ? (
        <p>
          启动恢复已完成：自动补提交 {committed.length} 条，回滚 {rolledBack.length}{" "}
          条未完成的保存。
        </p>
      ) : null}
      {conflicts.length > 0 ? (
        <p className="font-medium">
          恢复冲突：{conflicts.length} 条笔记的文件内容与保存记录不一致，已保留现有文件、未自动修改（涉及：
          {conflicts.map((conflict) => conflict.noteId).join("、")}）。
        </p>
      ) : null}
      {errors.length > 0 ? (
        <p className="font-medium">恢复过程出错：{errors.join("；")}</p>
      ) : null}
    </div>
  );
}
