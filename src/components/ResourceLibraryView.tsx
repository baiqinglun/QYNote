import { AnimatePresence } from "motion/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useWorkspaceViewMotion } from "../hooks/useWorkspaceViewMotion";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  useAddResource,
  useAddResourceFromPath,
  useDeleteResource,
  useResourcePreview,
  useResources,
  useTagStyle,
} from "../hooks";
import { api } from "../lib/api";
import {
  RESOURCE_CATEGORY_LABELS,
  RESOURCE_CATEGORY_OPTIONS,
  RESOURCE_SORT_OPTIONS,
  type ResourceCategoryFilter,
  type ResourceSortOrder,
  type ResourceViewMode,
} from "../lib/constants";
import { formatFileSize, formatRelativeTime, readFileAsBase64 } from "../lib/format";
import type { PdfCaptureResult } from "../lib/pdfjs";
import type { ResourceCategory, ResourceItem } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  FileIcon,
  FileTextIcon,
  FilmIcon,
  FolderIcon,
  GlobeIcon,
  ImageIcon,
  LayoutGridIcon,
  LinkIcon,
  ListIcon,
  MusicIcon,
  PackageIcon,
  PanelLeftIcon,
  SearchIcon,
  SpinnerIcon,
  UploadIcon,
  XIcon,
} from "./Icons";
import { AddWebResourceDialog } from "./AddWebResourceDialog";
import { ResourceDetailPanel } from "./ResourceDetailPanel";
import { ResourcePdfModal } from "./ResourcePdfModal";
import { ContainerScrollProgressBar } from "./ContainerScrollProgressBar";

function isPdfResource(item: ResourceItem): boolean {
  return (
    item.extension.toLowerCase() === "pdf" ||
    item.mimeType.toLowerCase() === "application/pdf"
  );
}

/** 网页收藏条目：纯元数据（无盘上文件），打开即跳外部浏览器 */
function isWebResource(item: ResourceItem): boolean {
  return item.category === "web";
}

const NO_EXTENSION_FILTER = "__none__";

function getExtensionFilterKey(extension: string): string {
  const clean = extension.trim().toLowerCase();
  return clean === "" ? NO_EXTENSION_FILTER : clean;
}

interface ResourceLibraryViewProps {
  viewMode: ResourceViewMode;
  onViewModeChange: (mode: ResourceViewMode) => void;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  selectedResourceId?: string | null;
  onSelectResourceId?: (id: string | null) => void;
  onNavigateNote: (id: string) => void;
  /** PDF 阅读器截图入库成功后上抛（弹层在 App 层接线） */
  onCaptureSaved: (result: PdfCaptureResult) => void;
}

function getCategoryIcon(category: ResourceCategory, size = 18): JSX.Element {
  switch (category) {
    case "image": {
      return <ImageIcon size={size} className="text-card" />;
    }
    case "document": {
      return <FileTextIcon size={size} className="text-accent" />;
    }
    case "audio": {
      return <MusicIcon size={size} className="text-long" />;
    }
    case "video": {
      return <FilmIcon size={size} className="text-success" />;
    }
    case "archive": {
      return <PackageIcon size={size} className="text-warning" />;
    }
    case "web": {
      return <GlobeIcon size={size} className="text-success" />;
    }
    case "other": {
      return <FileIcon size={size} className="text-fg-muted" />;
    }
  }
}

/** Only request image data when a card approaches the visible scroll area. */
function ResourceImage({ item, compact = false }: { item: ResourceItem; compact?: boolean }): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = containerRef.current;
    if (!element || visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setVisible(true);
    }, { rootMargin: "200px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);
  const preview = useResourcePreview(visible ? item.id : null, Boolean(item.sourcePath));
  const data = preview.data;
  const src = data?.kind === "image"
    ? data.previewUrl ?? (data.dataBase64 ? `data:${data.mimeType};base64,${data.dataBase64}` : null)
    : null;
  return (
    <div ref={containerRef} className={compact
      ? "flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded bg-subtle"
      : "mb-3 flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-md bg-subtle"}>
      {src && !failed ? (
        <img src={src} alt={item.name} loading="lazy" onError={() => setFailed(true)} className="h-full w-full object-contain" />
      ) : getCategoryIcon("image", compact ? 16 : 24)}
    </div>
  );
}

/** 本地资料库视图：多文件拖拽/选择导入、分类/标签过滤、网格/列表视图与右侧详情预览。 */
export function ResourceLibraryView({
  viewMode,
  onViewModeChange,
  isFocusMode,
  onToggleFocusMode,
  selectedResourceId,
  onSelectResourceId,
  onNavigateNote,
  onCaptureSaved,
}: ResourceLibraryViewProps): JSX.Element {
  const resourcesQuery = useResources();
  const queryClient = useQueryClient();
  const referenceQuery = useQuery({ queryKey: ["resource-reference-counts"], queryFn: () => api.resourceReferenceCounts() });
  const addMutation = useAddResource();
  const addFromPathMutation = useAddResourceFromPath();
  const deleteMutation = useDeleteResource();
  const { getTagPillProps } = useTagStyle();

  const [categoryFilter, setCategoryFilter] = useState<ResourceCategoryFilter>("all");
  const [extensionFilter, setExtensionFilter] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [onlyUnreferenced, setOnlyUnreferenced] = useState(false);
  const [batchIds, setBatchIds] = useState<Set<string>>(() => new Set());
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [sortOrder, setSortOrder] = useState<ResourceSortOrder>("updatedDesc");
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(null);
  const [pdfModalResource, setPdfModalResource] = useState<ResourceItem | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ResourceItem | null>(null);
  const [contextResource, setContextResource] = useState<{ item: ResourceItem; x: number; y: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [importingCount, setImportingCount] = useState(0);
  const [showAddWebDialog, setShowAddWebDialog] = useState(false);
  const [uploadFeedback, setUploadFeedback] = useState<{
    level: "ok" | "error";
    text: string;
  } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const listScrollRef = useRef<HTMLDivElement>(null);
  useWorkspaceViewMotion(listScrollRef, viewMode);

  const selectedId =
    selectedResourceId !== undefined ? selectedResourceId : internalSelectedId;
  const setSelectedId = useCallback(
    (id: string | null) => {
      if (onSelectResourceId) {
        onSelectResourceId(id);
      } else {
        setInternalSelectedId(id);
      }
    },
    [onSelectResourceId],
  );

  const allResources: ResourceItem[] = useMemo(
    () => resourcesQuery.data ?? [],
    [resourcesQuery.data],
  );

  /** 截图命名判重用的现有文件名列表（入库成功后 resources 查询刷新，此处同步更新） */
  const existingResourceNames = useMemo(
    () => allResources.map((item) => item.name),
    [allResources],
  );

  const totalSize = useMemo(
    () => allResources.reduce((sum, item) => sum + item.sizeBytes, 0),
    [allResources],
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<ResourceCategory, number> = {
      document: 0,
      image: 0,
      audio: 0,
      video: 0,
      archive: 0,
      other: 0,
      web: 0,
    };
    for (const item of allResources) {
      counts[item.category] += 1;
    }
    return counts;
  }, [allResources]);

  const availableExtensions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of allResources) {
      if (categoryFilter !== "all" && item.category !== categoryFilter) {
        continue;
      }
      // 网页资源无真实文件后缀（extension 为合成值 web），不参与后缀筛选
      if (item.category === "web") {
        continue;
      }
      const key = getExtensionFilterKey(item.extension);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((a, b) => {
        if (b[1] !== a[1]) {
          return b[1] - a[1];
        }
        if (a[0] === NO_EXTENSION_FILTER) {
          return 1;
        }
        if (b[0] === NO_EXTENSION_FILTER) {
          return -1;
        }
        return a[0].localeCompare(b[0], "en");
      })
      .map(([ext, count]) => ({ ext, count }));
  }, [allResources, categoryFilter]);

  useEffect(() => {
    if (
      extensionFilter !== "all" &&
      !availableExtensions.some((entry) => entry.ext === extensionFilter)
    ) {
      setExtensionFilter("all");
    }
  }, [availableExtensions, extensionFilter]);

  const filteredResources = useMemo(() => {
    const keyword = searchQuery.trim().toLowerCase();
    const extKeyword = keyword.replace(/^\.+/, "");
    const matched = allResources.filter((item) => {
      if (onlyUnreferenced && (!referenceQuery.data || (referenceQuery.data[item.id] ?? 0) > 0)) return false;
      if (categoryFilter !== "all" && item.category !== categoryFilter) {
        return false;
      }
      if (
        extensionFilter !== "all" &&
        getExtensionFilterKey(item.extension) !== extensionFilter
      ) {
        return false;
      }
      if (keyword !== "") {
        const hitName = item.name.toLowerCase().includes(keyword);
        const hitExt =
          extKeyword !== "" && item.extension.toLowerCase().includes(extKeyword);
        const hitDesc = item.description.toLowerCase().includes(keyword);
        const hitTag = item.tags.some((tag) => tag.toLowerCase().includes(keyword));
        const hitUrl = item.url !== "" && item.url.toLowerCase().includes(keyword);
        if (!hitName && !hitExt && !hitDesc && !hitTag && !hitUrl) {
          return false;
        }
      }
      return true;
    });

    const sorted = [...matched];
    switch (sortOrder) {
      case "nameAsc": {
        sorted.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
        break;
      }
      case "sizeDesc": {
        sorted.sort((a, b) => b.sizeBytes - a.sizeBytes);
        break;
      }
      case "updatedDesc": {
        sorted.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        break;
      }
    }
    return sorted;
  }, [allResources, categoryFilter, extensionFilter, searchQuery, sortOrder, onlyUnreferenced, referenceQuery.data]);

  const toggleBatchId = (id: string) => setBatchIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const deleteSelectedUnreferenced = async () => {
    setBatchDeleting(true);
    let deleted = 0;
    const failures: string[] = [];
    const remaining = new Set(batchIds);
    for (const id of batchIds) {
      try { await api.deleteUnreferencedResource(id); deleted += 1; remaining.delete(id); }
      catch (error) { failures.push(`${allResources.find((item) => item.id === id)?.name ?? id}：${error instanceof Error ? error.message : String(error)}`); }
    }
    setBatchIds(remaining);
    if (selectedId && !remaining.has(selectedId) && batchIds.has(selectedId)) setSelectedId(null);
    await Promise.all([queryClient.invalidateQueries({ queryKey: ["resources"] }), queryClient.invalidateQueries({ queryKey: ["resource-reference-counts"] }), queryClient.invalidateQueries({ queryKey: ["tags"] }), queryClient.invalidateQueries({ queryKey: ["note-links"] })]);
    setUploadFeedback(failures.length ? { level: "error", text: `已删除 ${deleted} 个；${failures.join("；")}` } : { level: "ok", text: `已删除 ${deleted} 个未引用文件` });
    setConfirmBatchDelete(false);
    setBatchDeleting(false);
  };

  const selectedResource = useMemo(
    () => allResources.find((item) => item.id === selectedId) ?? null,
    [allResources, selectedId],
  );

  const finishBatchImport = useCallback(
    (successCount: number, failures: string[], lastAddedId: string | null, link = false) => {
      setImportingCount(0);
      if (lastAddedId !== null) {
        setSelectedId(lastAddedId);
      }
      if (failures.length > 0 && successCount === 0) {
        setUploadFeedback({
          level: "error",
          text: `导入失败：${failures.join("；")}`,
        });
      } else if (failures.length > 0) {
        setUploadFeedback({
          level: "error",
          text: `已导入 ${successCount} 个文件；失败 ${failures.length} 个：${failures.join("；")}`,
        });
      } else {
        setUploadFeedback({
          level: "ok",
          text: link ? `已链接 ${successCount} 个本地文件，原文件不会同步` : `已成功导入 ${successCount} 个文件到本地资料库`,
        });
      }
    },
    [setSelectedId],
  );

  const importFilePaths = useCallback(
    async (paths: string[], link = false) => {
      if (paths.length === 0) {
        return;
      }
      setImportingCount(paths.length);
      setUploadFeedback(null);

      let successCount = 0;
      const failures: string[] = [];
      let lastAddedId: string | null = null;

      for (const path of paths) {
        const displayName = path.replace(/\\/g, "/").split("/").pop() || path;
        try {
          const created = await addFromPathMutation.mutateAsync({ path, link });
          successCount += 1;
          lastAddedId = created.id;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "导入失败";
          failures.push(`${displayName}（${msg}）`);
        }
      }

      finishBatchImport(successCount, failures, lastAddedId, link);
    },
    [addFromPathMutation, finishBatchImport],
  );

  const importFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) {
      return;
    }
    setImportingCount(files.length);
    setUploadFeedback(null);

    let successCount = 0;
    const failures: string[] = [];
    let lastAddedId: string | null = null;

    for (const file of files) {
      try {
        const dataBase64 = await readFileAsBase64(file);
        const created = await addMutation.mutateAsync({
          name: file.name,
          mimeType: file.type || undefined,
          dataBase64,
        });
        successCount += 1;
        lastAddedId = created.id;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "导入失败";
        failures.push(`${file.name}（${msg}）`);
      }
    }

    finishBatchImport(successCount, failures, lastAddedId);
  };

  const handlePickFiles = async (link = false) => {
    try {
      const picked = await api.pickResourceFiles();
      if (picked.length > 0) {
        await importFilePaths(picked, link);
      }
    } catch {
      // 非 Tauri 纯浏览器调试环境回退到原生 input[type=file]
      if (link) setUploadFeedback({ level: "error", text: "当前环境无法选择本地文件路径" });
      else fileInputRef.current?.click();
    }
  };

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          const payload = event.payload;
          if (payload.type === "enter" || payload.type === "over") {
            setIsDragging(true);
          } else if (payload.type === "leave") {
            setIsDragging(false);
          } else if (payload.type === "drop") {
            setIsDragging(false);
            if (payload.paths.length > 0) {
              void importFilePaths(payload.paths);
            }
          }
        })
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisten = fn;
          }
        })
        .catch(() => {});
    } catch {
      // 纯浏览器预览忽略 Webview 拖拽绑定
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [importFilePaths]);

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) {
      void importFiles(event.target.files);
      event.target.value = "";
    }
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    if (event.dataTransfer.files.length > 0) {
      void importFiles(event.dataTransfer.files);
    }
  };

  const handleConfirmDelete = () => {
    if (!pendingDelete) {
      return;
    }
    const targetId = pendingDelete.id;
    deleteMutation.mutate(targetId, {
      onSuccess: () => {
        setPendingDelete(null);
        if (selectedId === targetId) {
          setSelectedId(null);
        }
      },
    });
  };

  /** 打开网页收藏：走 open_external_link 协议白名单，由系统浏览器打开 */
  const handleOpenWebUrl = useCallback(async (url: string) => {
    try {
      await api.openExternalLink(url);
    } catch (err) {
      setUploadFeedback({
        level: "error",
        text: err instanceof Error ? err.message : "打开网页失败",
      });
    }
  }, []);

  /** 网页卡片主点击：选中（打开详情）并打开网页，与文件型「点击=打开」语义对齐 */
  const handleWebCardActivate = useCallback(
    (item: ResourceItem) => {
      setSelectedId(item.id);
      void handleOpenWebUrl(item.url);
    },
    [handleOpenWebUrl, setSelectedId],
  );

  return (
    <div
      className="resource-library relative flex min-h-0 flex-1 flex-col bg-canvas"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={handleFileInputChange}
        className="hidden"
        aria-hidden="true"
      />

      {/* 顶栏 */}
      <header className="resource-library-header flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={onToggleFocusMode}
            title={isFocusMode ? "展开侧栏" : "收起侧栏"}
            aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <PanelLeftIcon size={16} />
          </button>
          <FolderIcon size={16} className="text-accent" />
          <h1 className="text-sm font-semibold text-fg">资料库</h1>
          <span className="rounded-full bg-subtle px-2 py-0.5 text-[11px] font-medium tabular-nums text-fg-secondary">
            {allResources.length} 个文件 · {formatFileSize(totalSize)}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <div
            role="group"
            aria-label="资料库视图模式"
            className="inline-flex rounded-md border border-border bg-subtle p-0.5"
          >
            <button
              type="button"
              onClick={() => onViewModeChange("grid")}
              aria-label="网格视图"
              title="网格视图"
              className={`rounded-[5px] p-1 transition-colors ${
                viewMode === "grid"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              <LayoutGridIcon size={13} />
            </button>
            <button
              type="button"
              onClick={() => onViewModeChange("list")}
              aria-label="列表视图"
              title="列表视图"
              className={`rounded-[5px] p-1 transition-colors ${
                viewMode === "list"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              <ListIcon size={13} />
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handlePickFiles(true)}
            disabled={importingCount > 0}
            title="链接本机文件，不复制或同步文件；删除资料不会删除原文件"
            className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg hover:bg-hover disabled:opacity-50"
          >链接本地文件</button>
          <button
            type="button"
            onClick={() => setShowAddWebDialog(true)}
            title="收藏一个网址，可在笔记中引用"
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg hover:bg-hover"
          >
            <GlobeIcon size={13} />
            <span>添加网页</span>
          </button>
          <button
            type="button"
            onClick={() => void handlePickFiles()}
            disabled={importingCount > 0}
            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {importingCount > 0 ? <SpinnerIcon size={13} /> : <UploadIcon size={13} />}
            <span>{importingCount > 0 ? `正在导入 (${importingCount})…` : "导入文件"}</span>
          </button>
        </div>
      </header>

      {/* 导入反馈条 */}
      {uploadFeedback ? (
        <div
          className={`flex items-center justify-between gap-3 border-b px-4 py-2 text-xs ${
            uploadFeedback.level === "error"
              ? "border-danger/30 bg-danger-soft text-danger"
              : "border-success/25 bg-success-soft text-success"
          }`}
        >
          <span>{uploadFeedback.text}</span>
          <button
            type="button"
            onClick={() => setUploadFeedback(null)}
            aria-label="关闭导入提示"
            className="rounded p-0.5 opacity-75 hover:opacity-100"
          >
            <XIcon size={13} />
          </button>
        </div>
      ) : null}

      {/* 分类与搜索工具条 */}
      <div className="resource-library-controls flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-border-subtle bg-list/60 px-3 py-2 lg:px-6 lg:py-2.5">
        <div className="flex flex-wrap items-center gap-1">
          <button type="button" disabled={!referenceQuery.data} onClick={() => { setOnlyUnreferenced((value) => !value); setBatchIds(new Set()); }} className={`rounded-md px-2.5 py-1 text-xs ${onlyUnreferenced ? "bg-accent-soft text-accent" : "text-fg-secondary hover:bg-hover"} disabled:opacity-40`}>未被引用</button>
          {onlyUnreferenced && <><button type="button" onClick={() => setBatchIds(new Set(filteredResources.map((item) => item.id)))} className="rounded-md px-2 py-1 text-xs text-fg-secondary hover:bg-hover">全选当前结果</button><button type="button" disabled={batchIds.size === 0} onClick={() => setConfirmBatchDelete(true)} className="rounded-md px-2 py-1 text-xs text-danger hover:bg-danger-soft disabled:opacity-40">批量删除 ({batchIds.size})</button></>}
          <button
            type="button"
            onClick={() => setCategoryFilter("all")}
            className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
              categoryFilter === "all"
                ? "bg-elevated font-medium text-fg shadow-sm ring-1 ring-border"
                : "text-fg-secondary hover:bg-hover hover:text-fg"
            }`}
          >
            全部 ({allResources.length})
          </button>
          {RESOURCE_CATEGORY_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setCategoryFilter(opt.value)}
              className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                categoryFilter === opt.value
                  ? "bg-elevated font-medium text-fg shadow-sm ring-1 ring-border"
                  : "text-fg-secondary hover:bg-hover hover:text-fg"
              }`}
            >
              {opt.label} ({categoryCounts[opt.value]})
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-52">
            <SearchIcon
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="搜索文件名、备注或标签…"
              aria-label="搜索资料库文件"
              className="w-full rounded-md border border-border bg-elevated py-1 pl-8 pr-7 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
            {searchQuery.trim() !== "" ? (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                title="清空搜索"
                aria-label="清空搜索"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <XIcon size={12} />
              </button>
            ) : null}
          </div>

          <select
            value={extensionFilter}
            onChange={(event) => setExtensionFilter(event.target.value)}
            aria-label="按文件后缀筛选"
            title="按文件后缀筛选"
            className={`rounded-md border bg-elevated px-2 py-1 text-xs focus:border-accent focus:outline-none ${
              extensionFilter !== "all"
                ? "border-accent bg-accent-soft/40 font-medium text-accent"
                : "border-border text-fg-secondary"
            }`}
          >
            <option value="all" className="bg-elevated text-fg">
              全部后缀
            </option>
            {availableExtensions.map(({ ext, count }) => (
              <option key={ext} value={ext} className="bg-elevated text-fg">
                {ext === NO_EXTENSION_FILTER
                  ? `无后缀 (${count})`
                  : `.${ext.toUpperCase()} (${count})`}
              </option>
            ))}
          </select>

          <select
            value={sortOrder}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "updatedDesc" || value === "nameAsc" || value === "sizeDesc") {
                setSortOrder(value);
              }
            }}
            aria-label="资料库排序方式"
            className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg-secondary focus:border-accent focus:outline-none"
          >
            {RESOURCE_SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value} className="bg-elevated text-fg">
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      {referenceQuery.error && <p role="alert" className="px-6 py-1 text-xs text-danger">引用信息读取失败，无法筛选未引用文件。</p>}

      {/* 主体：文件区 + 右侧详情面板 */}
      <div className="flex min-h-0 flex-1">
        <div className="resource-library-list flex min-h-0 min-w-0 flex-1 flex-col">
          <ContainerScrollProgressBar
            containerRef={listScrollRef}
            contentKey={`${filteredResources.length}:${viewMode}:${resourcesQuery.isLoading}`}
            label="资料库浏览进度"
          />
          <div
            ref={listScrollRef}
            className="scrollable flex-1 overflow-y-auto p-6"
            style={{ scrollbarGutter: "stable" }}
          >
          {resourcesQuery.isLoading ? (
            <div data-resource-grid className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {[0, 1, 2, 3, 4, 5].map((idx) => (
                <div
                  key={idx}
                  className="h-28 animate-pulse rounded-lg border border-border-subtle bg-list p-4"
                />
              ))}
            </div>
          ) : resourcesQuery.error ? (
            <div className="mx-auto max-w-lg rounded-lg border border-danger/30 bg-danger-soft p-4 text-sm text-danger">
              加载资料库失败：
              {resourcesQuery.error instanceof Error ? resourcesQuery.error.message : "未知错误"}
            </div>
          ) : allResources.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <div className="-mt-24 w-full max-w-md rounded-xl border-2 border-dashed border-border bg-list/50 p-8 text-center">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-accent-soft text-accent">
                  <UploadIcon size={22} />
                </div>
                <h2 className="mt-4 text-base font-semibold text-fg">存放你的本地参考资料</h2>
                <p
                  className="mt-1.5 text-xs text-fg-muted"
                  title="支持 PDF、图片、代码文件、文档或压缩包等任意大小文件，直接流式复制到本地库"
                >
                  直接拖拽文件到此处，或点击下方按钮导入
                </p>
                <button
                  type="button"
                  onClick={() => void handlePickFiles()}
                  className="mt-5 inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-2 text-xs font-medium text-accent-fg shadow-sm hover:opacity-90"
                >
                  <UploadIcon size={14} />
                  <span>选择文件导入</span>
                </button>
              </div>
            </div>
          ) : filteredResources.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <div className="-mt-24 text-center">
                <p className="text-sm text-fg-secondary">
                  当前分类、后缀、标签或搜索条件下没有找到文件
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setCategoryFilter("all");
                    setExtensionFilter("all");
                    setSearchQuery("");
                    setOnlyUnreferenced(false);
                  }}
                  className="mt-3 rounded-md border border-border bg-elevated px-3.5 py-1.5 text-xs font-medium text-fg hover:bg-hover"
                >
                  查看全部文件
                </button>
              </div>
            </div>
          ) : viewMode === "grid" ? (
            <div data-resource-grid className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
              {filteredResources.map((item) => {
                const isSelected = item.id === selectedId;
                const isPdf = isPdfResource(item);
                const isWeb = isWebResource(item);
                return (
                  <div
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => (isWeb ? handleWebCardActivate(item) : setSelectedId(item.id))}
                    onContextMenu={(event) => { event.preventDefault(); setContextResource({ item, x: event.clientX, y: event.clientY }); }}
                    onDoubleClick={() => {
                      if (isPdf) {
                        setSelectedId(item.id);
                        setPdfModalResource(item);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        if (isWeb) handleWebCardActivate(item);
                        else setSelectedId(item.id);
                      }
                    }}
                    aria-current={isSelected ? "true" : undefined}
                    className={`group flex cursor-pointer flex-col justify-between rounded-lg border p-3.5 text-left transition-all ${
                      isSelected
                        ? "border-accent bg-accent-soft/40 shadow-sm ring-1 ring-accent/40"
                        : "border-border bg-elevated shadow-sm hover:border-accent/45 hover:shadow-md"
                    }`}
                  >
                    <div>
                      {onlyUnreferenced && <input type="checkbox" aria-label={`选择 ${item.name}`} checked={batchIds.has(item.id)} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} onChange={() => toggleBatchId(item.id)} />}
                      {categoryFilter === "image" && item.category === "image" && <ResourceImage item={item} />}
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex h-9 w-9 items-center justify-center rounded-md bg-subtle">
                          {getCategoryIcon(item.category, 18)}
                        </div>
                        <div className="flex items-center gap-1">
                          {!isWeb && isPdf ? (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                setSelectedId(item.id);
                                setPdfModalResource(item);
                              }}
                              className="rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent hover:bg-accent/15"
                            >
                              阅读
                            </button>
                          ) : null}
                          {!isWeb && item.extension !== "" ? (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                const key = getExtensionFilterKey(item.extension);
                                setExtensionFilter((prev) => (prev === key ? "all" : key));
                              }}
                              title={
                                extensionFilter === getExtensionFilterKey(item.extension)
                                  ? `取消筛选 .${item.extension.toUpperCase()}`
                                  : `按 .${item.extension.toUpperCase()} 后缀筛选`
                              }
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] uppercase transition-colors ${
                                extensionFilter === getExtensionFilterKey(item.extension)
                                  ? "bg-accent text-accent-fg"
                                  : "bg-subtle text-fg-secondary hover:bg-accent-soft hover:text-accent"
                              }`}
                            >
                              {item.extension}
                            </button>
                          ) : null}
                        </div>
                      </div>
                      <div className="mt-3 line-clamp-2 text-xs font-semibold leading-snug text-fg group-hover:text-accent">
                        {item.name}
                      </div>
                      {isWeb && item.url !== "" ? (
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleOpenWebUrl(item.url);
                          }}
                          title={item.url}
                          aria-label={`打开网页：${item.name}`}
                          className="mt-1 flex w-full items-center gap-1 truncate text-left text-[11px] text-accent/90 hover:text-accent hover:underline"
                        >
                          <LinkIcon size={11} className="shrink-0" />
                          <span className="truncate">{item.url}</span>
                        </button>
                      ) : null}
                      {item.description !== "" ? (
                        <p className="mt-1 line-clamp-2 text-[11px] text-fg-muted">
                          {item.description}
                        </p>
                      ) : null}
                      {item.tags.length > 0 ? (
                        <div className="mt-2 flex flex-wrap items-center gap-1">
                          {item.tags.slice(0, 3).map((tag) => {
                            const pill = getTagPillProps(tag, { active: false });
                            return (
                              <span
                                key={tag}
                                style={pill.style}
                                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${pill.className}`}
                              >
                                #{tag}
                              </span>
                            );
                          })}
                          {item.tags.length > 3 ? (
                            <span className="text-[10px] text-fg-muted">
                              +{item.tags.length - 3}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                    <div className="mt-3 flex items-center justify-between border-t border-border-subtle pt-2 text-[11px] text-fg-muted">
                      <span className="tabular-nums">{isWeb ? "网页" : formatFileSize(item.sizeBytes)} · {referenceQuery.data ? `引用笔记 ${referenceQuery.data[item.id] ?? 0}` : "引用数加载中"}</span>
                      <span>{formatRelativeTime(item.updatedAt)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-border bg-elevated">
              <ul className="divide-y divide-border-subtle">
                {filteredResources.map((item) => {
                  const isSelected = item.id === selectedId;
                  const isPdf = isPdfResource(item);
                  const isWeb = isWebResource(item);
                  return (
                    <li key={item.id}>
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => (isWeb ? handleWebCardActivate(item) : setSelectedId(item.id))}
                        onContextMenu={(event) => { event.preventDefault(); setContextResource({ item, x: event.clientX, y: event.clientY }); }}
                        onDoubleClick={() => {
                          if (isPdf) {
                            setSelectedId(item.id);
                            setPdfModalResource(item);
                          }
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            if (isWeb) handleWebCardActivate(item);
                            else setSelectedId(item.id);
                          }
                        }}
                        aria-current={isSelected ? "true" : undefined}
                        className={`flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors ${
                          isSelected ? "bg-accent-soft/50" : "hover:bg-hover/70"
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          {onlyUnreferenced && <input type="checkbox" aria-label={`选择 ${item.name}`} checked={batchIds.has(item.id)} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} onChange={() => toggleBatchId(item.id)} />}
                          {categoryFilter === "image" && item.category === "image" ? <ResourceImage item={item} compact /> : (
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-subtle">
                              {getCategoryIcon(item.category, 16)}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="truncate text-xs font-semibold text-fg">
                                {item.name}
                              </span>
                              {item.tags.slice(0, 3).map((tag) => {
                                const pill = getTagPillProps(tag, { active: false });
                                return (
                                  <span
                                    key={tag}
                                    style={pill.style}
                                    className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-0 text-[10px] font-medium ${pill.className}`}
                                  >
                                    #{tag}
                                  </span>
                                );
                              })}
                              {item.tags.length > 3 ? (
                                <span className="text-[10px] text-fg-muted">
                                  +{item.tags.length - 3}
                                </span>
                              ) : null}
                            </div>
                            {isWeb && item.url !== "" ? (
                              <div className="truncate text-[11px] text-accent/90" title={item.url}>
                                {item.url}
                              </div>
                            ) : (
                              <div className="truncate text-[11px] text-fg-muted">
                                {item.description !== ""
                                  ? item.description
                                  : RESOURCE_CATEGORY_LABELS[item.category]}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-3 text-[11px] tabular-nums text-fg-muted">
                          <span>{referenceQuery.data ? `引用笔记 ${referenceQuery.data[item.id] ?? 0}` : "引用数加载中"}</span>
                          {!isWeb && item.extension !== "" ? (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                const key = getExtensionFilterKey(item.extension);
                                setExtensionFilter((prev) => (prev === key ? "all" : key));
                              }}
                              title={
                                extensionFilter === getExtensionFilterKey(item.extension)
                                  ? `取消筛选 .${item.extension.toUpperCase()}`
                                  : `按 .${item.extension.toUpperCase()} 后缀筛选`
                              }
                              className={`rounded px-1.5 py-0.5 font-mono text-[10px] uppercase transition-colors ${
                                extensionFilter === getExtensionFilterKey(item.extension)
                                  ? "bg-accent text-accent-fg"
                                  : "bg-subtle text-fg-secondary hover:bg-accent-soft hover:text-accent"
                              }`}
                            >
                              {item.extension}
                            </button>
                          ) : null}
                          {!isWeb && isPdf ? (
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                setSelectedId(item.id);
                                setPdfModalResource(item);
                              }}
                              className="rounded bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-accent/15"
                            >
                              阅读 PDF
                            </button>
                          ) : null}
                          {!isWeb && <span>{formatFileSize(item.sizeBytes)}</span>}
                          <span className="w-20 text-right">
                            {formatRelativeTime(item.updatedAt)}
                          </span>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          </div>
        </div>

        <AnimatePresence>
          {selectedResource ? (
            <ResourceDetailPanel
              resource={selectedResource}
              onClose={() => setSelectedId(null)}
              onRequestDelete={(item) => setPendingDelete(item)}
              onNavigateNote={onNavigateNote}
              onOpenPdfReader={(item) => setPdfModalResource(item)}
            />
          ) : null}
        </AnimatePresence>
      </div>

      {/* 拖拽上传覆盖层 */}
      {isDragging ? (
        <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-canvas/80 p-8 backdrop-blur-[2px]">
          <div className="flex flex-col items-center rounded-2xl border-2 border-dashed border-accent bg-elevated px-12 py-10 text-center shadow-lg">
            <UploadIcon size={32} className="text-accent" />
            <p className="mt-3 text-base font-semibold text-fg">
              松开鼠标，将文件存入本地资料库
            </p>
            <p className="mt-1 text-xs text-fg-muted">支持一次拖入多个任意大小文件，直接流式复制入库</p>
          </div>
        </div>
      ) : null}

      {contextResource ? <div className="fixed inset-0 z-40" onClick={() => setContextResource(null)} onContextMenu={(event) => { event.preventDefault(); setContextResource(null); }}>
        <div role="menu" className="fixed rounded-lg border border-border bg-elevated p-1 shadow-lg" style={{ left: Math.min(contextResource.x, window.innerWidth - 150), top: Math.min(contextResource.y, window.innerHeight - 50) }}>
          <button type="button" role="menuitem" className="rounded px-3 py-1.5 text-xs text-danger hover:bg-danger-soft" onClick={() => { setPendingDelete(contextResource.item); setContextResource(null); }}>删除资料</button>
        </div>
      </div> : null}
      <ResourcePdfModal
        resource={pdfModalResource}
        onClose={() => setPdfModalResource(null)}
        existingNames={existingResourceNames}
        onCaptureSaved={onCaptureSaved}
      />

      <AddWebResourceDialog
        isOpen={showAddWebDialog}
        onClose={() => setShowAddWebDialog(false)}
        onSaved={(created) => setSelectedId(created.id)}
      />

      <ConfirmDialog
        isOpen={confirmBatchDelete}
        title="批量删除未引用文件？"
        description={`将删除选中的 ${batchIds.size} 个资料。库内文件会被永久删除；链接的原文件不会删除。删除前会再次检查引用。`}
        isLoading={batchDeleting}
        onClose={() => setConfirmBatchDelete(false)}
        actions={[{ label: "取消", variant: "ghost", onClick: () => setConfirmBatchDelete(false) }, { label: "确认删除", variant: "danger", onClick: () => void deleteSelectedUnreferenced() }]}
      />
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title="从资料库删除文件？"
        description={
          pendingDelete
            ? `${pendingDelete.sourcePath ? `将移除「${pendingDelete.name}」的资料链接，原文件不会删除。` : `将永久删除「${pendingDelete.name}」及其本地存储文件，此操作无法撤销。`}${(referenceQuery.data?.[pendingDelete.id] ?? 0) > 0 ? ` 该资料被 ${referenceQuery.data?.[pendingDelete.id]} 篇笔记或表格引用。` : ""}`
            : ""
        }
        isLoading={deleteMutation.isPending}
        onClose={() => setPendingDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingDelete(null),
          },
          {
            label: "确认删除",
            variant: "danger",
            onClick: handleConfirmDelete,
          },
        ]}
      />
    </div>
  );
}
