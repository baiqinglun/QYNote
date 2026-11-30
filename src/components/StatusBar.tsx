import type { SaveStatus } from "../lib/types";

interface StatusBarProps {
  status: SaveStatus | null;
  saveVersion: number;
}

/** 编辑器底部状态条：保存成功版本、保存失败 / 版本冲突提示。 */
export function StatusBar({ status, saveVersion }: StatusBarProps): JSX.Element {
  const tone =
    status?.level === "error"
      ? "border-red-200 bg-red-50 text-red-700"
      : status?.level === "ok"
        ? "border-green-200 bg-green-50 text-green-700"
        : "border-slate-200 bg-white text-slate-400";

  const text = status
    ? status.text
    : `当前已保存版本 v${saveVersion}（编辑后点击保存）`;

  return <div className={`border-t px-4 py-2 text-xs ${tone}`}>{text}</div>;
}
