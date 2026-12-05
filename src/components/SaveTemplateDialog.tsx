import { useEffect, useId, useRef, useState } from "react";
import { useDialogFocus, useUpsertTemplate } from "../hooks";
import { KIND_LABELS, KIND_OPTIONS } from "../lib/constants";
import { normalizeTags } from "../lib/format";
import type { NoteKind, NoteTemplate } from "../lib/types";
import {
  CardIcon,
  DocumentIcon,
  SpinnerIcon,
  TableIcon,
} from "./Icons";
import { TagInput } from "./TagInput";
import {
  ensureTableTemplateContent,
  TableTemplatePreview,
} from "./TableTemplateComponents";

/** 「存为模板」来源笔记快照：由打开方组装（网格卡片 / 编辑器当前态） */
export interface TemplateSourceDraft {
  name: string;
  kind: NoteKind;
  tags: string[];
  content: string;
}

interface SaveTemplateDialogProps {
  isOpen: boolean;
  /** 来源笔记上下文；关闭态可为 null */
  source: TemplateSourceDraft | null;
  /** true = 类型只读展示（编辑器入口：类型创建后不可更改） */
  lockKind?: boolean;
  onClose: () => void;
  /** 保存成功回调（参数含去重后的最终名称）；缺省仅关闭弹层 */
  onSaved?: (template: NoteTemplate) => void;
}

function KindIcon({ kind }: { kind: NoteKind }): JSX.Element {
  if (kind === "card") {
    return <CardIcon size={11} />;
  }
  if (kind === "table") {
    return <TableIcon size={11} />;
  }
  return <DocumentIcon size={11} />;
}

/** 存为模板小对话框：名称 + 类型分段 + 标签预填 + 只读正文预览；保存 = upsert 一份新模板（重名由后端 -2）。 */
export function SaveTemplateDialog({
  isOpen,
  source,
  lockKind = false,
  onClose,
  onSaved,
}: SaveTemplateDialogProps): JSX.Element | null {
  const titleId = useId();
  const upsertMutation = useUpsertTemplate();
  /** 焦点管理：内容容器挂载后才移入焦点（来源快照就位前不聚焦） */
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen && source !== null);

  const [nameDraft, setNameDraft] = useState("");
  const [kind, setKind] = useState<NoteKind>("card");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  // 仅在「关闭 → 打开」翻转时按来源快照重置表单；source 因后台 refetch 变化不打断编辑
  useEffect(() => {
    if (isOpen && !wasOpenRef.current && source) {
      setNameDraft(source.name);
      setKind(source.kind);
      setTags(source.tags);
      setTagDraft("");
      setError(null);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, source]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      // TagInput 先用 Esc 收起候选面板（defaultPrevented 已置位）：此时不关弹层
      if (event.key === "Escape" && !event.defaultPrevented && !upsertMutation.isPending) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, upsertMutation.isPending, onClose]);

  if (!isOpen || !source) {
    return null;
  }

  const handleSave = async () => {
    const name = nameDraft.trim();
    if (name === "" || upsertMutation.isPending) {
      return;
    }
    setError(null);
    try {
      const content =
        kind === "table"
          ? ensureTableTemplateContent(source.content)
          : source.content;
      const saved = await upsertMutation.mutateAsync({
        fileName: null,
        name,
        kind,
        tags: normalizeTags(tags),
        content,
      });
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存模板失败");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
        onClick={upsertMutation.isPending ? undefined : onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
      >
        {/* 弹窗头部 */}
        <div className="shrink-0 border-b border-border-subtle px-5 py-3.5">
          <h2 id={titleId} className="text-base font-semibold text-fg">
            存为模板
          </h2>
          <p className="mt-0.5 text-xs text-fg-muted">
            以当前内容保存一份模板，重名自动追加 -2 后缀
          </p>
        </div>

        {/* 表单主体 */}
        <div className="scrollable flex-1 space-y-4 overflow-y-auto p-5" style={{ scrollbarGutter: "stable" }}>
          <div>
            <label htmlFor={`${titleId}-name`} className="mb-1 block text-xs font-medium text-fg-secondary">
              模板名称
            </label>
            <input
              id={`${titleId}-name`}
              type="text"
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              placeholder="模板名称"
              className="w-full rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
          </div>

          <div>
            <span className="mb-1 block text-xs font-medium text-fg-secondary">类型</span>
            {lockKind ? (
              <span
                title={`类型：${KIND_LABELS[kind]}（创建后不可更改）`}
                className="inline-flex items-center gap-1 rounded-full border border-border-subtle bg-subtle px-2 py-0.5 text-[11px] font-medium text-fg-secondary"
              >
                <KindIcon kind={kind} />
                {KIND_LABELS[kind]}
              </span>
            ) : (
              <div
                role="group"
                aria-label="模板类型"
                className="inline-flex rounded-md border border-border bg-subtle p-0.5"
              >
                {KIND_OPTIONS.map((option) => {
                  const active = kind === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setKind(option.value)}
                      className={`inline-flex items-center gap-1 rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                        active ? "bg-elevated text-fg shadow-sm" : "text-fg-muted hover:text-fg"
                      }`}
                    >
                      <KindIcon kind={option.value} />
                      {option.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-border-subtle bg-canvas px-3.5 py-2.5">
            <div className="mb-1.5 text-[11px] text-fg-muted">模板标签</div>
            <TagInput tags={tags} onTagsChange={setTags} draft={tagDraft} onDraftChange={setTagDraft} />
          </div>

          <div>
            <span className="mb-1 block text-xs font-medium text-fg-secondary">
              {kind === "table" ? "表格结构预览（只读）" : "正文预览（只读）"}
            </span>
            <div className="scrollable max-h-48 overflow-y-auto rounded-md border border-border-subtle bg-canvas p-2.5" style={{ scrollbarGutter: "stable" }}>
              {kind === "table" ? (
                <TableTemplatePreview
                  content={source.content}
                  maxRows={5}
                  maxCols={5}
                  compact
                />
              ) : source.content.trim() === "" ? (
                <p className="text-xs italic text-fg-muted">（空正文）</p>
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-fg-secondary">
                  {source.content}
                </pre>
              )}
            </div>
          </div>

          {error ? (
            <p className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>

        {/* 底部操作栏 */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle bg-list/70 px-5 py-3">
          <button
            type="button"
            disabled={upsertMutation.isPending}
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={nameDraft.trim() === "" || upsertMutation.isPending}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {upsertMutation.isPending ? (
              <>
                <SpinnerIcon size={13} />
                <span>正在保存…</span>
              </>
            ) : (
              <span>保存模板</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
