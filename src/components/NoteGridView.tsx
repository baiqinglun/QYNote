import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  canvasQueryKey,
  useCanvasQuery,
  useNoteCards,
  useToggleNoteStatus,
} from "../hooks";
import { api } from "../lib/api";
import {
  CANVAS_NOTE_SIZE,
  findFreeSpot,
  type Point,
  type Rect,
} from "../lib/canvasMath";
import {
  CATEGORY_LABELS,
  SORT_OPTIONS,
  STATUS_LABELS,
  type GridDensity,
  type KindFilter,
  type SortOrder,
  type StatusFilter,
} from "../lib/constants";
import {
  describeFilterRule,
  matchesSavedFilter,
  type FilterableItem,
  type SavedFilter,
} from "../lib/noteFilters";
import type {
  CanvasEntity,
  CanvasItem,
  FlowchartListItem,
  NoteGridItem,
  NoteKind,
  NoteStatus,
  NoteSummary,
  ResourceItem,
  SketchListItem,
  DrawioListItem,
} from "../lib/types";
import { CanvasGridCard } from "./CanvasGridCard";
import { FlowchartGridCard } from "./FlowchartGridCard";
import { GridNoteCard } from "./GridNoteCard";
import { ContainerScrollProgressBar } from "./ContainerScrollProgressBar";
import {
  CanvasIcon,
  CardIcon,
  DiagramIcon,
  DocumentIcon,
  EditIcon,
  FilterIcon,
  GridCompactIcon,
  LayoutGridIcon,
  PanelLeftIcon,
  PlusIcon,
  SearchIcon,
  SketchIcon,
  DrawioIcon,
  SpinnerIcon,
  TableIcon,
  UploadIcon,
  XIcon,
} from "./Icons";
import { SketchGridCard } from "./SketchGridCard";
import { DrawioGridCard } from "./drawio/DrawioGridCard";
import { CardHoverPreview } from "./CardHoverPreview";
import { ConfirmDialog } from "./ConfirmDialog";

export interface GridScrollSnapshot {
  scrollTop: number;
  visibleCount: number;
}

interface NoteGridViewProps {
  notesById: Map<string, NoteSummary>;
  resourcesById?: Map<string, ResourceItem>;
  /** 「添加到画布」的目标画布 id（当前选中画布，D5；空串 = 画布列表未就绪） */
  targetCanvasId: string;
  kindFilter: KindFilter;
  onKindFilter: (filter: KindFilter) => void;
  statusFilter: StatusFilter;
  onStatusFilter: (filter: StatusFilter) => void;
  selectedTag: string | null;
  onSelectedTagChange: (tag: string | null) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  searchInputRef?: RefObject<HTMLInputElement>;
  sortOrder: SortOrder;
  onSortChange: (order: SortOrder) => void;
  gridDensity: GridDensity;
  onGridDensityChange: (density: GridDensity) => void;
  initialScrollSnapshot: GridScrollSnapshot | null;
  onSaveScrollSnapshot: (snapshot: GridScrollSnapshot) => void;
  onClearScrollSnapshot: () => void;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  isCreating: boolean;
  onSelectNote: (id: string) => void;
  onCreateNote: (kind: NoteKind) => void;
  /** 入口已收敛至导航栏「导入」菜单；保留 prop 以兼容 App 壳层调用。 */
  onOpenImport: () => void;
  activeFilter: SavedFilter | null;
  onEditActiveFilter: () => void;
  onSaveAsFilter: () => void;
  canvases: CanvasEntity[];
  canvasesLoading: boolean;
  onOpenCanvas: (id: string) => void;
  onCreateCanvas: () => void;
  onRenameCanvas: (id: string, name: string) => void;
  onUpdateCanvasMeta: (
    id: string,
    patch: { tags?: string[]; status?: NoteStatus },
  ) => void;
  onDeleteCanvas: (id: string) => void;
  flowcharts: FlowchartListItem[];
  flowchartsLoading: boolean;
  onOpenFlowchart: (fileName: string) => void;
  onCreateFlowchart: () => void;
  onRenameFlowchart: (fileName: string, newTitle: string) => void;
  onUpdateFlowchartMeta: (
    fileName: string,
    patch: { tags?: string[]; status?: NoteStatus },
  ) => void;
  onDeleteFlowchart: (doc: FlowchartListItem) => void;
  sketches: SketchListItem[];
  sketchesLoading: boolean;
  drawios: DrawioListItem[];
  drawiosLoading: boolean;
  onOpenDrawio: (fileName: string) => void;
  onCreateDrawio: () => void;
  /** 导入 .drawio 文件（校验与落盘在 App 层，导入即新建并打开） */
  onImportDrawio: (file: File) => void;
  onRenameDrawio: (fileName: string, newTitle: string) => void;
  onOpenSketch: (fileName: string) => void;
  onCreateSketch: () => void;
  onRenameSketch: (fileName: string, newTitle: string) => void;
  onUpdateDrawioMeta: (
    fileName: string,
    patch: { tags?: string[]; status?: "draft" | "archived" },
  ) => void;
  onDeleteDrawio: (doc: DrawioListItem) => void;
  onUpdateSketchMeta: (
    fileName: string,
    patch: { tags?: string[]; status?: NoteStatus },
  ) => void;
  onDeleteSketch: (doc: SketchListItem) => void;
  onBulkDeleteEntry: (kind: "note" | "canvas" | "flowchart" | "sketch" | "drawio", id: string) => Promise<void>;
}

type UnifiedGridEntry = (
  | { entryType: "note"; note: NoteGridItem }
  | { entryType: "canvas"; canvas: CanvasEntity }
  | { entryType: "flowchart"; flowchart: FlowchartListItem }
  | { entryType: "sketch"; sketch: SketchListItem }
  | { entryType: "drawio"; drawio: DrawioListItem }
) & {
  filterable: FilterableItem;
};

const STATUS_SEGMENTS: { value: StatusFilter; label: string }[] = [
  { value: "all", label: "全部状态" },
  { value: "draft", label: STATUS_LABELS.draft },
  { value: "archived", label: STATUS_LABELS.archived },
];

const GRID_BATCH_SIZE = 24;

/** 独立全宽「网格查看」界面：分批懒加载 + 卡片内渲染态 Markdown 预览。 */
export function NoteGridView({
  notesById,
  resourcesById,
  targetCanvasId,
  kindFilter,
  onKindFilter,
  statusFilter,
  onStatusFilter,
  selectedTag,
  onSelectedTagChange,
  searchQuery,
  onSearchChange,
  searchInputRef,
  sortOrder,
  onSortChange,
  gridDensity,
  onGridDensityChange,
  initialScrollSnapshot,
  onSaveScrollSnapshot,
  onClearScrollSnapshot,
  isFocusMode,
  onToggleFocusMode,
  isCreating,
  onSelectNote,
  onCreateNote,
  activeFilter,
  onEditActiveFilter,
  onSaveAsFilter,
  canvases,
  canvasesLoading,
  onOpenCanvas,
  onCreateCanvas,
  onRenameCanvas,
  onUpdateCanvasMeta,
  onDeleteCanvas,
  flowcharts,
  flowchartsLoading,
  onOpenFlowchart,
  onCreateFlowchart,
  onRenameFlowchart,
  onUpdateFlowchartMeta,
  onDeleteFlowchart,
  sketches,
  sketchesLoading,
  drawios,
  drawiosLoading,
  onOpenDrawio,
  onCreateDrawio,
  onImportDrawio,
  onRenameDrawio,
  onUpdateDrawioMeta,
  onDeleteDrawio,
  onOpenSketch,
  onCreateSketch,
  onRenameSketch,
  onUpdateSketchMeta,
  onDeleteSketch,
  onBulkDeleteEntry,
}: NoteGridViewProps): JSX.Element {
  const cardsQuery = useNoteCards();
  const toggleStatusMutation = useToggleNoteStatus();
  // 「已在画布」判定按目标画布的项集合（D5：同一笔记可分别进入不同画布）
  const canvasQuery = useCanvasQuery(targetCanvasId);
  const queryClient = useQueryClient();
  const [visibleCount, setVisibleCount] = useState(() =>
    Math.max(GRID_BATCH_SIZE, initialScrollSnapshot?.visibleCount ?? GRID_BATCH_SIZE),
  );
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const gridScrollRef = useRef<HTMLDivElement>(null);
  const drawioImportInputRef = useRef<HTMLInputElement>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [showBulkActions, setShowBulkActions] = useState(false);
  const [bulkProgress, setBulkProgress] = useState({ completed: 0, total: 0 });
  const [bulkTag, setBulkTag] = useState("");
  const [bulkFeedback, setBulkFeedback] = useState("");
  const [deleteSnapshot, setDeleteSnapshot] = useState<UnifiedGridEntry[] | null>(null);
  const restoredSnapshotRef = useRef<GridScrollSnapshot | null>(null);

  const allCards: NoteGridItem[] = useMemo(
    () => cardsQuery.data ?? [],
    [cardsQuery.data],
  );

  const isCanvasOnly = activeFilter === null && kindFilter === "canvas";
  const isFlowchartOnly = activeFilter === null && kindFilter === "flowchart";
  const isSketchOnly = activeFilter === null && kindFilter === "sketch";
  const isDrawioOnly = activeFilter === null && kindFilter === "drawio";

  const filteredEntries = useMemo<UnifiedGridEntry[]>(() => {
    const keyword = searchQuery.trim().toLowerCase();
    const candidates: UnifiedGridEntry[] = [
      ...allCards.map((card) => ({
        entryType: "note" as const,
        note: card,
        filterable: {
          kind: card.kind,
          status: card.status,
          tags: card.tags,
          title: card.title,
          excerpt: card.excerpt,
          createdAt: card.createdAt,
          updatedAt: card.updatedAt,
        },
      })),
      ...canvases.map((canvas) => ({
        entryType: "canvas" as const,
        canvas,
        filterable: {
          kind: "canvas" as const,
          status: canvas.status,
          tags: canvas.tags,
          title: canvas.name,
          excerpt: "",
          createdAt: canvas.createdAt,
          updatedAt: canvas.updatedAt,
        },
      })),
      ...flowcharts.map((doc) => ({
        entryType: "flowchart" as const,
        flowchart: doc,
        filterable: {
          kind: "flowchart" as const,
          status: doc.status,
          tags: doc.tags,
          title: doc.title.trim() || doc.fileName,
          excerpt: doc.fileName,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        },
      })),
      ...sketches.map((doc) => ({
        entryType: "sketch" as const,
        sketch: doc,
        filterable: {
          kind: "sketch" as const,
          status: doc.status,
          tags: doc.tags,
          title: doc.title.trim() || doc.fileName,
          excerpt: doc.fileName,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        },
      })),
      ...drawios.map((doc) => ({
        entryType: "drawio" as const,
        drawio: doc,
        filterable: {
          kind: "drawio" as const,
          status: doc.status,
          tags: doc.tags,
          title: doc.fileName,
          excerpt: doc.fileName,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        },
      })),
    ];

    const entries = candidates.filter(({ filterable }) => {
      if (activeFilter !== null && !matchesSavedFilter(filterable, activeFilter)) {
        return false;
      }
      if (activeFilter === null && kindFilter !== "all" && filterable.kind !== kindFilter) {
        return false;
      }
      if (statusFilter !== "all" && filterable.status !== statusFilter) {
        return false;
      }
      if (selectedTag !== null && !filterable.tags.includes(selectedTag)) {
        return false;
      }
      if (keyword !== "") {
        const hitTitle = filterable.title.toLowerCase().includes(keyword);
        const hitExcerpt = filterable.excerpt.toLowerCase().includes(keyword);
        const hitTag = filterable.tags.some((t) => t.toLowerCase().includes(keyword));
        if (!hitTitle && !hitExcerpt && !hitTag) {
          return false;
        }
      }
      return true;
    });

    entries.sort((a, b) => {
      switch (sortOrder) {
        case "createdDesc":
          return b.filterable.createdAt.localeCompare(a.filterable.createdAt);
        case "titleAsc":
          return a.filterable.title.localeCompare(b.filterable.title, "zh-Hans-CN");
        case "updatedDesc":
          return b.filterable.updatedAt.localeCompare(a.filterable.updatedAt);
      }
    });
    return entries;
  }, [
    allCards,
    canvases,
    flowcharts,
    sketches,
    drawios,
    activeFilter,
    kindFilter,
    statusFilter,
    selectedTag,
    searchQuery,
    sortOrder,
  ]);

  const totalLibraryEntries =
    activeFilter !== null || kindFilter === "all"
      ? allCards.length + canvases.length + flowcharts.length + sketches.length + drawios.length
      : isCanvasOnly
        ? canvases.length
        : isFlowchartOnly
          ? flowcharts.length
          : isDrawioOnly
            ? drawios.length
          : isSketchOnly
            ? sketches.length
            : allCards.filter((card) => card.kind === kindFilter).length;

  const isEntriesLoading = isCanvasOnly
    ? canvasesLoading
    : isFlowchartOnly
      ? flowchartsLoading
      : isDrawioOnly
        ? drawiosLoading
      : isSketchOnly
        ? sketchesLoading
        : cardsQuery.isLoading || ((activeFilter !== null || kindFilter === "all") && (canvasesLoading || flowchartsLoading || sketchesLoading || drawiosLoading));
  const bulkDisabled = bulkBusy || cardsQuery.isLoading || canvasesLoading || flowchartsLoading || sketchesLoading || drawiosLoading;

  const hasActiveFilter =
    statusFilter !== "all" ||
    selectedTag !== null ||
    searchQuery.trim() !== "" ||
    (activeFilter === null && kindFilter !== "all");

  const runBulk = async (operation: "draft" | "archived" | "addTag" | "removeTag" | "delete", selected: UnifiedGridEntry[] = filteredEntries) => {
    const tag = bulkTag.trim();
    if (bulkBusy || ((operation === "addTag" || operation === "removeTag") && !tag)) return;
    const targets = [...selected];
    setBulkBusy(true);
    setBulkProgress({ completed: 0, total: targets.length });
    setBulkFeedback("");
    let succeeded = 0;
    const failures: string[] = [];
    const processEntry = async (entry: UnifiedGridEntry) => {
      try {
        const id = entry.entryType === "note" ? entry.note.id : entry.entryType === "canvas" ? entry.canvas.id : entry.entryType === "flowchart" ? entry.flowchart.fileName : entry.entryType === "drawio" ? entry.drawio.fileName : entry.sketch.fileName;
        if (operation === "delete") {
          await onBulkDeleteEntry(entry.entryType, id);
        } else {
          const status = operation === "draft" || operation === "archived" ? operation : undefined;
          if (status === entry.filterable.status) { succeeded++; return; }
          if (entry.entryType === "note") {
            const detail = await api.getNote(id);
            const tags = operation === "addTag" ? [...new Set([...detail.tags, tag])] : operation === "removeTag" ? detail.tags.filter((t) => t !== tag) : detail.tags;
            await api.saveNote({ id, baseVersion: detail.saveVersion, baseRevision: detail.revision, title: detail.title, kind: detail.kind, content: detail.content, status: status ?? detail.status, tags, properties: detail.properties, bumpVersion: false });
          } else {
            const tags = operation === "addTag" ? [...new Set([...entry.filterable.tags, tag])] : operation === "removeTag" ? entry.filterable.tags.filter((t) => t !== tag) : undefined;
            const patch = { status, tags };
            if (entry.entryType === "canvas") await api.canvasUpdateMeta(id, patch);
            else if (entry.entryType === "flowchart") await api.flowchartsUpdateMeta(id, patch);
            else if (entry.entryType === "drawio") await api.drawiosMetaSave({ fileName: id, status: patch.status, tags: patch.tags });
            else await api.sketchesUpdateMeta(id, patch);
          }
        }
        succeeded++;
      } catch (error) {
        const message = error instanceof Error ? error.message : typeof error === "object" && error !== null && "message" in error ? String(error.message) : String(error);
        failures.push(`${entry.filterable.title}：${message}`);
      } finally {
        setBulkProgress((progress) => ({ ...progress, completed: progress.completed + 1 }));
      }
    };
    // Keep canvas deletions ordered so the last-canvas safeguard is preserved.
    const canvasDeletes = operation === "delete" ? targets.filter((entry) => entry.entryType === "canvas") : [];
    const parallelTargets = operation === "delete" ? targets.filter((entry) => entry.entryType !== "canvas") : targets;
    let nextIndex = 0;
    const worker = async () => {
      while (nextIndex < parallelTargets.length) {
        const entry = parallelTargets[nextIndex++];
        if (entry) await processEntry(entry);
      }
    };
    await Promise.all([
      ...Array.from({ length: Math.min(canvasDeletes.length ? 3 : 4, parallelTargets.length) }, () => worker()),
      (async () => { for (const entry of canvasDeletes) await processEntry(entry); })(),
    ]);
    await Promise.all(["notes", "note-cards", "note", "tags", "canvases", "canvas", "flowcharts", "sketches", "note-links", "resource-backlinks", "drawios"].map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
    setBulkFeedback(`已处理 ${succeeded} 项${failures.length ? `；失败 ${failures.length} 项：${failures.join("；")}` : ""}`);
    setBulkBusy(false);
    setDeleteSnapshot(null);
  };

  const filterKey = `${activeFilter?.id ?? ""}|${activeFilter?.updatedAt ?? ""}|${kindFilter}|${statusFilter}|${selectedTag ?? ""}|${searchQuery}|${sortOrder}`;
  const prevFilterKeyRef = useRef(filterKey);
  useEffect(() => {
    if (prevFilterKeyRef.current !== filterKey) {
      prevFilterKeyRef.current = filterKey;
      setVisibleCount(GRID_BATCH_SIZE);
      onClearScrollSnapshot();
      if (gridScrollRef.current) {
        gridScrollRef.current.scrollTop = 0;
      }
    }
  }, [filterKey, onClearScrollSnapshot]);

  useLayoutEffect(() => {
    if (
      !initialScrollSnapshot ||
      isEntriesLoading ||
      restoredSnapshotRef.current === initialScrollSnapshot
    ) {
      return;
    }
    restoredSnapshotRef.current = initialScrollSnapshot;

    const applyScroll = () => {
      const el = gridScrollRef.current;
      if (!el) {
        return;
      }
      const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(initialScrollSnapshot.scrollTop, maxScroll);
    };

    applyScroll();
    const rafId = window.requestAnimationFrame(applyScroll);
    return () => window.cancelAnimationFrame(rafId);
  }, [initialScrollSnapshot, isEntriesLoading]);

  const visibleEntries = useMemo(
    () => filteredEntries.slice(0, visibleCount),
    [filteredEntries, visibleCount],
  );
  const hasMoreCards = visibleCount < filteredEntries.length;

  useEffect(() => {
    if (!hasMoreCards || typeof IntersectionObserver === "undefined") {
      return;
    }
    const sentinel = loadMoreRef.current;
    if (!sentinel) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) => prev + GRID_BATCH_SIZE);
        }
      },
      { rootMargin: "240px 0px" },
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreCards, filteredEntries.length]);

  const resetFilters = () => {
    if (activeFilter !== null || kindFilter === "all") {
      onKindFilter("all");
    }
    onStatusFilter("all");
    onSearchChange("");
    onSelectedTagChange(null);
  };

  const handleSelectCard = (id: string) => {
    onSaveScrollSnapshot({
      scrollTop: gridScrollRef.current?.scrollTop ?? 0,
      visibleCount,
    });
    onSelectNote(id);
  };

  const canvasNoteIds = useMemo(
    () =>
      new Set(
        (canvasQuery.data ?? [])
          .map((item) => item.noteId)
          .filter((id): id is string => id !== null),
      ),
    [canvasQuery.data],
  );

  /** 「添加到画布」：落在目标画布原点附近的空闲位置（网格视图无视口，落点由画布侧散布语义承接）。 */
  const handleAddToCanvas = (card: NoteGridItem): void => {
    if (targetCanvasId === "") {
      return;
    }
    const occupied: Rect[] = (canvasQuery.data ?? [])
      .filter((item: CanvasItem) => item.itemType === "note")
      .map((item: CanvasItem) => ({
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
      }));
    const spot: Point = findFreeSpot(occupied, CANVAS_NOTE_SIZE, { x: 0, y: 0 });
    void api
      .canvasCreateItem({
        canvasId: targetCanvasId,
        itemType: "note",
        noteId: card.id,
        x: spot.x,
        y: spot.y,
      })
      .then(() =>
        queryClient.invalidateQueries({ queryKey: canvasQueryKey(targetCanvasId) }),
      )
      .catch(() => {
        // 创建失败（如已被占用）静默忽略：菜单状态由 invalidate 后的数据决定
      });
  };

  const gridColsClass =
    gridDensity === "compact"
      ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 gap-3"
      : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 gap-4";

  const headerTitle =
    activeFilter !== null
      ? activeFilter.name
      : kindFilter === "all"
        ? "全部"
        : CATEGORY_LABELS[kindFilter];
  const headerIcon =
    activeFilter !== null ? (
      <FilterIcon size={16} className="text-accent" />
    ) : kindFilter === "card" ? (
      <CardIcon size={16} className="text-accent" />
    ) : kindFilter === "long" ? (
      <DocumentIcon size={16} className="text-accent" />
    ) : kindFilter === "table" ? (
      <TableIcon size={16} className="text-accent" />
    ) : kindFilter === "canvas" ? (
      <CanvasIcon size={16} className="text-accent" />
    ) : kindFilter === "flowchart" ? (
      <DiagramIcon size={16} className="text-accent" />
    ) : kindFilter === "sketch" ? (
      <SketchIcon size={16} className="text-accent" />
    ) : kindFilter === "drawio" ? (
      <DrawioIcon size={16} className="text-accent" />
    ) : (
      <LayoutGridIcon size={16} className="text-accent" />
    );

  const searchPlaceholder = "搜索标题、内容或标签…";

  const filters = (
    <div className="note-filter-options space-y-2">
      <div className="flex flex-wrap items-center justify-end gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {hasActiveFilter ? (
            <button
              type="button"
              onClick={resetFilters}
              className="rounded-md px-2 py-1 text-xs text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              重置筛选
            </button>
          ) : null}
          {activeFilter === null ? (
            <button
              type="button"
              onClick={onSaveAsFilter}
              title="将当前筛选条件保存为筛选器"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
            >
              <FilterIcon size={12} />
              <span>存为筛选器</span>
            </button>
          ) : null}
          <select
            value={sortOrder}
            onChange={(event) => {
              const value = event.target.value;
              if (value === "updatedDesc" || value === "createdDesc" || value === "titleAsc") {
                onSortChange(value);
              }
            }}
            aria-label="网格排序方式"
            className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg-secondary focus:border-accent focus:outline-none"
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value} className="bg-elevated text-fg">
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        </div>

        {activeFilter !== null ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-fg-muted">
            {activeFilter.matchMode === "all" ? "满足全部：" : "满足任一："}
          </span>
          {activeFilter.rules.length === 0 ? (
            <span className="rounded-full border border-border-subtle bg-elevated px-2.5 py-0.5 text-[11px] text-fg-muted">
              无条件（匹配全部）
            </span>
          ) : (
            activeFilter.rules.map((rule) => (
              <span
                key={rule.id}
                className="rounded-full border border-border-subtle bg-elevated px-2.5 py-0.5 text-[11px] text-fg-secondary"
              >
                {describeFilterRule(rule)}
              </span>
            ))
          )}
          <button
            type="button"
            onClick={onEditActiveFilter}
            className="rounded-md px-2 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent-soft"
          >
            编辑规则
          </button>
        </div>
        ) : null}

    </div>
  );

  return (
    <div className="note-grid-view flex min-h-0 flex-1 flex-col bg-canvas">
      {/* 顶栏 */}
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4 lg:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onToggleFocusMode}
            title={isFocusMode ? "展开侧栏" : "收起侧栏"}
            aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <PanelLeftIcon size={16} />
          </button>
          {headerIcon}
          <h1 className="truncate text-base font-semibold tracking-tight text-fg">{headerTitle}</h1>
          <span aria-label={`显示 ${filteredEntries.length} 项，共 ${totalLibraryEntries} 项`} className="rounded-md bg-subtle px-2 py-0.5 text-[11px] font-medium tabular-nums text-fg-secondary">
            {filteredEntries.length} / {totalLibraryEntries}
          </span>
          {activeFilter !== null ? (
            <button
              type="button"
              onClick={onEditActiveFilter}
              title="编辑筛选器名称和规则"
              aria-label="编辑筛选器"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
            >
              <EditIcon size={11} />
              <span>编辑</span>
            </button>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {/* 网格密度：图标分段（舒适 = 疏朗网格，紧凑 = 高密度网格） */}
          <div
            role="group"
            aria-label="网格密度"
            className="inline-flex rounded-md border border-border bg-subtle p-0.5"
          >
            <button
              type="button"
              onClick={() => onGridDensityChange("comfortable")}
              title="舒适密度"
              aria-label="舒适密度"
              aria-pressed={gridDensity === "comfortable"}
              className={`rounded-[5px] p-1 transition-colors ${
                gridDensity === "comfortable"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              <LayoutGridIcon size={14} />
            </button>
            <button
              type="button"
              onClick={() => onGridDensityChange("compact")}
              title="紧凑密度"
              aria-label="紧凑密度"
              aria-pressed={gridDensity === "compact"}
              className={`rounded-[5px] p-1 transition-colors ${
                gridDensity === "compact"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              <GridCompactIcon size={14} />
            </button>
          </div>
          {isCanvasOnly ? (
            <button
              type="button"
              onClick={onCreateCanvas}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90"
            >
              <PlusIcon size={13} />
              <span>新建画布</span>
            </button>
          ) : isFlowchartOnly ? (
            <button
              type="button"
              onClick={onCreateFlowchart}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90"
            >
              <PlusIcon size={13} />
              <span>新建流程图</span>
            </button>
          ) : isDrawioOnly ? (
            <>
              <button
                type="button"
                onClick={() => drawioImportInputRef.current?.click()}
                title="导入 .drawio 文件（导入即新建一张图表）"
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs font-medium text-fg shadow-sm transition-colors hover:bg-hover"
              >
                <UploadIcon size={13} />
                <span>导入 .drawio</span>
              </button>
              <button
                type="button"
                onClick={onCreateDrawio}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90"
              >
                <PlusIcon size={13} />
                <span>新建图表</span>
              </button>
            </>
          ) : isSketchOnly ? (
            <button
              type="button"
              onClick={onCreateSketch}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90"
            >
              <PlusIcon size={13} />
              <span>新建手绘</span>
            </button>
          ) : null}
        </div>
      </header>

      {/* 隐藏的 .drawio 导入入口（drawio-only 头部/空态按钮触发；校验与落盘在 App 层） */}
      <input
        ref={drawioImportInputRef}
        type="file"
        accept=".drawio"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file !== undefined) {
            onImportDrawio(file);
          }
        }}
      />

      {/* 多维筛选工具条 */}
      <div className="note-grid-controls shrink-0 space-y-2 border-b border-border-subtle bg-list/40 px-3 py-2 lg:px-6 lg:py-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="note-grid-search min-w-[10rem]">
            <div className="relative w-full max-w-56 lg:w-52">
              <SearchIcon
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder={searchPlaceholder}
                aria-label="在网格中搜索"
                className="h-9 w-full rounded-md border border-border bg-elevated pl-8 pr-7 text-base text-fg lg:h-8 lg:text-xs placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
              {searchQuery.trim() !== "" ? (
                <button
                  type="button"
                  onClick={() => onSearchChange("")}
                  aria-label="清空搜索"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:bg-hover hover:text-fg"
                >
                  <XIcon size={12} />
                </button>
              ) : null}
            </div>

          </div>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="按状态筛选"
            className="inline-flex rounded-md border border-border bg-elevated p-0.5"
          >
            {STATUS_SEGMENTS.map((seg) => (
              <button
                key={seg.value}
                type="button"
                onClick={() => onStatusFilter(seg.value)}
                className={`rounded-[5px] px-2 py-0.5 text-xs transition-colors ${
                  statusFilter === seg.value
                    ? "bg-subtle font-medium text-fg"
                    : "text-fg-secondary hover:text-fg"
                }`}
              >
                {seg.label}
              </button>
            ))}
          </div>
        </div>

        </div>
        {filters}
        {(filteredEntries.length > 0 || bulkBusy) && <div className="flex flex-wrap items-center gap-2 text-xs lg:col-span-2" aria-label="筛选结果批量操作">
          <span className="text-fg-secondary">筛选结果 {filteredEntries.length} 项</span>
          <button type="button" aria-expanded={showBulkActions} aria-controls="note-grid-bulk-actions" onClick={() => setShowBulkActions((open) => !open)} className="rounded-md px-2 py-1 font-medium text-accent hover:bg-accent-soft">{showBulkActions ? "收起批量操作" : "批量操作"}</button>
          <div id="note-grid-bulk-actions" hidden={!showBulkActions} className={showBulkActions ? "flex flex-wrap items-center gap-2" : "hidden"}>
          <button type="button" disabled={bulkDisabled} onClick={() => void runBulk("archived")} className="rounded border border-border bg-elevated px-2 py-1 disabled:opacity-50">全部归档</button>
          <button type="button" disabled={bulkDisabled} onClick={() => void runBulk("draft")} className="rounded border border-border bg-elevated px-2 py-1 disabled:opacity-50">全部设为草稿</button>
          <input aria-label="批量操作标签" value={bulkTag} onChange={(event) => setBulkTag(event.target.value)} placeholder="标签名称" className="w-24 rounded border border-border bg-elevated px-2 py-1 text-xs" />
          <button type="button" disabled={bulkDisabled || !bulkTag.trim()} onClick={() => void runBulk("addTag")} className="rounded border border-border bg-elevated px-2 py-1 disabled:opacity-50">添加标签</button>
          <button type="button" disabled={bulkDisabled || !bulkTag.trim()} onClick={() => void runBulk("removeTag")} className="rounded border border-border bg-elevated px-2 py-1 disabled:opacity-50">删除标签</button>
          <button type="button" disabled={bulkDisabled} onClick={() => setDeleteSnapshot([...filteredEntries])} className="rounded border border-danger/40 px-2 py-1 text-danger disabled:opacity-50">删除筛选结果</button>
          </div>
          {bulkBusy && <span role="status" className="inline-flex items-center gap-1.5 text-fg-muted"><SpinnerIcon size={14} className="motion-reduce:animate-none" aria-hidden="true" />处理中 {bulkProgress.completed}/{bulkProgress.total}</span>}
        </div>}
        {bulkFeedback && <p role="status" className="text-xs text-fg-secondary lg:col-span-2">{bulkFeedback}</p>}
      </div>

      <ContainerScrollProgressBar
        containerRef={gridScrollRef}
        contentKey={`${filteredEntries.length}:${gridDensity}:${isEntriesLoading}`}
        label="网格浏览进度"
      />

      {/* 网格内容区 */}
      <div
        ref={gridScrollRef}
        className="scrollable flex-1 overflow-y-auto p-6"
        style={{ scrollbarGutter: "stable" }}
      >
        <CardHoverPreview containerRef={gridScrollRef} />
        {isEntriesLoading ? (
          <div data-note-grid role="status" aria-label="正在加载卡片" className={`grid ${gridColsClass}`}>
            {[0, 1, 2, 3, 4, 5, 6, 7].map((idx) => (
              <div
                key={idx}
                aria-hidden="true"
                className="flex h-44 flex-col gap-3 rounded-lg border border-border-subtle bg-list p-4"
              >
                <span className="skeleton-shimmer h-4 w-2/3 rounded" />
                <span className="skeleton-shimmer h-3 w-full rounded" />
                <span className="skeleton-shimmer h-3 w-5/6 rounded" />
                <span className="skeleton-shimmer h-3 w-1/2 rounded" />
              </div>
            ))}
          </div>
        ) : !isCanvasOnly && !isFlowchartOnly && !isSketchOnly && cardsQuery.error ? (
          <div className="mx-auto max-w-lg rounded-lg border border-danger/30 bg-danger-soft p-4 text-sm text-danger">
            加载网格数据失败：
            {cardsQuery.error instanceof Error ? cardsQuery.error.message : "未知错误"}
          </div>
        ) : totalLibraryEntries === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div className="-mt-24 text-center">
              {isCanvasOnly ? (
                <>
                  <p className="text-sm text-fg-secondary">还没有画布</p>
                  <div className="mt-4 flex justify-center">
                    <button
                      type="button"
                      onClick={onCreateCanvas}
                      className="rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90"
                    >
                      新建第一张画布
                    </button>
                  </div>
                </>
              ) : isFlowchartOnly ? (
                <>
                  <p className="text-sm text-fg-secondary">还没有流程图</p>
                  <div className="mt-4 flex justify-center">
                    <button
                      type="button"
                      onClick={onCreateFlowchart}
                      className="rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90"
                    >
                      新建第一个流程图
                    </button>
                  </div>
                </>
              ) : isDrawioOnly ? (
                <>
                  <p className="text-sm text-fg-secondary">还没有 DrawIO 图表</p>
                  <div className="mt-4 flex justify-center gap-2">
                    <button
                      type="button"
                      onClick={onCreateDrawio}
                      className="rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90"
                    >
                      新建第一个图表
                    </button>
                    <button
                      type="button"
                      onClick={() => drawioImportInputRef.current?.click()}
                      className="rounded-md border border-border bg-elevated px-3.5 py-1.5 text-xs font-medium text-fg hover:bg-hover"
                    >
                      导入 .drawio
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p className="text-sm text-fg-secondary">库中还没有笔记，先创建一张卡片吧</p>
                  <div className="mt-4 flex justify-center">
                    <button
                      type="button"
                      onClick={() => onCreateNote("card")}
                      disabled={isCreating}
                      className="rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-50"
                    >
                      新建第一张卡片
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div className="-mt-24 text-center">
              <p className="text-sm text-fg-secondary">当前筛选条件下没有匹配的内容</p>
              <button
                type="button"
                onClick={resetFilters}
                className="mt-3 rounded-md border border-border bg-elevated px-3.5 py-1.5 text-xs font-medium text-fg hover:bg-hover"
              >
                重置筛选
              </button>
            </div>
          </div>
        ) : (
          <>
            <div data-note-grid className={`grid ${gridColsClass}`}>
              {visibleEntries.map((entry) =>
                entry.entryType === "canvas" ? (
                  <CanvasGridCard
                    key={`canvas:${entry.canvas.id}`}
                    canvas={entry.canvas}
                    density={gridDensity}
                    canDelete={canvases.length > 1}
                    selectedTag={selectedTag}
                    onToggleTag={(tag) =>
                      onSelectedTagChange(selectedTag === tag ? null : tag)
                    }
                    onOpenCanvas={onOpenCanvas}
                    onRenameCanvas={onRenameCanvas}
                    onUpdateMeta={(patch) => onUpdateCanvasMeta(entry.canvas.id, patch)}
                    onDeleteCanvas={onDeleteCanvas}
                  />
                ) : entry.entryType === "flowchart" ? (
                  <FlowchartGridCard
                    key={`flowchart:${entry.flowchart.fileName}`}
                    doc={entry.flowchart}
                    density={gridDensity}
                    selectedTag={selectedTag}
                    onToggleTag={(tag) =>
                      onSelectedTagChange(selectedTag === tag ? null : tag)
                    }
                    onOpenFlowchart={onOpenFlowchart}
                    onRenameFlowchart={onRenameFlowchart}
                    onUpdateMeta={(patch) =>
                      onUpdateFlowchartMeta(entry.flowchart.fileName, patch)
                    }
                    onDeleteFlowchart={onDeleteFlowchart}
                  />
                ) : entry.entryType === "sketch" ? (
                  <SketchGridCard
                    key={`sketch:${entry.sketch.fileName}`}
                    doc={entry.sketch}
                    density={gridDensity}
                    selectedTag={selectedTag}
                    onToggleTag={(tag) =>
                      onSelectedTagChange(selectedTag === tag ? null : tag)
                    }
                    onOpenSketch={onOpenSketch}
                    onRenameSketch={onRenameSketch}
                    onUpdateMeta={(patch) =>
                      onUpdateSketchMeta(entry.sketch.fileName, patch)
                    }
                    onDeleteSketch={onDeleteSketch}
                  />
                ) : entry.entryType === "drawio" ? (
                  <DrawioGridCard
                    key={`drawio:${entry.drawio.fileName}`}
                    doc={entry.drawio}
                    density={gridDensity}
                    selectedTag={selectedTag}
                    onToggleTag={(tag) =>
                      onSelectedTagChange(selectedTag === tag ? null : tag)
                    }
                    onOpen={onOpenDrawio}
                    onRename={onRenameDrawio}
                    onUpdateMeta={(patch) =>
                      onUpdateDrawioMeta(entry.drawio.fileName, patch)
                    }
                    onDelete={onDeleteDrawio}
                  />
                ) : (
                  <GridNoteCard
                    key={entry.note.id}
                    card={entry.note}
                    density={gridDensity}
                    notesById={notesById}
                    resourcesById={resourcesById}
                    selectedTag={selectedTag}
                    onToggleTag={(tag) =>
                      onSelectedTagChange(selectedTag === tag ? null : tag)
                    }
                    onSelectNote={handleSelectCard}
                    onCanvas={canvasNoteIds.has(entry.note.id)}
                    onAddToCanvas={handleAddToCanvas}
                    onToggleStatus={(target, nextStatus) =>
                      toggleStatusMutation.mutate({ id: target.id, nextStatus })
                    }
                    isTogglingStatus={
                      toggleStatusMutation.isPending &&
                      toggleStatusMutation.variables?.id === entry.note.id
                    }
                  />
                ),
              )}
            </div>
            {hasMoreCards ? (
              <div
                ref={loadMoreRef}
                className="mt-6 flex items-center justify-center"
              >
                <button
                  type="button"
                  onClick={() => setVisibleCount((prev) => prev + GRID_BATCH_SIZE)}
                  className="rounded-md border border-border bg-elevated px-4 py-1.5 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
                >
                  继续加载（剩余 {filteredEntries.length - visibleEntries.length} 条）
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
      <ConfirmDialog isOpen={deleteSnapshot !== null} title={`删除 ${deleteSnapshot?.length ?? 0} 项筛选结果？`} description={`其中 ${deleteSnapshot?.filter(entry => entry.entryType === "note").length ?? 0} 条笔记或表格将进入回收站，保留 30 天。引用将失效。其他类型会永久删除，无法从回收站恢复。至少保留一张画布。`} isLoading={bulkBusy} onClose={() => setDeleteSnapshot(null)} actions={[{ label: "取消", variant: "secondary", onClick: () => setDeleteSnapshot(null) }, { label: "确认删除", variant: "danger", onClick: () => { if (deleteSnapshot) void runBulk("delete", deleteSnapshot); } }]} />
    </div>
  );
}
