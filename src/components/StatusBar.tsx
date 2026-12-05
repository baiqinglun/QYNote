import type { SaveStatus } from "../lib/types";
import { AlertIcon, CheckIcon } from "./Icons";

interface StatusBarProps {
  status: SaveStatus | null;
  saveVersion: number;
  isDirty: boolean;
  charCount: number;
  lineCount: number;
  metaLabel?: string;
  autoSaveEnabled?: boolean;
}

/** 编辑器底部状态条：左侧保存反馈，右侧单段字数摘要（行数与版本收进 hover title）。 */
export function StatusBar({
  status,
  saveVersion,
  isDirty,
  charCount,
  lineCount,
  metaLabel,
  autoSaveEnabled = false,
}: StatusBarProps): JSX.Element {
  const isError = status?.level === "error";
  const isOk = !isDirty && status?.level === "ok";
  const showDirty = isDirty && !autoSaveEnabled;

  const barTone = isError
    ? "border-danger/30 bg-danger-soft text-danger"
    : showDirty
      ? "border-warning/30 bg-warning-soft text-warning"
      : isOk
        ? "border-success/25 bg-success-soft text-success"
        : "border-border-subtle bg-list/70 text-fg-muted";

  const statsTitle = metaLabel
    ? `${metaLabel} · 版本 v${saveVersion}`
    : `共 ${charCount} 字 · ${lineCount} 行 · 版本 v${saveVersion}`;

  return (
    <footer
      className={`flex h-8 shrink-0 items-center justify-between gap-4 border-t px-4 text-[11px] transition-colors ${barTone}`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {isError ? (
          <>
            <AlertIcon size={13} />
            <span className="truncate font-medium">{status?.text}</span>
          </>
        ) : showDirty ? (
          <>
            <span className="h-1.5 w-1.5 rounded-full bg-warning" aria-hidden="true" />
            <span>有未保存更改</span>
          </>
        ) : isOk ? (
          <>
            <CheckIcon size={13} />
            <span>{status?.text}</span>
          </>
        ) : !autoSaveEnabled ? (
          <>
            <CheckIcon size={13} className="opacity-70" />
            <span>已保存至本地库</span>
          </>
        ) : null}
      </div>

      {/* 字数 / 行数 / 版本合并为一段，完整信息见 hover title */}
      <div className="flex shrink-0 items-center tabular-nums opacity-85" title={statsTitle}>
        <span>{metaLabel ?? `${charCount} 字`}</span>
      </div>
    </footer>
  );
}
