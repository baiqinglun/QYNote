import { useResolvedPdfSrc } from "./ResourcePdfModal";
import { createContext, Fragment, useContext, useEffect, useId, useState, type CSSProperties } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { useResourcePreview } from "../hooks";
import { api } from "../lib/api";
import { RESOURCE_CATEGORY_LABELS } from "../lib/constants";
import { loadPdfDocument } from "../lib/pdfjs";
import {
  parseMarkdownBlocks,
  parseInline,
  type BlockNode,
  type InlineNode,
  type TableAlign,
} from "../lib/markdown";
import type { NoteSummary, ResourceItem } from "../lib/types";
import {
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  FileIcon,
  ImageIcon,
  InfoIcon,
  LinkIcon,
  ListIcon,
  QuoteIcon,
  SpinnerIcon,
  UploadIcon,
} from "./Icons";
import { MathFormula } from "./MathFormula";
import { MermaidDiagram } from "./MermaidDiagram";
import { PdfPageView } from "./PdfPageView";
import { CodeBlock } from "./CodeBlock";
import { collectFootnotes, type FootnoteDefinition } from "../lib/footnotes";
import { ImagePreview } from "./ImagePreview";

interface FootnoteContextValue { rootId: string; numbers: Map<string, number>; definitions: Map<string, FootnoteDefinition> }
const FootnoteContext = createContext<FootnoteContextValue | null>(null);

/** 只滚动包含目标的笔记内容容器，避免浏览器同时滚动应用外层布局。 */
function scrollToFootnote(target: HTMLElement | null, rootId: string): void {
  if (!target) return;
  let parent = document.getElementById(rootId)?.parentElement ?? null;
  while (parent) {
    if (parent.classList.contains("scrollable") && parent.scrollHeight > parent.clientHeight + 1) {
      const offset = target.getBoundingClientRect().top - parent.getBoundingClientRect().top;
      const top = Math.max(0, Math.min(parent.scrollHeight - parent.clientHeight, parent.scrollTop + offset - parent.clientHeight / 2 + target.offsetHeight / 2));
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      parent.scrollTo({ top, behavior: reduced ? "auto" : "smooth" });
      return;
    }
    parent = parent.parentElement;
  }
}

function FootnoteReference({ id }: { id: string }): JSX.Element {
  const context = useContext(FootnoteContext);
  const tooltipId = useId();
  const number = context?.numbers.get(id);
  const definition = context?.definitions.get(id);
  if (!context || number === undefined || !definition) return <>{`[^${id}]`}</>;
  return (
    <span className="footnote-reference">
      <sup><button type="button" data-footnote-ref={number} aria-describedby={tooltipId} aria-label={`脚注 ${number}`} onClick={() => scrollToFootnote(document.getElementById(`${context.rootId}-footnote-${number}`), context.rootId)}>[{number}]</button></sup>
      <span id={tooltipId} role="tooltip" className="footnote-tooltip">{definition.text}</span>
    </span>
  );
}

/** 预览悬浮「上传图床」回调：上传与正文替换由宿主（NoteEditor）统一处理 */
type UploadResourceImageHandler = (resourceId: string) => Promise<void> | void;

interface MarkdownPreviewProps {
  content: string;
  /** 编辑器内嵌块共享完整文档的脚注编号，不重复展示脚注区。 */
  footnoteSource?: string;
  notesById: Map<string, NoteSummary>;
  onNavigateNote: (id: string) => void;
  resourcesById?: Map<string, ResourceItem>;
  onNavigateResource?: (id: string) => void;
  /** 提供时，image 分类的资源图片悬浮出现「上传图床」角标按钮 */
  onUploadResourceImage?: UploadResourceImageHandler;
}

interface MarkdownImageProps {
  fillWidth?: boolean;
  src: string;
  alt: string;
  width?: number;
  height?: number;
}

function MarkdownImage({ src, alt, width, height, fillWidth }: MarkdownImageProps): JSX.Element {
  const [loadFailed, setLoadFailed] = useState(false);
  const [showImage, setShowImage] = useState(false);

  useEffect(() => {
    setLoadFailed(false);
  }, [src]);

  if (loadFailed) {
    return (
      <span className="my-2 inline-flex flex-wrap items-center gap-2 rounded-md border border-dashed border-border bg-subtle/60 px-3 py-2 text-xs text-fg-secondary">
        <ImageIcon size={14} className="text-fg-muted" />
        <span>图片加载失败{alt ? `（${alt}）` : ""}</span>
        <a
          href={src}
          target="_blank"
          rel="noreferrer noopener"
          className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
        >
          打开原图链接
        </a>
      </span>
    );
  }

  const sizeStyle: CSSProperties | undefined =
    fillWidth ? { width: "100%", maxWidth: "100%", height: "auto" } : width !== undefined
      ? {
          width: `${width}px`,
          maxWidth: "100%",
          height: height !== undefined ? `${height}px` : "auto",
        }
      : undefined;

  return (
    <><img
      src={src}
      alt={alt}
      title={alt || src}
      role="button"
      tabIndex={0}
      onClick={() => setShowImage(true)}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setShowImage(true); } }}
      width={width}
      height={height}
      style={sizeStyle}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setLoadFailed(true)}
      className="my-2 block max-w-full cursor-zoom-in rounded-md border border-border-subtle bg-subtle/30 object-contain"
    />{showImage && <ImagePreview src={src} label={alt || src} onClose={() => setShowImage(false)} />}</>
  );
}

/** 笔记内嵌「关键图与证据」原图页：pdf.js 真图片渲染指定页（doc 缓存与截图模式共享）。 */
function FigurePage({ resourceId, page, label }: { resourceId: string; page: number; label: string }): JSX.Element {
  const preview = useResourcePreview(resourceId);
  const src = useResolvedPdfSrc(preview.data);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [docFailed, setDocFailed] = useState(false);

  useEffect(() => {
    if (src === null) {
      setDoc(null);
      setDocFailed(false);
      return;
    }
    let cancelled = false;
    setDoc(null);
    setDocFailed(false);
    void loadPdfDocument(resourceId, src)
      .then((loaded) => {
        if (!cancelled) {
          setDoc(loaded);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDocFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [resourceId, src]);

  const fallbackText = "原图页无法预览，请打开 PDF 原文查看。";
  const isLoadingDoc = preview.isLoading || (doc === null && !docFailed && src !== null);

  return (
    <span className="my-3 block overflow-hidden rounded-md border border-border-subtle bg-elevated">
      <span className="block px-3 py-1.5 text-xs text-fg-secondary">{label || `PDF 第 ${page} 页`}</span>
      {doc !== null ? (
        <PdfPageView doc={doc} pageNumber={page} fitWidth errorText={fallbackText} />
      ) : (
        <span className="block px-3 pb-2 text-xs text-fg-muted">
          {isLoadingDoc ? "正在加载原图页…" : fallbackText}
        </span>
      )}
    </span>
  );
}

interface ResourceMarkdownImageProps {
  fillWidth?: boolean;
  resourceId: string;
  alt: string;
  width?: number;
  height?: number;
  resource?: ResourceItem;
  isMissing: boolean;
  onNavigateResource?: (id: string) => void;
  /** 悬浮「上传图床」回调（宿主处理上传与替换）；仅 image 分类资源出按钮 */
  onUploadResourceImage?: UploadResourceImageHandler;
}

/** 悬浮角标状态：待上传 / 上传中（spinner）/ 失败（红色角标 + title 原因，点击重试） */
type ImageUploadBadgeState = "idle" | "uploading" | "error";

function ResourceMarkdownImage({
  resourceId,
  alt,
  width,
  height,
  fillWidth,
  resource,
  isMissing,
  onNavigateResource,
  onUploadResourceImage,
}: ResourceMarkdownImageProps): JSX.Element {
  const previewQuery = useResourcePreview(isMissing ? null : resourceId);
  const [uploadState, setUploadState] = useState<ImageUploadBadgeState>("idle");
  const [uploadError, setUploadError] = useState("");
  const [showImage, setShowImage] = useState(false);

  useEffect(() => {
    setUploadState("idle");
    setUploadError("");
  }, [resourceId]);

  const canUpload =
    onUploadResourceImage !== undefined &&
    !isMissing &&
    resource?.category === "image";

  const handleUploadClick = () => {
    if (uploadState === "uploading" || onUploadResourceImage === undefined) {
      return;
    }
    setUploadState("uploading");
    setUploadError("");
    void Promise.resolve(onUploadResourceImage(resourceId))
      .then(() => {
        // 成功后该处引用会替换为云端 URL，本组件随内容更新卸载；这里仅兜底复位
        setUploadState("idle");
      })
      .catch((error: unknown) => {
        setUploadState("error");
        setUploadError(error instanceof Error && error.message !== "" ? error.message : "未知错误");
      });
  };

  if (isMissing) {
    return (
      <span className="my-2 inline-flex items-center gap-1.5 rounded-md border border-dashed border-danger/50 bg-danger-soft px-3 py-2 text-xs text-danger">
        <AlertIcon size={14} />
        <span className="line-through">{alt || "资料图片"}</span>
        <span>（资料已删除）</span>
      </span>
    );
  }

  if (previewQuery.isLoading) {
    return (
      <span className="my-2 inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-subtle/50 px-3 py-2 text-xs text-fg-muted">
        <ImageIcon size={14} />
        <span>正在加载资料图片…</span>
      </span>
    );
  }

  const preview = previewQuery.data;
  const imgSrc =
    preview?.kind === "image"
      ? preview.previewUrl ??
        (preview.dataBase64 ? `data:${preview.mimeType};base64,${preview.dataBase64}` : null)
      : null;
  if (previewQuery.error || !preview || imgSrc === null) {
    const label = alt || resource?.name || "资料文件";
    return (
      <button
        type="button"
        onClick={() => {
          if (onNavigateResource) {
            onNavigateResource(resourceId);
          } else {
            void api.openResource(resourceId);
          }
        }}
        className="my-2 inline-flex items-center gap-1.5 rounded-md border border-border bg-subtle/60 px-3 py-2 text-xs text-fg-secondary hover:border-accent/50 hover:text-accent"
      >
        <FileIcon size={14} />
        <span>{label}（点击在资料库查看）</span>
      </button>
    );
  }

  const sizeStyle: CSSProperties | undefined =
    fillWidth ? { width: "100%", maxWidth: "100%", height: "auto" } : width !== undefined
      ? {
          width: `${width}px`,
          maxWidth: "100%",
          height: height !== undefined ? `${height}px` : "auto",
        }
      : undefined;

  const displayAlt = alt || resource?.name || "资料图片";
  const imageNode = (
    <img
      src={imgSrc}
      alt={displayAlt}
      title={alt || resource?.name || `resource://${resourceId}`}
      width={width}
      height={height}
      style={sizeStyle}
      className="block max-w-full rounded-md border border-border-subtle bg-subtle/30 object-contain"
    />
  );

  const imageContent = <><button type="button" onClick={() => setShowImage(true)}
    aria-label={`放大图片 ${displayAlt}`} title={alt || resource?.name || `resource://${resourceId}`}
    className={`my-2 block max-w-full cursor-zoom-in rounded-md ${fillWidth ? "w-full" : ""}`}>{imageNode}</button>
    {showImage && <ImagePreview src={imgSrc} label={displayAlt} onClose={() => setShowImage(false)} />}</>;
  if (!canUpload) return imageContent;

  // 带「上传图床」角标分支：角标与图片交互元素互为兄弟节点（避免 button 嵌套 button）；
  // 外层仅负责 relative/group/w-fit 定位，间距沿用内层既有的 my-2（外边距穿透折叠，视觉不变）
  const badgeTitle =
    uploadState === "uploading"
      ? "正在上传到图床…"
      : uploadState === "error"
        ? `上传图床失败：${uploadError}（点击重试）`
        : "上传此图到图床";
  return (
    <span className={`group relative block max-w-full ${fillWidth ? "w-full" : "w-fit"}`}>
      {imageContent}
      <button
        type="button"
        onClick={handleUploadClick}
        disabled={uploadState === "uploading"}
        title={badgeTitle}
        aria-label={badgeTitle}
        className={`absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md border shadow-sm transition ${
          uploadState === "error"
            ? "border-danger/40 bg-danger-soft text-danger opacity-100"
            : uploadState === "uploading"
              ? "border-border bg-elevated/95 text-fg-secondary opacity-100"
              : "border-border bg-elevated/95 text-fg-secondary opacity-0 hover:border-accent/50 hover:text-accent focus-visible:opacity-100 group-hover:opacity-100"
        }`}
      >
        {uploadState === "uploading" ? (
          <SpinnerIcon size={12} />
        ) : (
          <UploadIcon size={12} />
        )}
      </button>
    </span>
  );
}

interface CalloutStyleMeta {
  containerClass: string;
  headerClass: string;
  icon: JSX.Element;
}

function resolveCalloutMeta(calloutType: string): CalloutStyleMeta {
  switch (calloutType) {
    case "tip":
    case "hint":
    case "success":
    case "check":
    case "done": {
      return {
        containerClass: "border-success/35 bg-success-soft/50",
        headerClass: "text-success",
        icon: <CheckIcon size={15} />,
      };
    }
    case "warning":
    case "caution":
    case "attention": {
      return {
        containerClass: "border-warning/35 bg-warning-soft/55",
        headerClass: "text-warning",
        icon: <AlertIcon size={15} />,
      };
    }
    case "danger":
    case "error":
    case "bug":
    case "failure":
    case "fail":
    case "missing": {
      return {
        containerClass: "border-danger/35 bg-danger-soft/55",
        headerClass: "text-danger",
        icon: <AlertIcon size={15} />,
      };
    }
    case "important":
    case "example":
    case "question":
    case "help":
    case "faq": {
      return {
        containerClass: "border-long/35 bg-long-soft/55",
        headerClass: "text-long",
        icon: <InfoIcon size={15} />,
      };
    }
    case "quote":
    case "cite": {
      return {
        containerClass: "border-border bg-subtle/55",
        headerClass: "text-fg-secondary",
        icon: <QuoteIcon size={15} />,
      };
    }
    case "todo": {
      return {
        containerClass: "border-accent/35 bg-accent-soft/50",
        headerClass: "text-accent",
        icon: <ListIcon size={15} />,
      };
    }
    default: {
      return {
        containerClass: "border-accent/35 bg-accent-soft/50",
        headerClass: "text-accent",
        icon: <InfoIcon size={15} />,
      };
    }
  }
}

interface MarkdownCalloutProps {
  calloutType: string;
  title: InlineNode[];
  defaultTitle: string;
  fold: "open" | "closed" | null;
  blocks: BlockNode[];
  notesById: Map<string, NoteSummary>;
  onNavigateNote: (id: string) => void;
  resourcesById?: Map<string, ResourceItem>;
  onNavigateResource?: (id: string) => void;
  onUploadResourceImage?: UploadResourceImageHandler;
}

function MarkdownCallout({
  calloutType,
  title,
  defaultTitle,
  fold,
  blocks,
  notesById,
  onNavigateNote,
  resourcesById,
  onNavigateResource,
  onUploadResourceImage,
}: MarkdownCalloutProps): JSX.Element {
  const [expanded, setExpanded] = useState(fold !== "closed");

  useEffect(() => {
    setExpanded(fold !== "closed");
  }, [fold]);

  const meta = resolveCalloutMeta(calloutType);
  const isCollapsible = fold !== null;
  const hasBody = blocks.length > 0;
  const showBody = !isCollapsible || expanded;

  const titleContent =
    title.length > 0
      ? renderInlineNodes(
          title,
          notesById,
          onNavigateNote,
          resourcesById,
          onNavigateResource,
          onUploadResourceImage,
        )
      : defaultTitle;

  return (
    <div
      className={`my-3 rounded-lg border px-3.5 py-2.5 ${meta.containerClass}`}
    >
      {isCollapsible ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className={`flex w-full items-center justify-between gap-2 text-left text-sm font-semibold ${meta.headerClass}`}
        >
          <span className="flex min-w-0 items-center gap-2">
            {meta.icon}
            <span className="min-w-0 break-words">{titleContent}</span>
          </span>
          <ChevronDownIcon
            size={15}
            className={`shrink-0 transition-transform ${
              expanded ? "rotate-0" : "-rotate-90"
            }`}
          />
        </button>
      ) : (
        <div className={`flex items-center gap-2 text-sm font-semibold ${meta.headerClass}`}>
          {meta.icon}
          <span className="min-w-0 break-words">{titleContent}</span>
        </div>
      )}

      {showBody && hasBody ? (
        <div className="mt-2 space-y-1.5 text-fg [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
          {blocks.map((inner, idx) =>
            renderBlock(
              inner,
              idx,
              notesById,
              onNavigateNote,
              undefined,
              resourcesById,
              onNavigateResource,
              onUploadResourceImage,
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

function renderInlineNodes(
  nodes: InlineNode[],
  notesById: Map<string, NoteSummary>,
  onNavigateNote: (id: string) => void,
  resourcesById?: Map<string, ResourceItem>,
  onNavigateResource?: (id: string) => void,
  onUploadResourceImage?: UploadResourceImageHandler,
): JSX.Element[] {
  return nodes.map((node, idx) => {
    const key = `${node.type}-${idx}`;
    switch (node.type) {
      case "text": {
        return <Fragment key={key}>{node.text}</Fragment>;
      }
      case "footnote": return <FootnoteReference key={key} id={node.id} />;
      case "code": {
        return <code key={key}>{node.text}</code>;
      }
      case "math": {
        return (
          <MathFormula
            key={key}
            tex={node.tex}
            display={Boolean(node.display)}
          />
        );
      }
      case "bold": {
        return (
          <strong key={key} className="font-semibold">
            {renderInlineNodes(
              node.children,
              notesById,
              onNavigateNote,
              resourcesById,
              onNavigateResource,
              onUploadResourceImage,
            )}
          </strong>
        );
      }
      case "italic": {
        return (
          <em key={key} className="italic">
            {renderInlineNodes(
              node.children,
              notesById,
              onNavigateNote,
              resourcesById,
              onNavigateResource,
              onUploadResourceImage,
            )}
          </em>
        );
      }
      case "strike": {
        return (
          <del key={key} className="text-fg-muted line-through">
            {renderInlineNodes(
              node.children,
              notesById,
              onNavigateNote,
              resourcesById,
              onNavigateResource,
              onUploadResourceImage,
            )}
          </del>
        );
      }
      case "highlight": {
        return (
          <mark
            key={key}
            className="rounded-[3px] bg-highlight/85 px-1 py-0.5 text-fg"
          >
            {renderInlineNodes(
              node.children,
              notesById,
              onNavigateNote,
              resourcesById,
              onNavigateResource,
              onUploadResourceImage,
            )}
          </mark>
        );
      }
      case "underline": {
        return (
          <u key={key} className="underline decoration-current underline-offset-2">
            {renderInlineNodes(
              node.children,
              notesById,
              onNavigateNote,
              resourcesById,
              onNavigateResource,
              onUploadResourceImage,
            )}
          </u>
        );
      }
      case "noteLink": {
        const target = notesById.get(node.noteId);
        if (target) {
          return (
            <button
              key={key}
              type="button"
              onClick={() => onNavigateNote(target.id)}
              title={`打开笔记：${target.title}`}
              className="mx-0.5 inline-flex items-center gap-1 rounded bg-accent-soft px-1.5 py-0.5 text-[0.9em] font-medium text-accent underline decoration-accent/40 underline-offset-2 transition-colors hover:bg-accent/15"
            >
              <LinkIcon size={12} />
              <span>{node.label}</span>
            </button>
          );
        }
        return (
          <span
            key={key}
            title="目标笔记已被删除或不存在"
            className="mx-0.5 inline-flex items-center gap-1 rounded border border-dashed border-danger/50 bg-danger-soft px-1.5 py-0.5 text-[0.88em] text-danger"
          >
            <AlertIcon size={12} />
            <span className="line-through">{node.label}</span>
            <span className="text-[0.82em]">（链接已失效）</span>
          </span>
        );
      }
      case "resourceLink": {
        const target = resourcesById?.get(node.resourceId);
        const isMissing = resourcesById !== undefined && target === undefined;
        if (isMissing) {
          return (
            <span
              key={key}
              title="资料库文件已被删除或不存在"
              className="mx-0.5 inline-flex items-center gap-1 rounded border border-dashed border-danger/50 bg-danger-soft px-1.5 py-0.5 text-[0.88em] text-danger"
            >
              <AlertIcon size={12} />
              <span className="line-through">{node.label}</span>
              <span className="text-[0.82em]">（资料已删除）</span>
            </span>
          );
        }
        const tagSuffix =
          target && target.tags.length > 0 ? ` · #${target.tags.join(" #")}` : "";
        const titleText = target
          ? `资料库 · ${RESOURCE_CATEGORY_LABELS[target.category]}${tagSuffix}`
          : "打开资料库文件";
        return (
          <button
            key={key}
            type="button"
            onClick={() => {
              if (onNavigateResource) {
                onNavigateResource(node.resourceId);
              } else {
                void api.openResource(node.resourceId);
              }
            }}
            title={titleText}
            className="mx-0.5 inline-flex items-center gap-1 rounded border border-border bg-subtle px-1.5 py-0.5 text-[0.9em] font-medium text-fg transition-colors hover:border-accent/50 hover:bg-accent-soft hover:text-accent"
          >
            {target?.category === "image" ? (
              <ImageIcon size={12} className="text-card" />
            ) : (
              <FileIcon size={12} className="text-accent" />
            )}
            <span>{node.label}</span>
          </button>
        );
      }
      case "link": {
        const isWebUrl =
          node.href.startsWith("https://") || node.href.startsWith("http://");
        return (
          <a
            key={key}
            href={node.href}
            onClick={(event) => {
              event.preventDefault();
              if (event.ctrlKey || event.metaKey) void api.openExternalLink(node.href).catch(console.error);
            }}
            title={`按住 Ctrl 点击打开：${node.href}`}
            target={isWebUrl ? "_blank" : undefined}
            rel={isWebUrl ? "noreferrer noopener" : undefined}
            className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
          >
            {node.label}
          </a>
        );
      }
      case "image": {
        return (
          <span key={key} style={{ display: "block", width: node.widthPercent !== undefined ? `${node.widthPercent}%` : "fit-content", maxWidth: "100%", marginLeft: node.align && node.align !== "left" ? "auto" : 0, marginRight: node.align && node.align !== "right" ? "auto" : 0 }}>
          <MarkdownImage
            fillWidth={node.widthPercent !== undefined}
            src={node.src}
            alt={node.alt}
            width={node.width}
            height={node.height}
          />
          </span>
        );
      }
      case "resourceImage": {
        if (node.page) return <FigurePage key={key} resourceId={node.resourceId} page={node.page} label={node.alt} />;
        const target = resourcesById?.get(node.resourceId);
        const isMissing = resourcesById !== undefined && target === undefined;
        return (
          <span key={key} style={{ display: "block", width: node.widthPercent !== undefined ? `${node.widthPercent}%` : "fit-content", maxWidth: "100%", marginLeft: node.align && node.align !== "left" ? "auto" : 0, marginRight: node.align && node.align !== "right" ? "auto" : 0 }}>
          <ResourceMarkdownImage
            fillWidth={node.widthPercent !== undefined}
            resourceId={node.resourceId}
            alt={node.alt}
            width={node.width}
            height={node.height}
            resource={target}
            isMissing={isMissing}
            onNavigateResource={onNavigateResource}
            onUploadResourceImage={onUploadResourceImage}
          />
          </span>
        );
      }
    }
  });
}

const ALIGN_CLASS: Record<TableAlign, string> = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

function renderBlock(
  block: BlockNode,
  index: number,
  notesById: Map<string, NoteSummary>,
  onNavigateNote: (id: string) => void,
  headingIndex?: number,
  resourcesById?: Map<string, ResourceItem>,
  onNavigateResource?: (id: string) => void,
  onUploadResourceImage?: UploadResourceImageHandler,
): JSX.Element {
  const key = `${block.type}-${index}`;
  switch (block.type) {
    case "heading": {
      const content = renderInlineNodes(
        block.children,
        notesById,
        onNavigateNote,
        resourcesById,
        onNavigateResource,
        onUploadResourceImage,
      );
      if (block.level === 1) {
        return (
          <h1 key={key} data-heading-index={headingIndex}>
            {content}
          </h1>
        );
      }
      if (block.level === 2) {
        return (
          <h2 key={key} data-heading-index={headingIndex}>
            {content}
          </h2>
        );
      }
      if (block.level === 3) {
        return (
          <h3 key={key} data-heading-index={headingIndex}>
            {content}
          </h3>
        );
      }
      return (
        <h4 key={key} data-heading-index={headingIndex}>
          {content}
        </h4>
      );
    }
    case "code": {
      return (
        <CodeBlock key={key} code={block.code} language={block.language} />
      );
    }
    case "math": {
      return <MathFormula key={key} tex={block.tex} display />;
    }
    case "mermaid": {
      return <MermaidDiagram key={key} code={block.code} />;
    }
    case "table": {
      return (
        <div
          key={key}
          className="scrollable my-4 overflow-x-auto rounded-lg border border-border bg-elevated/40"
        >
          <table className="w-full border-collapse text-[13px]">
            <thead className="bg-list">
              <tr className="border-b border-border">
                {block.headers.map((headerCell, colIdx) => {
                  const align = block.alignments[colIdx] ?? "left";
                  return (
                    <th
                      key={colIdx}
                      className={`px-3 py-2 font-semibold text-fg ${ALIGN_CLASS[align]}`}
                    >
                    {renderInlineNodes(
                      headerCell,
                      notesById,
                      onNavigateNote,
                      resourcesById,
                      onNavigateResource,
                      onUploadResourceImage,
                    )}
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {block.rows.map((row, rowIdx) => (
                <tr key={rowIdx} className="hover:bg-hover/40">
                  {row.map((cell, colIdx) => {
                    const align = block.alignments[colIdx] ?? "left";
                    return (
                      <td
                        key={colIdx}
                        className={`px-3 py-2 text-fg-secondary ${ALIGN_CLASS[align]}`}
                      >
                {renderInlineNodes(
                  cell,
                  notesById,
                  onNavigateNote,
                  resourcesById,
                  onNavigateResource,
                  onUploadResourceImage,
                )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "blockquote": {
      return (
        <blockquote key={key}>
          {block.children.map((line, lineIdx) => (
            <p key={lineIdx}>
              {renderInlineNodes(
                line,
                notesById,
                onNavigateNote,
                resourcesById,
                onNavigateResource,
                onUploadResourceImage,
              )}
            </p>
          ))}
        </blockquote>
      );
    }
    case "callout": {
      return (
        <MarkdownCallout
          key={key}
          calloutType={block.calloutType}
          title={block.title}
          defaultTitle={block.defaultTitle}
          fold={block.fold}
          blocks={block.blocks}
          notesById={notesById}
          onNavigateNote={onNavigateNote}
          resourcesById={resourcesById}
          onNavigateResource={onNavigateResource}
          onUploadResourceImage={onUploadResourceImage}
        />
      );
    }
    case "ul": {
      return (
        <ul key={key}>
          {block.items.map((item, itemIdx) => (
            <li key={itemIdx}>
              {renderInlineNodes(
                item,
                notesById,
                onNavigateNote,
                resourcesById,
                onNavigateResource,
                onUploadResourceImage,
              )}
            </li>
          ))}
        </ul>
      );
    }
    case "ol": {
      return (
        <ol key={key}>
          {block.items.map((item, itemIdx) => (
            <li key={itemIdx}>
              {renderInlineNodes(
                item,
                notesById,
                onNavigateNote,
                resourcesById,
                onNavigateResource,
                onUploadResourceImage,
              )}
            </li>
          ))}
        </ol>
      );
    }
    case "task": {
      return (
        <ul key={key} className="!list-none !pl-1">
          {block.items.map((item, itemIdx) => (
            <li key={itemIdx} className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={item.checked}
                readOnly
                aria-label="任务状态"
                className="mt-1.5 h-3.5 w-3.5 rounded border-border accent-accent"
              />
              <span className={item.checked ? "text-fg-muted line-through" : ""}>
                {renderInlineNodes(
                  item.children,
                  notesById,
                  onNavigateNote,
                  resourcesById,
                  onNavigateResource,
                  onUploadResourceImage,
                )}
              </span>
            </li>
          ))}
        </ul>
      );
    }
    case "hr": {
      return <hr key={key} />;
    }
    case "paragraph": {
      return (
        <p key={key} className="whitespace-pre-wrap">
          {renderInlineNodes(
            block.children,
            notesById,
            onNavigateNote,
            resourcesById,
            onNavigateResource,
            onUploadResourceImage,
          )}
        </p>
      );
    }
  }
}

/** 安全 Markdown 预览视图：支持 `./uuid.md` 双向链接与 `resource://uuid` 资料引用点击跳转。 */
export function MarkdownPreview({
  content,
  footnoteSource,
  notesById,
  onNavigateNote,
  resourcesById,
  onNavigateResource,
  onUploadResourceImage,
}: MarkdownPreviewProps): JSX.Element {
  const rootId = useId();
  if (content.trim() === "") {
    return (
      <div className="py-8 text-sm text-fg-muted">
        正文为空，切换到「编辑」模式开始写作。
      </div>
    );
  }

  const footnotes = collectFootnotes(footnoteSource ?? content);
  const definitions = new Map<string, FootnoteDefinition>();
  for (const item of footnotes.definitions) if (!definitions.has(item.id)) definitions.set(item.id, item);
  const blocks = parseMarkdownBlocks(footnoteSource === undefined ? footnotes.content : content);
  let headingCounter = 0;
  return (
    <FootnoteContext.Provider value={{ rootId, numbers: footnotes.numbers, definitions }}><div id={rootId} className="markdown-prose">
      {blocks.map((block, index) => {
        const headingIndex = block.type === "heading" ? headingCounter : undefined;
        if (block.type === "heading") {
          headingCounter += 1;
        }
        return renderBlock(
          block,
          index,
          notesById,
          onNavigateNote,
          headingIndex,
          resourcesById,
          onNavigateResource,
          onUploadResourceImage,
        );
      })}
      {footnoteSource === undefined && footnotes.numbers.size > 0 ? (
        <section className="footnotes" aria-label="脚注">
          <hr />
          <ol>
            {[...footnotes.numbers.entries()].map(([id, number]) => {
              const definition = definitions.get(id);
              if (!definition) return null;
              return <li key={id} id={`${rootId}-footnote-${number}`}>{renderInlineNodes(parseInline(definition.text), notesById, onNavigateNote, resourcesById, onNavigateResource, onUploadResourceImage)}{" "}<button type="button" className="footnote-back" aria-label={`返回脚注 ${number} 的引用`} onClick={() => { const ref = document.getElementById(rootId)?.querySelector<HTMLElement>(`[data-footnote-ref="${number}"]`) ?? null; scrollToFootnote(ref, rootId); ref?.focus({ preventScroll: true }); }}>↩</button></li>;
            })}
          </ol>
        </section>
      ) : null}
    </div></FootnoteContext.Provider>
  );
}
