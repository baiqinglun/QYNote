import { motion, useReducedMotion } from "motion/react";
import { workspaceEnter, workspaceExit } from "../lib/motionTiming";
import { useCompactLayout } from "../hooks/useCompactLayout";
import { useEffect, useState } from "react";
import {
  useResourceBacklinks,
  useResourcePreview,
  useUpdateResource,
  useUpdateWebResource,
} from "../hooks";
import { api } from "../lib/api";
import { KIND_LABELS, RESOURCE_CATEGORY_LABELS } from "../lib/constants";
import {
  formatFileSize,
  formatFullLocalTime,
  formatRelativeTime,
  normalizeTags,
  parseTags,
} from "../lib/format";
import type { ResourceItem } from "../lib/types";
import { normalizeUrlInput, validateHttpUrl } from "../lib/webResource";
import {
  ArrowDownLeftIcon,
  CardIcon,
  CheckIcon,
  CopyIcon,
  DocumentIcon,
  ExternalLinkIcon,
  FileIcon,
  FolderOpenIcon,
  GlobeIcon,
  ImageIcon,
  LinkIcon,
  SpinnerIcon,
  TableIcon,
  TrashIcon,
  XIcon,
} from "./Icons";
import { TagInput } from "./TagInput";
import { useResolvedPdfSrc } from "./ResourcePdfModal";

interface ResourceDetailPanelProps {
  resource: ResourceItem;
  onClose: () => void;
  onRequestDelete: (resource: ResourceItem) => void;
  onNavigateNote: (id: string) => void;
  onOpenPdfReader?: (resource: ResourceItem) => void;
}

/** 资料库右侧文件详情与预览面板：支持图片/PDF/文本预览、系统打开、标签编辑与反链跳转。 */
export function ResourceDetailPanel({
  resource,
  onClose,
  onRequestDelete,
  onNavigateNote,
  onOpenPdfReader,
}: ResourceDetailPanelProps): JSX.Element {
  const previewQuery = useResourcePreview(resource.id, Boolean(resource.sourcePath));
  const backlinksQuery = useResourceBacklinks(resource.id);
  const updateMutation = useUpdateResource();
  const updateWebMutation = useUpdateWebResource();

  const isWeb = resource.category === "web";
  const [name, setName] = useState(resource.name);
  const [urlDraft, setUrlDraft] = useState(resource.url);
  const [description, setDescription] = useState(resource.description);
  const [tags, setTags] = useState<string[]>(resource.tags);
  const [tagDraft, setTagDraft] = useState("");
  const [feedback, setFeedback] = useState<{ level: "ok" | "error"; text: string } | null>(
    null,
  );

  useEffect(() => {
    setName(resource.name);
    setUrlDraft(resource.url);
    setDescription(resource.description);
    setFeedback(null);
  }, [resource.id, resource.name, resource.url, resource.description]);

  useEffect(() => {
    setTags(resource.tags);
    setTagDraft("");
  }, [resource.id, resource.tags]);

  const isDirty =
    name !== resource.name ||
    description !== resource.description ||
    tagDraft.trim() !== "" ||
    (isWeb && urlDraft !== resource.url);

  const handleSaveMeta = () => {
    const trimmedName = name.trim();
    if (trimmedName === "") {
      setFeedback({ level: "error", text: isWeb ? "标题不能为空" : "文件名不能为空" });
      return;
    }
    const parsedDraft = parseTags(tagDraft);
    const nextTags =
      parsedDraft.length > 0 ? normalizeTags([...tags, ...parsedDraft]) : tags;
    if (parsedDraft.length > 0) {
      setTags(nextTags);
      setTagDraft("");
    }
    setFeedback(null);
    if (isWeb) {
      const normalizedUrl = normalizeUrlInput(urlDraft);
      const urlError = validateHttpUrl(normalizedUrl);
      if (urlError !== null) {
        setFeedback({ level: "error", text: urlError });
        return;
      }
      updateWebMutation.mutate(
        {
          id: resource.id,
          title: trimmedName,
          url: normalizedUrl,
          description: description.trim(),
          tags: nextTags,
        },
        {
          onSuccess: () => {
            setFeedback({ level: "ok", text: "已更新网页信息" });
          },
          onError: (err) => {
            setFeedback({
              level: "error",
              text: err instanceof Error ? err.message : "保存失败",
            });
          },
        },
      );
      return;
    }
    updateMutation.mutate(
      {
        id: resource.id,
        name: trimmedName,
        description: description.trim(),
        tags: nextTags,
      },
      {
        onSuccess: () => {
          setFeedback({ level: "ok", text: "已更新文件信息" });
        },
        onError: (err) => {
          setFeedback({
            level: "error",
            text: err instanceof Error ? err.message : "保存失败",
          });
        },
      },
    );
  };

  const handleTagsChange = (nextTags: string[]) => {
    setTags(nextTags);
    setFeedback(null);
    const onSuccess = () => {
      setFeedback({ level: "ok", text: "已更新标签" });
    };
    const onError = (err: Error) => {
      setTags(resource.tags);
      setFeedback({
        level: "error",
        text: err instanceof Error ? err.message : "标签更新失败",
      });
    };
    if (isWeb) {
      updateWebMutation.mutate(
        {
          id: resource.id,
          title: resource.name,
          url: resource.url,
          description: resource.description,
          tags: nextTags,
        },
        { onSuccess, onError },
      );
      return;
    }
    updateMutation.mutate(
      {
        id: resource.id,
        name: resource.name,
        description: resource.description,
        tags: nextTags,
      },
      { onSuccess, onError },
    );
  };

  const handleCopyMarkdownRef = async (asImage: boolean) => {
    const snippet = asImage
      ? `![${resource.name}](resource://${resource.id})`
      : `[${resource.name}](resource://${resource.id})`;
    try {
      await navigator.clipboard.writeText(snippet);
      setFeedback({
        level: "ok",
        text: asImage ? "已复制图片嵌入语法" : "已复制引用语法",
      });
    } catch {
      setFeedback({ level: "error", text: "复制到剪贴板失败" });
    }
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(resource.url);
      setFeedback({ level: "ok", text: "已复制网址" });
    } catch {
      setFeedback({ level: "error", text: "复制到剪贴板失败" });
    }
  };

  const handleOpenExternal = async () => {
    // 网页资源直接走系统浏览器打开网址（协议白名单）
    if (isWeb) {
      try {
        await api.openExternalLink(resource.url);
      } catch (err) {
        setFeedback({
          level: "error",
          text: err instanceof Error ? err.message : "打开网页失败",
        });
      }
      return;
    }
    try {
      await api.openResource(resource.id);
    } catch (err) {
      setFeedback({
        level: "error",
        text: err instanceof Error ? err.message : "打开文件失败",
      });
    }
  };

  const handleRevealInFolder = async () => {
    try {
      await api.revealResource(resource.id);
    } catch (err) {
      setFeedback({
        level: "error",
        text: err instanceof Error ? err.message : "打开文件夹失败",
      });
    }
  };

  const preview = previewQuery.data;
  const compactLayout = useCompactLayout();
  const reducedMotion = useReducedMotion();
  const pdfSrc = useResolvedPdfSrc(preview);
  const imageSrc =
    preview?.kind === "image"
      ? preview.previewUrl ??
        (preview.dataBase64 ? `data:${preview.mimeType};base64,${preview.dataBase64}` : null)
      : null;

  return (
    <motion.aside
      initial={reducedMotion ? false : { opacity: 0, x: 16 }}
      animate={{ opacity: 1, x: 0, transition: reducedMotion ? { duration: 0 } : workspaceEnter }}
      exit={{ opacity: 0, x: reducedMotion ? 0 : 16, transition: reducedMotion ? { duration: 0 } : workspaceExit }}
      aria-label="文件详情与预览"
      className="resource-detail-panel flex h-full w-80 shrink-0 flex-col border-l border-border bg-list lg:w-96"
    >
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border-subtle px-4">
        <span className="truncate text-xs font-semibold text-fg">文件详情</span>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭文件详情"
          title="关闭文件详情"
          className="rounded-md p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <XIcon size={15} />
        </button>
      </div>

      <div className="scrollable flex-1 space-y-4 overflow-y-auto p-4" style={{ scrollbarGutter: "stable" }}>
        {/* 内置预览区域；网页资源以 URL 区块替代文件预览 */}
        {isWeb ? (
          <div className="rounded-lg border border-border bg-canvas p-3.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-fg-secondary">
              <GlobeIcon size={13} className="text-success" />
              <span>网页地址</span>
            </div>
            <button
              type="button"
              onClick={() => void handleOpenExternal()}
              title={`打开 ${resource.url}`}
              className="mt-2 flex w-full items-start gap-1.5 break-all rounded-md px-1 py-0.5 text-left text-xs text-accent transition-colors hover:bg-hover hover:underline"
            >
              <LinkIcon size={12} className="mt-0.5 shrink-0" />
              <span className="break-all">{resource.url}</span>
            </button>
          </div>
        ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-canvas">
          {previewQuery.isLoading ? (
            <div className="flex h-44 items-center justify-center gap-2 text-xs text-fg-muted">
              <SpinnerIcon size={14} />
              <span>加载预览中…</span>
            </div>
          ) : previewQuery.error ? (
            <div className="p-4 text-xs text-danger">
              预览加载失败：
              {previewQuery.error instanceof Error ? previewQuery.error.message : "未知错误"}
            </div>
          ) : imageSrc ? (
            <div className="flex max-h-64 items-center justify-center bg-subtle/40 p-3">
              <img
                src={imageSrc}
                alt={resource.name}
                className="max-h-56 max-w-full rounded object-contain"
              />
            </div>
          ) : pdfSrc ? (
            <div className="flex flex-col">
              <div className="flex items-center justify-between border-b border-border-subtle bg-subtle/60 px-3 py-1.5">
                <span className="text-[11px] font-medium text-fg-secondary">PDF 预览</span>
                {onOpenPdfReader ? (
                  <button
                    type="button"
                    onClick={() => onOpenPdfReader(resource)}
                    className="rounded bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent/15"
                  >
                    放大阅读
                  </button>
                ) : null}
              </div>
              {!compactLayout && (
                <iframe
                  src={pdfSrc}
                  title={`PDF 预览：${resource.name}`}
                  className="h-80 w-full border-0 bg-canvas"
                />
              )}
            </div>
          ) : preview?.kind === "text" && preview.textContent !== undefined ? (
            <pre className="scrollable max-h-60 overflow-auto p-3 font-mono text-[11px] leading-relaxed text-fg">
              {preview.textContent === "" ? "（空文件）" : preview.textContent}
            </pre>
          ) : (
            <div className="flex flex-col items-center justify-center px-4 py-8 text-center">
              <div className="rounded-full bg-subtle p-3 text-fg-muted">
                <FileIcon size={22} />
              </div>
              <p className="mt-2 text-xs font-medium text-fg-secondary">
                暂不支持内嵌预览此格式
              </p>
              <p className="mt-0.5 text-[11px] text-fg-muted">
                可点击下方按钮使用系统默认程序打开
              </p>
            </div>
          )}
        </div>
        )}

        {/* 快捷外部与引用操作 */}
        {isWeb ? (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => void handleOpenExternal()}
              className="col-span-2 inline-flex items-center justify-center gap-1.5 rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-fg transition-opacity hover:opacity-90"
            >
              <ExternalLinkIcon size={13} />
              <span>打开网页</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopyUrl()}
              title={resource.url}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover"
            >
              <CopyIcon size={13} />
              <span>复制 URL</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopyMarkdownRef(false)}
              title={`复制 [${resource.name}](resource://${resource.id})`}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover"
            >
              <CopyIcon size={13} />
              <span>复制引用链接</span>
            </button>
          </div>
        ) : (
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => void handleOpenExternal()}
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover"
          >
            <ExternalLinkIcon size={13} />
            <span>默认程序打开</span>
          </button>
          <button
            type="button"
            onClick={() => void handleRevealInFolder()}
            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover"
          >
            <FolderOpenIcon size={13} />
            <span>在文件夹显示</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopyMarkdownRef(false)}
            title={`复制 [${resource.name}](resource://${resource.id})`}
            className={`inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover ${
              resource.category === "image" ? "" : "col-span-2"
            }`}
          >
            <CopyIcon size={13} />
            <span>复制引用链接</span>
          </button>
          {resource.category === "image" ? (
            <button
              type="button"
              onClick={() => void handleCopyMarkdownRef(true)}
              title={`复制 ![${resource.name}](resource://${resource.id})`}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover"
            >
              <ImageIcon size={13} />
              <span>复制图片嵌入</span>
            </button>
          ) : null}
        </div>
        )}

        {/* 元信息与标签编辑 */}
        <div className="space-y-3 rounded-lg border border-border-subtle bg-elevated p-3.5">
          {resource.sourcePath && <div className="break-all text-[11px] text-fg-secondary"><span className="font-medium">本地链接：</span>{resource.sourcePath}<p className="mt-1 text-fg-muted">仅本机可用，原文件不会同步。</p></div>}
          <div>
            <span className="block text-[11px] font-medium text-fg-secondary">标签</span>
            <div className="mt-1 rounded-md border border-border bg-canvas px-2.5 py-1.5">
              <TagInput
                tags={tags}
                onTagsChange={handleTagsChange}
                draft={tagDraft}
                onDraftChange={setTagDraft}
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="resource-name-input"
              className="block text-[11px] font-medium text-fg-secondary"
            >
              {isWeb ? "标题" : "文件名称"}
            </label>
            <input
              id="resource-name-input"
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              className="mt-1 w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 text-xs text-fg focus:border-accent focus:outline-none"
            />
          </div>

          {isWeb ? (
            <div>
              <label
                htmlFor="resource-url-input"
                className="block text-[11px] font-medium text-fg-secondary"
              >
                网址
              </label>
              <input
                id="resource-url-input"
                type="text"
                value={urlDraft}
                onChange={(event) => setUrlDraft(event.target.value)}
                spellCheck={false}
                className="mt-1 w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 text-xs text-fg focus:border-accent focus:outline-none"
              />
            </div>
          ) : null}

          <div>
            <label
              htmlFor="resource-desc-input"
              className="block text-[11px] font-medium text-fg-secondary"
            >
              备注说明
            </label>
            <textarea
              id="resource-desc-input"
              rows={3}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="补充资料来源、用途或关键字…"
              className="mt-1 w-full resize-none rounded-md border border-border bg-canvas px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            {feedback ? (
              <span
                className={`inline-flex items-center gap-1 text-[11px] ${
                  feedback.level === "error" ? "text-danger" : "text-success"
                }`}
              >
                {feedback.level === "ok" ? <CheckIcon size={12} /> : null}
                <span>{feedback.text}</span>
              </span>
            ) : (
              <span className="text-[11px] text-fg-muted">
                {isDirty ? "有未保存修改" : "信息已同步"}
              </span>
            )}
            <button
              type="button"
              onClick={handleSaveMeta}
              disabled={!isDirty || updateMutation.isPending || updateWebMutation.isPending}
              className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {updateMutation.isPending || updateWebMutation.isPending ? "保存中…" : "保存信息"}
            </button>
          </div>
        </div>

        {/* 只读属性表；网页资源无盘上文件属性，隐藏 */}
        {!isWeb ? (
        <dl className="space-y-1.5 rounded-lg border border-border-subtle bg-elevated/60 p-3.5 text-[11px]">
          <div className="flex justify-between gap-2">
            <dt className="text-fg-muted">分类</dt>
            <dd className="text-fg-secondary">{RESOURCE_CATEGORY_LABELS[resource.category]}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-fg-muted">大小</dt>
            <dd className="tabular-nums text-fg-secondary">
              {formatFileSize(resource.sizeBytes)}
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-fg-muted">MIME</dt>
            <dd className="truncate font-mono text-fg-secondary">{resource.mimeType}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-fg-muted">SHA-256</dt>
            <dd className="font-mono text-fg-secondary">{resource.sha256 ? `${resource.sha256.slice(0, 12)}…` : "—"}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-fg-muted">导入时间</dt>
            <dd className="tabular-nums text-fg-secondary">
              {formatFullLocalTime(resource.createdAt)}
            </dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-fg-muted">更新时间</dt>
            <dd className="tabular-nums text-fg-secondary">
              {formatFullLocalTime(resource.updatedAt)}
            </dd>
          </div>
        </dl>
        ) : null}

        {/* 被引用（反向链接） */}
        <section className="rounded-lg border border-border-subtle bg-elevated/60 p-3.5">
          <div className="mb-2 flex items-center gap-1 text-[11px] font-semibold text-fg-secondary">
            <ArrowDownLeftIcon size={12} className="text-long" />
            <span>引用位置（{backlinksQuery.data?.length ?? 0} 篇笔记或表格）</span>
          </div>
          {backlinksQuery.isLoading ? (
            <div className="flex items-center gap-1.5 py-2 text-xs text-fg-muted">
              <SpinnerIcon size={12} />
              <span>读取引用关系…</span>
            </div>
          ) : backlinksQuery.error ? (
            <p className="text-xs text-danger">
              加载失败：{backlinksQuery.error.message}
            </p>
          ) : (backlinksQuery.data?.length ?? 0) === 0 ? (
            <p className="text-[11px] text-fg-muted">
              {isWeb ? "暂无笔记或表格引用该网页。" : "暂无笔记或表格引用该文件。"}
            </p>
          ) : (
            <ul className="space-y-1">
              {backlinksQuery.data?.map((note) => (
                <li key={note.id}>
                  <button
                    type="button"
                    onClick={() => onNavigateNote(note.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-md border border-border-subtle bg-canvas px-2.5 py-1.5 text-left transition-colors hover:border-accent/45 hover:bg-hover/60"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {note.kind === "card" ? (
                        <CardIcon size={12} className="shrink-0 text-card" />
                      ) : note.kind === "table" ? (
                        <TableIcon size={12} className="shrink-0 text-table" />
                      ) : (
                        <DocumentIcon size={12} className="shrink-0 text-long" />
                      )}
                      <span className="truncate text-xs font-medium text-fg">
                        {note.title}
                      </span>
                    </span>
                    <span className="shrink-0 text-[10px] text-fg-muted">
                      {KIND_LABELS[note.kind]} · {formatRelativeTime(note.updatedAt)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 删除 */}
        <button
          type="button"
          onClick={() => onRequestDelete(resource)}
          className="flex w-full items-center justify-center gap-1.5 rounded-md border border-danger/30 bg-danger-soft px-3 py-1.5 text-xs font-medium text-danger transition-opacity hover:opacity-90"
        >
          <TrashIcon size={13} />
          <span>从资料库删除</span>
        </button>
      </div>
    </motion.aside>
  );
}
