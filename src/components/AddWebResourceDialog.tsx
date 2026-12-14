import { useEffect, useId, useRef, useState } from "react";
import { useAddWebResource, useDialogFocus } from "../hooks";
import { api } from "../lib/api";
import type { ResourceItem } from "../lib/types";
import { normalizeUrlInput, validateHttpUrl } from "../lib/webResource";
import { GlobeIcon, SpinnerIcon } from "./Icons";
import { TagInput } from "./TagInput";

interface AddWebResourceDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** 保存成功回调（参数为新建的 web 资源）；缺省仅关闭弹层 */
  onSaved?: (resource: ResourceItem) => void;
}

/** 「添加网页」对话框：网址*、标题*、标签、备注；提交前归一化并校验网址。 */
export function AddWebResourceDialog({
  isOpen,
  onClose,
  onSaved,
}: AddWebResourceDialogProps): JSX.Element | null {
  const titleId = useId();
  const addMutation = useAddWebResource();
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const [urlDraft, setUrlDraft] = useState("");
  const [titleDraft, setTitleDraft] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fetchingTitle, setFetchingTitle] = useState(false);
  /** 标题是否被用户手动编辑过：一旦为 true，自动识别不再回填 */
  const titleEditedRef = useRef(false);
  const wasOpenRef = useRef(false);

  // 仅在「关闭 → 打开」翻转时重置表单，不中断进行中的编辑
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      setUrlDraft("");
      setTitleDraft("");
      setTags([]);
      setTagDraft("");
      setDescriptionDraft("");
      setError(null);
      setFetchingTitle(false);
      titleEditedRef.current = false;
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      // TagInput 先用 Esc 收起候选面板（defaultPrevented 已置位）：此时不关弹层
      if (event.key === "Escape" && !event.defaultPrevented && !addMutation.isPending) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, addMutation.isPending, onClose]);

  if (!isOpen) {
    return null;
  }

  /** URL 字段失焦后自动识别标题：仅在网址合法且标题未被手动编辑时回填；失败静默、不阻塞提交 */
  const handleUrlBlur = () => {
    if (titleEditedRef.current || fetchingTitle) {
      return;
    }
    const normalized = normalizeUrlInput(urlDraft);
    if (validateHttpUrl(normalized) !== null) {
      return;
    }
    setFetchingTitle(true);
    void api
      .fetchWebPageTitle(normalized)
      .then((title) => {
        if (title !== null && title.trim() !== "" && !titleEditedRef.current) {
          setTitleDraft(title);
        }
      })
      .catch(() => {
        // 静默：识别失败不打断填写流程
      })
      .finally(() => {
        setFetchingTitle(false);
      });
  };

  const handleSubmit = async () => {
    if (addMutation.isPending) {
      return;
    }
    const title = titleDraft.trim();
    if (title === "") {
      setError("标题不能为空");
      return;
    }
    const url = normalizeUrlInput(urlDraft);
    const urlError = validateHttpUrl(url);
    if (urlError !== null) {
      setError(urlError);
      return;
    }
    setError(null);
    try {
      const created = await addMutation.mutateAsync({
        title,
        url,
        description: descriptionDraft.trim(),
        tags,
      });
      onSaved?.(created);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加网页失败");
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
        onClick={addMutation.isPending ? undefined : onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
      >
        {/* 弹窗头部 */}
        <div className="shrink-0 border-b border-border-subtle px-5 py-3.5">
          <h2 id={titleId} className="flex items-center gap-1.5 text-base font-semibold text-fg">
            <GlobeIcon size={16} className="text-accent" />
            <span>添加网页</span>
          </h2>
          <p className="mt-0.5 text-xs text-fg-muted">
            收藏一个网址，可在笔记中引用并同步展示反链
          </p>
        </div>

        {/* 表单主体 */}
        <div
          className="scrollable flex-1 space-y-4 overflow-y-auto p-5"
          style={{ scrollbarGutter: "stable" }}
        >
          <div>
            <label
              htmlFor={`${titleId}-url`}
              className="mb-1 block text-xs font-medium text-fg-secondary"
            >
              网址 <span className="text-danger">*</span>
            </label>
            <input
              id={`${titleId}-url`}
              type="text"
              value={urlDraft}
              onChange={(event) => {
                setUrlDraft(event.target.value);
                setError(null);
              }}
              onBlur={handleUrlBlur}
              placeholder="https://example.com/page"
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-fg-muted">漏输协议时自动补全 https://</p>
          </div>

          <div>
            <label
              htmlFor={`${titleId}-title`}
              className="mb-1 block text-xs font-medium text-fg-secondary"
            >
              标题 <span className="text-danger">*</span>
              {fetchingTitle ? (
                <span className="ml-1.5 inline-flex items-center gap-1 text-[11px] font-normal text-fg-muted">
                  <SpinnerIcon size={11} />
                  <span>正在获取网页标题…</span>
                </span>
              ) : null}
            </label>
            <input
              id={`${titleId}-title`}
              type="text"
              value={titleDraft}
              onChange={(event) => {
                setTitleDraft(event.target.value);
                titleEditedRef.current = true;
                setError(null);
              }}
              placeholder={fetchingTitle ? "识别中…" : "网页标题"}
              className="w-full rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
          </div>

          <div className="rounded-lg border border-border-subtle bg-canvas px-3.5 py-2.5">
            <div className="mb-1.5 text-[11px] text-fg-muted">标签</div>
            <TagInput tags={tags} onTagsChange={setTags} draft={tagDraft} onDraftChange={setTagDraft} />
          </div>

          <div>
            <label
              htmlFor={`${titleId}-description`}
              className="mb-1 block text-xs font-medium text-fg-secondary"
            >
              备注
            </label>
            <textarea
              id={`${titleId}-description`}
              rows={3}
              value={descriptionDraft}
              onChange={(event) => setDescriptionDraft(event.target.value)}
              placeholder="记录网页用途或摘要…"
              className="w-full resize-none rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
          </div>

          {error ? (
            <p
              className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </div>

        {/* 底部操作栏 */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle bg-list/70 px-5 py-3">
          <button
            type="button"
            disabled={addMutation.isPending}
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={
              urlDraft.trim() === "" || titleDraft.trim() === "" || addMutation.isPending
            }
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {addMutation.isPending ? (
              <>
                <SpinnerIcon size={13} />
                <span>正在添加…</span>
              </>
            ) : (
              <span>添加网页</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
