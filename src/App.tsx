import { editingDraft } from "./hooks/useAutoSave";
import { DraftRecovery } from "./components/DraftRecovery";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CaptureResultDialog } from "./components/CaptureResultDialog";
import { SlidingWorkspacePanel } from "./components/SlidingWorkspacePanel";
import { useWorkspaceModalMotion, useWorkspaceViewMotion } from "./hooks/useWorkspaceViewMotion";
import { CompactDialog } from "./components/CompactDialog";
import { useResponsiveMotion } from "./hooks/useResponsiveMotion";
import { useCompactLayout } from "./hooks/useCompactLayout";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { FilterEditorDialog } from "./components/FilterEditorDialog";
import { ImportNotesDialog } from "./components/ImportNotesDialog";
import { NavigationRail, type LibraryCounts } from "./components/NavigationRail";
import { NoteGridView, type GridScrollSnapshot } from "./components/NoteGridView";
import { PipelineRunDialog } from "./components/pipeline/PipelineRunDialog";
import { RecoveryBanner } from "./components/RecoveryBanner";
import { TagManagerSection } from "./components/TagManagerSection";
import { TemplatePickerDialog } from "./components/TemplatePickerDialog";
import { WorkspaceTabsBar } from "./components/WorkspaceTabsBar";
import {
  useAiAgent,
  useAiConfig,
  useCanvases,
  useCreateNote,
  useFlowchartsList,
  useLayoutPrefs,
  useNote,
  useNoteCards,
  useNotes,
  useResources,
  useSavedFilters,
  useSketchesList,
  useTagsWithCount,
  useTemplates,
  usePipelines,
  usePipelineRunner,
  useSchedulerListener,
  useDrawios,
  useTheme,
  useExitSave,
  useZoteroImportListener,
} from "./hooks";
import {
  buildRulesFromQuickFilters,
  type FilterableItem,
  type FilterRule,
  type SavedFilter,
} from "./lib/noteFilters";
import { api } from "./lib/api";
import { useSyncLibraryRefresh } from "./hooks/useSync";
import { KIND_LABELS } from "./lib/constants";
import type {
  EditorMode,
  KindFilter,
  SettingsSection,
  SortOrder,
  StatusFilter,
  WorkspaceSection,
} from "./lib/constants";
import type { ImportKindMode } from "./lib/importParser";
import type { PdfCaptureResult } from "./lib/pdfjs";
import { createDefaultTableDocument, serializeTableDocument } from "./lib/tableDoc";
import { drawioTitleFromFileName, isWellFormedXml } from "./lib/drawioEmbed";
import type {
  DrawioListItem,
  FlowchartListItem,
  NoteKind,
  NoteSummary,
  ResourceItem,
  SketchListItem,
} from "./lib/types";
import { closeDocumentTabs, documentTabKey, openDocumentTab, WORKSPACE_TAB, type DocumentTab } from "./lib/workspaceTabs";
import { matchesShortcut } from "./hooks/useShortcuts";

const CanvasView = lazy(() => import("./components/CanvasView").then((module) => ({ default: module.CanvasView })));
const AiPanel = lazy(() => import("./components/AiPanel").then((module) => ({ default: module.AiPanel })));
const DiaryView = lazy(() => import("./components/diary/DiaryView").then((module) => ({ default: module.DiaryView })));
const DrawIOView = lazy(() => import("./components/drawio/DrawIOView").then((module) => ({ default: module.DrawIOView })));
const FlowchartView = lazy(() => import("./components/FlowchartView").then((module) => ({ default: module.FlowchartView })));
const NoteEditorContainer = lazy(() => import("./components/NoteEditor").then((module) => ({ default: module.NoteEditorContainer })));
const PipelinesView = lazy(() => import("./components/pipeline/PipelinesView").then((module) => ({ default: module.PipelinesView })));
const ReviewView = lazy(() => import("./components/review/ReviewView").then((module) => ({ default: module.ReviewView })));
const ResourceLibraryView = lazy(() => import("./components/ResourceLibraryView").then((module) => ({ default: module.ResourceLibraryView })));
const SettingsDialog = lazy(() => import("./components/SettingsDialog").then((module) => ({ default: module.SettingsDialog })));
const SketchView = lazy(() => import("./components/SketchView").then((module) => ({ default: module.SketchView })));
const TemplatesView = lazy(() => import("./components/TemplatesView").then((module) => ({ default: module.TemplatesView })));
const TodoView = lazy(() => import("./components/todo/TodoView").then((module) => ({ default: module.TodoView })));

type PendingAction =
  | { type: "select"; id: string }
  | { type: "create"; kind: NoteKind }
  | { type: "back" }
  | { type: "openSearch" }
  | { type: "close" }
  | { type: "switchSection"; section: WorkspaceSection }
  | { type: "setKindFilter"; filter: KindFilter }
  | { type: "setStatusFilter"; filter: StatusFilter }
  | { type: "selectFilter"; id: string }
  | { type: "openCanvas"; id: string }
  | { type: "openFlowchart"; fileName: string }
  | { type: "openSketch"; fileName: string }
  | { type: "openDrawio"; fileName: string }
  | { type: "openResource"; id: string }
  | { type: "activateTab"; key: string }
  | { type: "closeTabs"; keys: string[] };

/**
 * 兼容旧版 localStorage 遗留的 "split"（三分栏）编辑模式：分栏已随三期 D7
 * 移除，读到的历史值归一化为编辑态（编辑态本身即实时预览）。
 * useLayoutPrefs 的运行时守卫仍放行旧字符串，这里在消费边界收敛。
 */
function normalizeEditorMode(value: EditorMode): EditorMode {
  return value === "edit" || value === "preview" ? value : "edit";
}

/** 知识库主壳层：左侧导航 + 主画布（笔记网格 / 文档编辑器 / 本地资料库）。 */
function App(): JSX.Element {
  const notesQuery = useNotes();
  const cardsQuery = useNoteCards();
  const resourcesQuery = useResources();
  const savedFiltersStore = useSavedFilters();
  const createMutation = useCreateNote();
  const canvasesStore = useCanvases();
  const flowchartsStore = useFlowchartsList();
  const sketchesStore = useSketchesList();
  const drawiosStore = useDrawios();
  /** 当前打开的 drawio 图表（文档标签状态；列表态 = 统一网格 DrawIO 页签，与手绘同款） */
  const [openedDrawioFile, setOpenedDrawioFile] = useState<string | null>(null);
  const templatesQuery = useTemplates();
  const tagsQuery = useTagsWithCount();
  const pipelinesQuery = usePipelines();
  const pipelineRunner = usePipelineRunner();
  const [selectedPipelineId, setSelectedPipelineId] = useState<string | null>(null);
  const { theme, toggleTheme } = useTheme();
  const {
    prefs,
    isFocusMode,
    setEditorMode,
    setGridDensity,
    setResourceViewMode,
    setInspectorOpen,
    setInspectorPlacement,
    setInspectorTab,
    setAiPanelOpen,
    setLatexHintsEnabled,
    toggleFocusMode,
  } = useLayoutPrefs();
  const compactLayout = useCompactLayout();
  const workspaceShellRef = useRef<HTMLDivElement>(null);
  useResponsiveMotion(workspaceShellRef);
  useWorkspaceModalMotion(workspaceShellRef);
  useEffect(() => {
    const shell = workspaceShellRef.current;
    const viewport = window.visualViewport;
    if (!compactLayout || !shell || !viewport) return;

    let frame = 0;
    const update = () => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const editing = document.activeElement?.matches("input, textarea, [contenteditable=true]");
        const inset = editing && viewport.scale === 1
          ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop)
          : 0;
        if (inset > 0) {
          shell.dataset.keyboardOpen = "true";
          shell.style.setProperty("--workspace-visible-height", Math.floor(viewport.height) + "px");
          shell.style.setProperty("--workspace-keyboard-inset", Math.ceil(inset) + "px");
        } else {
          delete shell.dataset.keyboardOpen;
          shell.style.removeProperty("--workspace-visible-height");
          shell.style.removeProperty("--workspace-keyboard-inset");
        }
      });
    };

    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    shell.addEventListener("focusin", update);
    shell.addEventListener("focusout", update);
    return () => {
      window.cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
      shell.removeEventListener("focusin", update);
      shell.removeEventListener("focusout", update);
      delete shell.dataset.keyboardOpen;
      shell.style.removeProperty("--workspace-visible-height");
      shell.style.removeProperty("--workspace-keyboard-inset");
    };
  }, [compactLayout]);
  const [compactNavigationOpen, setCompactNavigationOpen] = useState(false);
  const [compactNavigationClosing, setCompactNavigationClosing] = useState(false);
  const pendingNavigation = useRef<(() => void) | null>(null);
  const finishNavigation = useCallback(() => {
    setCompactNavigationOpen(false);
    setCompactNavigationClosing(false);
    const action = pendingNavigation.current;
    pendingNavigation.current = null;
    action?.();
  }, []);
  const [compactInspector, setCompactInspector] = useState(false);
  const [compactAi, setCompactAi] = useState(false);
  const aiPanelOpen = compactLayout ? compactAi : prefs.aiPanelOpen;
  const setEffectiveAiPanel = compactLayout ? setCompactAi : setAiPanelOpen;
  const toggleNavigation = useCallback(() => {
    if (!compactLayout) toggleFocusMode();
    else if (compactNavigationOpen) setCompactNavigationClosing(true);
    else setCompactNavigationOpen(true);
  }, [compactLayout, compactNavigationOpen, toggleFocusMode]);
  useEffect(() => {
    if (compactLayout) return;
    finishNavigation();
    setCompactInspector(false);
    setCompactAi(false);
  }, [compactLayout, finishNavigation]);
  const aiConfigQuery = useAiConfig();
  const aiAgent = useAiAgent();

  const [activeSection, setActiveSection] = useState<WorkspaceSection>("notes");
  const [workspaceSection, setWorkspaceSection] = useState<WorkspaceSection>("notes");
  const [documentTabs, setDocumentTabs] = useState<DocumentTab[]>([]);
  const [lockedTabs, setLockedTabs] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    const openKeys = new Set(documentTabs.map(documentTabKey));
    setLockedTabs((current) => {
      if ([...current].every((key) => openKeys.has(key))) return current;
      return new Set([...current].filter((key) => openKeys.has(key)));
    });
  }, [documentTabs]);
  const [activeTabKey, setActiveTabKey] = useState(WORKSPACE_TAB);
  const workspaceViewRef = useRef<HTMLDivElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** 恢复本地草稿时递增，强制重挂载编辑器以读取草稿初始内容 */
  const [editorRestoreNonce, setEditorRestoreNonce] = useState(0);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [activeFilterId, setActiveFilterId] = useState<string | null>(null);
  const workspaceViewKey = activeSection === "notes" && activeTabKey === WORKSPACE_TAB
    ? ["notes", kindFilter, activeFilterId ?? ""].join(":")
    : activeSection + ":" + activeTabKey;
  useWorkspaceViewMotion(workspaceViewRef, workspaceViewKey, true);
  const [openedCanvasId, setOpenedCanvasId] = useState<string | null>(null);
  const [openedFlowchartFile, setOpenedFlowchartFile] = useState<string | null>(null);
  const [openedSketchFile, setOpenedSketchFile] = useState<string | null>(null);
  const [selectedResourceId, setSelectedResourceId] = useState<string | null>(null);
  /** 日记外部定位日期（导航栏日历点击）：DiaryView 内部游标让位于该值变化 */
  const [diaryFocusDate, setDiaryFocusDate] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<SortOrder>("updatedDesc");
  const [gridSnapshot, setGridSnapshot] = useState<GridScrollSnapshot | null>(null);

  const [editorDirty, setEditorDirty] = useState(false);
  const [syncChange, setSyncChange] = useState<string | null>(null);

  /** 截图「插入到当前笔记」信号（design.md §3.3）：nonce 保证重复插入可再次触发 */
  const [editorInsert, setEditorInsert] = useState<{ text: string; nonce: number } | null>(
    null,
  );
  const editorInsertNonceRef = useRef(0);
  const insertIntoNoteEditor = useCallback((text: string) => {
    editorInsertNonceRef.current += 1;
    setEditorInsert({ text, nonce: editorInsertNonceRef.current });
  }, []);
  /** 截图入库完成弹层状态（App 层接线展示，z 高于 PDF 阅读弹窗） */
  const [captureResult, setCaptureResult] = useState<PdfCaptureResult | null>(null);
  // 通用瞬态提示（固定右下角，6 秒自动消失）：Zotero 导入、图床上传回退/汇总等共用
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | null>(null);
  const showNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimer.current !== null) {
      window.clearTimeout(noticeTimer.current);
    }
    noticeTimer.current = window.setTimeout(() => {
      setNotice(null);
      noticeTimer.current = null;
    }, 6000);
  }, []);
  useSyncLibraryRefresh((status) => {
    const currentPath = activeSection === "notes" && selectedId ? `notes/${selectedId}.md`
      : activeSection === "flowcharts" && openedFlowchartFile ? `flowcharts/${openedFlowchartFile}.md`
      : activeSection === "sketches" && openedSketchFile ? `sketches/${openedSketchFile}.excalidraw`
      : activeSection === "drawio" && openedDrawioFile ? `drawio/${openedDrawioFile}.drawio`
      : activeSection === "todos" ? "todos/todos.json"
      : activeSection === "diary" ? "diary/"
      : null;
    if (currentPath && status.lastRun?.report.details.some((item) =>
      (item.path === currentPath || (currentPath === "diary/" && item.path.startsWith(currentPath))) && (item.action === "download" || item.action === "conflict" || item.action === "delete"))) {
      setSyncChange(currentPath);
    }
  }, (message) => showNotice("同步失败：" + message));
  useEffect(
    () => () => {
      if (noticeTimer.current !== null) {
        window.clearTimeout(noticeTimer.current);
      }
    },
    [],
  );
  useZoteroImportListener(editorDirty ? selectedId : null, showNotice);
  // 定时调度处置结果（scheduler://event）→ 右下角提示 + 失效触发记录/产出缓存
  useSchedulerListener(showNotice);
  // 应用级退出保存：窗口关闭请求先执行全部编辑域 flush，再放行关闭
  const exit = useExitSave();
  const guard = exit.guard;
  const [showSettings, setShowSettings] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("appearance");
  const [importDialog, setImportDialog] = useState<{
    open: boolean;
    initialMode: ImportKindMode;
  }>({ open: false, initialMode: "auto" });
  const [templatePicker, setTemplatePicker] = useState<{
    open: boolean;
    initialKind: "all" | NoteKind;
  }>({ open: false, initialKind: "all" });
  /** 流程管道执行对话框（RailMenu「↑导入 → 流程管道…」入口） */
  const [pipelineDialogOpen, setPipelineDialogOpen] = useState(false);
  const [filterEditor, setFilterEditor] = useState<{
    open: boolean;
    editing: SavedFilter | null;
    seedRules?: FilterRule[];
  }>({ open: false, editing: null });

  const searchInputRef = useRef<HTMLInputElement>(null);
  const saveHandleRef = useRef<(() => Promise<boolean>) | null>(null);

  /** 待删除画布（ConfirmDialog 文案含项目数，D4） */
  const [pendingCanvasDelete, setPendingCanvasDelete] = useState<{
    id: string;
    name: string;
    itemCount: number;
  } | null>(null);
  const [isDeletingCanvas, setIsDeletingCanvas] = useState(false);
  const [pendingFlowchartDelete, setPendingFlowchartDelete] =
    useState<FlowchartListItem | null>(null);
  const [isDeletingFlowchart, setIsDeletingFlowchart] = useState(false);
  const [pendingSketchDelete, setPendingSketchDelete] =
    useState<SketchListItem | null>(null);
  const [isDeletingSketch, setIsDeletingSketch] = useState(false);
  /**
   * 当前打开手绘的实例级删除通道（由 SketchView 注册，镜像 NoteEditor saveHandleRef 模式）：
   * 删除目标是当前打开文档时走它——先丢弃 useSketches 的 pending 防抖与 doc 缓存再删文件，
   * 防止随后卸载 flush 把已删 fileName 重新落盘（复活竞态）。
   */
  const sketchDeleteHandleRef = useRef<((file: string) => Promise<boolean>) | null>(null);
  const flowchartDeleteHandleRef = useRef<((file: string) => Promise<boolean>) | null>(null);
  const flowchartFlushHandleRef = useRef<(() => Promise<void>) | null>(null);
  const sketchFlushHandleRef = useRef<(() => Promise<void>) | null>(null);

  const allNotes: NoteSummary[] = useMemo(
    () => notesQuery.data ?? [],
    [notesQuery.data],
  );

  const allCards = useMemo(() => cardsQuery.data ?? [], [cardsQuery.data]);

  const allFilterableItems = useMemo<FilterableItem[]>(
    () => [
      ...allCards.map((card) => ({
        kind: card.kind,
        status: card.status,
        tags: card.tags,
        title: card.title,
        excerpt: card.excerpt,
        createdAt: card.createdAt,
        updatedAt: card.updatedAt,
      })),
      ...canvasesStore.canvases.map((canvas) => ({
        kind: "canvas" as const,
        status: canvas.status,
        tags: canvas.tags,
        title: canvas.name,
        excerpt: "",
        createdAt: canvas.createdAt,
        updatedAt: canvas.updatedAt,
      })),
      ...flowchartsStore.docs.map((doc) => ({
        kind: "flowchart" as const,
        status: doc.status,
        tags: doc.tags,
        title: doc.title.trim() || doc.fileName,
        excerpt: doc.fileName,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      })),
      ...sketchesStore.docs.map((doc) => ({
        kind: "sketch" as const,
        status: doc.status,
        tags: doc.tags,
        title: doc.title.trim() || doc.fileName,
        excerpt: doc.fileName,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      })),
    ],
    [allCards, canvasesStore.canvases, flowchartsStore.docs, sketchesStore.docs],
  );

  const availableTags = useMemo(() => {
    const tagCounts = new Map<string, number>();
    for (const item of allFilterableItems) {
      for (const tag of item.tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    }
    return Array.from(tagCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans-CN"))
      .map(([tag]) => tag);
  }, [allFilterableItems]);

  const activeFilter = useMemo(
    () =>
      activeFilterId !== null
        ? savedFiltersStore.filters.find((item) => item.id === activeFilterId) ?? null
        : null,
    [activeFilterId, savedFiltersStore.filters],
  );

  const allResources = useMemo<ResourceItem[]>(
    () => resourcesQuery.data ?? [],
    [resourcesQuery.data],
  );
  const resourceCount = allResources.length;

  const resourcesById = useMemo(() => {
    const map = new Map<string, ResourceItem>();
    for (const item of allResources) {
      map.set(item.id, item);
    }
    return map;
  }, [allResources]);

  // AI 上下文：面板打开且正在查看笔记时，懒加载该笔记详情并组装参考上下文
  const aiNoteQuery = useNote(selectedId ?? "", aiPanelOpen && selectedId !== null);
  const aiNoteContext = useMemo(() => {
    const detail = aiNoteQuery.data;
    if (!detail) {
      return null;
    }
    const tags =
      detail.tags.length > 0 ? `\n标签：${detail.tags.join("、")}` : "";
    const content =
      detail.content.length > 12_000
        ? `${detail.content.slice(0, 12_000)}\n…（内容过长已截断）`
        : detail.content;
    return `当前打开的笔记《${detail.title}》（类型：${KIND_LABELS[detail.kind]}）${tags}\n\n正文：\n${content}`;
  }, [aiNoteQuery.data]);

  const notesById = useMemo(() => {
    const map = new Map<string, NoteSummary>();
    for (const note of allNotes) {
      map.set(note.id, note);
    }
    return map;
  }, [allNotes]);

  /** 是否有可插入截图的打开笔记：笔记区已选中且非表格类型（表格编辑器不支持 Markdown 图片插入） */
  const hasInsertableNote = useMemo(() => {
    if (activeSection !== "notes" || selectedId === null) {
      return false;
    }
    return notesById.get(selectedId)?.kind !== "table";
  }, [activeSection, selectedId, notesById]);

  const insertDisabledReason = hasInsertableNote
    ? null
    : activeSection !== "notes" || selectedId === null
      ? "请先打开一篇笔记"
      : "表格笔记不支持插入 Markdown 图片";

  const counts = useMemo<LibraryCounts>(() => {
    let card = 0;
    let long = 0;
    let table = 0;
    let draft = 0;
    let archived = 0;
    for (const note of allNotes) {
      if (note.kind === "card") {
        card += 1;
      } else if (note.kind === "long") {
        long += 1;
      } else {
        table += 1;
      }
      if (note.status === "draft") {
        draft += 1;
      } else {
        archived += 1;
      }
    }
    return { total: allNotes.length, card, long, table, draft, archived };
  }, [allNotes]);

  const showWorkspace = useCallback((section: WorkspaceSection = workspaceSection) => {
    setActiveTabKey(WORKSPACE_TAB);
    setActiveSection(section);
    setWorkspaceSection(section);
    setSelectedId(null);
    setOpenedCanvasId(null);
    setOpenedFlowchartFile(null);
    setOpenedSketchFile(null);
    setOpenedDrawioFile(null);
  }, [workspaceSection]);

  const showDocument = useCallback((tab: DocumentTab) => {
    setActiveTabKey(documentTabKey(tab));
    setSelectedId(tab.kind === "note" ? tab.id : null);
    setOpenedCanvasId(tab.kind === "canvas" ? tab.id : null);
    setOpenedFlowchartFile(tab.kind === "flowchart" ? tab.id : null);
    setOpenedSketchFile(tab.kind === "sketch" ? tab.id : null);
    setOpenedDrawioFile(tab.kind === "drawio" ? tab.id : null);
    setActiveSection(
      tab.kind === "note"
        ? "notes"
        : tab.kind === "canvas"
          ? "canvas"
          : tab.kind === "sketch"
            ? "sketches"
            : tab.kind === "drawio"
              ? "drawio"
              : "flowcharts",
    );
    if (tab.kind === "canvas") canvasesStore.selectCanvas(tab.id);
  }, [canvasesStore.selectCanvas]);

  const openDocument = useCallback((tab: DocumentTab) => {
    setDocumentTabs((current) => openDocumentTab(current, tab));
    showDocument(tab);
  }, [showDocument]);

  // 网格中删除的笔记也可能仍在后台标签中；只清理曾经存在且已消失的条目，
  // 避免新建笔记尚未出现在列表缓存时被误关闭。
  const previousNoteIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!notesQuery.data) return;
    const currentIds = new Set(notesQuery.data.map((note) => note.id));
    const removed = previousNoteIds.current
      ? new Set([...previousNoteIds.current].filter((id) => !currentIds.has(id)))
      : new Set<string>();
    previousNoteIds.current = currentIds;
    if (removed.size) setDocumentTabs((current) => current.filter((tab) => tab.kind !== "note" || !removed.has(tab.id) || documentTabKey(tab) === activeTabKey));
  }, [notesQuery.data, activeTabKey]);

  const executeAction = useCallback(
    (action: PendingAction) => {
      switch (action.type) {
        case "select": {
          openDocument({ kind: "note", id: action.id });
          break;
        }
        case "activateTab": {
          if (action.key === WORKSPACE_TAB) showWorkspace();
          else {
            const tab = documentTabs.find((item) => documentTabKey(item) === action.key);
            if (tab) showDocument(tab);
          }
          break;
        }
        case "closeTabs": {
          const keys = action.keys.filter((key) => !lockedTabs.has(key));
          const result = closeDocumentTabs(documentTabs, activeTabKey, keys);
          setDocumentTabs(result.tabs);
          setLockedTabs((current) => new Set([...current].filter((key) => !keys.includes(key))));
          if (result.active !== activeTabKey) {
            const tab = result.tabs.find((item) => documentTabKey(item) === result.active);
            if (tab) showDocument(tab); else showWorkspace();
          }
          break;
        }
        case "back": {
          showWorkspace();
          break;
        }
        case "openSearch": {
          showWorkspace("notes");
          window.requestAnimationFrame(() => {
            searchInputRef.current?.focus();
            searchInputRef.current?.select();
          });
          break;
        }
        case "close": {
          setActiveFilterId(null);
          setOpenedCanvasId(null);
          setOpenedFlowchartFile(null);
          setOpenedSketchFile(null);
          setOpenedDrawioFile(null);
          setActiveSection("notes");
          setWorkspaceSection("notes");
          setActiveTabKey(WORKSPACE_TAB);
          setSelectedId(null);
          break;
        }
        case "switchSection": {
          if (action.section !== "notes") {
            setGridSnapshot(null);
            setActiveFilterId(null);
          }
          setOpenedCanvasId(null);
          setOpenedFlowchartFile(null);
          setOpenedSketchFile(null);
          setOpenedDrawioFile(null);
          setActiveSection(action.section);
          setWorkspaceSection(action.section);
          setActiveTabKey(WORKSPACE_TAB);
          setSelectedId(null);
          break;
        }
        case "openCanvas": {
          openDocument({ kind: "canvas", id: action.id });
          break;
        }
        case "openFlowchart": {
          openDocument({ kind: "flowchart", id: action.fileName });
          break;
        }
        case "openSketch": {
          openDocument({ kind: "sketch", id: action.fileName });
          break;
        }
        case "openDrawio": {
          openDocument({ kind: "drawio", id: action.fileName });
          break;
        }
        case "openResource": {
          // 网页资源：经系统浏览器打开网址，不切换到资料库
          // （笔记引用面板 / NoteProperties / AiAttachments 的跳转统一走此分支）
          const webTarget = resourcesById.get(action.id);
          if (webTarget?.category === "web" && webTarget.url !== "") {
            void api.openExternalLink(webTarget.url).catch(() => {
              showNotice("打开网页失败");
            });
            break;
          }
          setOpenedCanvasId(null);
          setOpenedFlowchartFile(null);
          setOpenedSketchFile(null);
          setOpenedDrawioFile(null);
          setActiveSection("resources");
          setWorkspaceSection("resources");
          setActiveTabKey(WORKSPACE_TAB);
          setSelectedId(null);
          setGridSnapshot(null);
          setActiveFilterId(null);
          setSelectedResourceId(action.id);
          break;
        }
        case "setKindFilter": {
          setGridSnapshot(null);
          setActiveFilterId(null);
          setOpenedCanvasId(null);
          setOpenedFlowchartFile(null);
          setOpenedSketchFile(null);
          setOpenedDrawioFile(null);
          setKindFilter(action.filter);
          if (action.filter === "all") {
            setStatusFilter("all");
          }
          setActiveSection("notes");
          setWorkspaceSection("notes");
          setActiveTabKey(WORKSPACE_TAB);
          setSelectedId(null);
          break;
        }
        case "setStatusFilter": {
          setGridSnapshot(null);
          setStatusFilter(action.filter);
          setActiveSection("notes");
          setWorkspaceSection("notes");
          setActiveTabKey(WORKSPACE_TAB);
          setSelectedId(null);
          break;
        }
        case "selectFilter": {
          setGridSnapshot(null);
          setOpenedCanvasId(null);
          setOpenedFlowchartFile(null);
          setOpenedSketchFile(null);
          setOpenedDrawioFile(null);
          setActiveFilterId(action.id);
          setKindFilter("all");
          setStatusFilter("all");
          setSelectedTag(null);
          setActiveSection("notes");
          setWorkspaceSection("notes");
          setActiveTabKey(WORKSPACE_TAB);
          setSelectedId(null);
          break;
        }
        case "create": {
          const defaultTitle =
            action.kind === "card"
              ? "新建卡片"
              : action.kind === "table"
                ? "新建表格"
                : "新建长笔记";
          const initialContent =
            action.kind === "table"
              ? serializeTableDocument(createDefaultTableDocument())
              : undefined;
          createMutation.mutate(
            { kind: action.kind, title: defaultTitle, content: initialContent },
            {
              onSuccess: (created) => {
                setGridSnapshot(null);
                openDocument({ kind: "note", id: created.id });
              },
            },
          );
          break;
        }
      }
    },
    [createMutation, openDocument, showDocument, showWorkspace, documentTabs, activeTabKey, lockedTabs, resourcesById, showNotice],
  );

  const requestAction = useCallback(
    (action: PendingAction) => {
      if (action.type === "activateTab" && action.key === activeTabKey) return;
      if (action.type === "closeTabs" && !action.keys.some((key) => key === activeTabKey && !lockedTabs.has(key))) {
        executeAction(action);
        return;
      }
      if (
        action.type === "select" &&
        activeSection === "notes" &&
        action.id === selectedId
      ) {
        return;
      }
      if (
        action.type === "close" &&
        activeSection === "notes" &&
        selectedId === null &&
        activeFilterId === null
      ) {
        return;
      }
      if (
        action.type === "back" &&
        activeSection === "notes" &&
        selectedId === null
      ) {
        return;
      }
      if (
        action.type === "selectFilter" &&
        activeSection === "notes" &&
        selectedId === null &&
        activeFilterId === action.id
      ) {
        return;
      }
      if (
        action.type === "switchSection" &&
        activeTabKey === WORKSPACE_TAB &&
        action.section === activeSection &&
        selectedId === null &&
        !(action.section === "canvas" && openedCanvasId !== null)
      ) {
        return;
      }
      if (
        action.type === "openCanvas" &&
        activeSection === "canvas" &&
        openedCanvasId === action.id
      ) {
        return;
      }
      if (
        action.type === "openFlowchart" &&
        activeSection === "flowcharts" &&
        openedFlowchartFile === action.fileName
      ) {
        return;
      }
      if (
        action.type === "openSketch" &&
        activeSection === "sketches" &&
        openedSketchFile === action.fileName
      ) {
        return;
      }
      if (
        action.type === "openDrawio" &&
        activeSection === "drawio" &&
        openedDrawioFile === action.fileName
      ) {
        return;
      }
      if (
        action.type === "openResource" &&
        activeSection === "resources" &&
        selectedResourceId === action.id
      ) {
        return;
      }
      void guard(() => executeAction(action));
    },
    [
      activeSection,
      lockedTabs,
      selectedId,
      activeFilterId,
      openedCanvasId,
      openedFlowchartFile,
      openedSketchFile,
      openedDrawioFile,
      selectedResourceId,
      activeTabKey,
      executeAction,
      guard,
    ],
  );

  const clearGridSnapshot = useCallback(() => {
    setGridSnapshot(null);
  }, []);

  /** 截图弹层「插入到当前笔记」：光标处插入 Markdown 图片语法并关闭弹层 */
  const handleInsertCaptureIntoNote = useCallback(() => {
    if (captureResult === null) {
      return;
    }
    const { resource } = captureResult;
    insertIntoNoteEditor(`![${resource.name}](resource://${resource.id})`);
    setCaptureResult(null);
  }, [captureResult, insertIntoNoteEditor]);

  // ---------------------------------------------------------------------------
  // 多画布：选中 / 新建 / 改名 / 删除（删除确认弹窗在此组合，文案含项目数）
  // ---------------------------------------------------------------------------
  const openedCanvas = useMemo(
    () =>
      openedCanvasId !== null
        ? canvasesStore.canvases.find((canvas) => canvas.id === openedCanvasId) ?? null
        : null,
    [openedCanvasId, canvasesStore.canvases],
  );

  /** 点画布项：切到画布区并打开指定画布（挂起改动由卸载 flush 静默保存） */
  const handleSelectCanvas = useCallback(
    (id: string) => {
      requestAction({ type: "openCanvas", id });
    },
    [requestAction],
  );

  /** 新建画布：直接以「画布 N」创建（重名由后端 -2），成功后打开新画布 */
  const handleCreateCanvas = useCallback(() => {
    const name = `画布 ${canvasesStore.canvases.length + 1}`;
    void canvasesStore
      .createCanvas(name)
      .then((created) => {
        requestAction({ type: "openCanvas", id: created.id });
      })
      .catch(() => {
        // 新建失败静默：导航列表不变，用户可重试
      });
  }, [canvasesStore, requestAction]);

  const handleRenameCanvas = useCallback(
    (id: string, name: string) => {
      void canvasesStore.renameCanvas(id, name).catch(() => {
        // 改名失败静默：列表保持原名
      });
    },
    [canvasesStore],
  );

  /** 删除入口：先取画布项目数供确认文案，再弹确认框 */
  const handleRequestCanvasDelete = useCallback(
    (id: string) => {
      const target = canvasesStore.canvases.find((canvas) => canvas.id === id);
      if (!target) {
        return;
      }
      void api
        .canvasGet(id)
        .then((items) => {
          setPendingCanvasDelete({ id, name: target.name, itemCount: items.length });
        })
        .catch(() => {
          // 取项目数失败仍允许发起删除，计数按 0 提示
          setPendingCanvasDelete({ id, name: target.name, itemCount: 0 });
        });
    },
    [canvasesStore.canvases],
  );

  const handleConfirmCanvasDelete = useCallback(async () => {
    const target = pendingCanvasDelete;
    if (!target) {
      return;
    }
    setIsDeletingCanvas(true);
    try {
      await canvasesStore.deleteCanvas(target.id);
      setDocumentTabs((current) => current.filter((tab) => !(tab.kind === "canvas" && tab.id === target.id)));
      if (openedCanvasId === target.id) {
        showWorkspace();
      }
      setPendingCanvasDelete(null);
    } catch {
      // 删除被拒（如末张画布）或失败：保留弹窗，用户可取消
    } finally {
      setIsDeletingCanvas(false);
    }
  }, [pendingCanvasDelete, canvasesStore, openedCanvasId, showWorkspace]);

  const handleSelectFlowchart = useCallback(
    (fileName: string) => {
      requestAction({ type: "openFlowchart", fileName });
    },
    [requestAction],
  );

  const handleCreateFlowchart = useCallback(() => {
    const title = `流程图 ${flowchartsStore.docs.length + 1}`;
    void flowchartsStore
      .createDoc(title)
      .then((fileName) => {
        requestAction({ type: "openFlowchart", fileName });
      })
      .catch(() => {
        // 新建失败静默：列表不变，用户可重试
      });
  }, [flowchartsStore, requestAction]);

  const renameFlowchartTab = useCallback((oldFile: string, nextFile: string) => {
    if (oldFile === nextFile) return;
    setDocumentTabs((current) => {
      const updated = current.map((tab) => tab.kind === "flowchart" && tab.id === oldFile ? { ...tab, id: nextFile } : tab);
      return updated.filter((tab, index) => updated.findIndex((other) => documentTabKey(other) === documentTabKey(tab)) === index);
    });
    setActiveTabKey((current) => current === documentTabKey({ kind: "flowchart", id: oldFile }) ? documentTabKey({ kind: "flowchart", id: nextFile }) : current);
    setOpenedFlowchartFile((current) => current === oldFile ? nextFile : current);
  }, []);

  const handleRenameFlowchart = useCallback(
    (fileName: string, newTitle: string) => {
      void flowchartsStore
        .renameDoc(fileName, newTitle)
        .then((nextFile) => {
          renameFlowchartTab(fileName, nextFile);
        })
        .catch(() => {
          // 改名失败静默：列表保持原名
        });
    },
    [flowchartsStore, renameFlowchartTab],
  );

  const handleRequestFlowchartDelete = useCallback((doc: FlowchartListItem) => {
    setPendingFlowchartDelete(doc);
  }, []);

  const handleConfirmFlowchartDelete = useCallback(async () => {
    const target = pendingFlowchartDelete;
    if (!target) {
      return;
    }
    setIsDeletingFlowchart(true);
    try {
      if (openedFlowchartFile === target.fileName && flowchartDeleteHandleRef.current) {
        await flowchartDeleteHandleRef.current(target.fileName);
      } else {
        await flowchartsStore.deleteDoc(target.fileName);
      }
      setDocumentTabs((current) => current.filter((tab) => !(tab.kind === "flowchart" && tab.id === target.fileName)));
      if (openedFlowchartFile === target.fileName) {
        showWorkspace("notes");
        if (activeFilterId === null && kindFilter !== "all") {
          setKindFilter("flowchart");
          setStatusFilter("all");
          setSelectedTag(null);
        }
      }
      setPendingFlowchartDelete(null);
    } catch {
      // 删除失败：保留弹窗，用户可取消
    } finally {
      setIsDeletingFlowchart(false);
    }
  }, [pendingFlowchartDelete, flowchartsStore, openedFlowchartFile, activeFilterId, kindFilter, showWorkspace]);

  const handleSelectSketch = useCallback(
    (fileName: string) => {
      requestAction({ type: "openSketch", fileName });
    },
    [requestAction],
  );

  const handleCreateSketch = useCallback(() => {
    const title = `手绘 ${sketchesStore.docs.length + 1}`;
    void sketchesStore
      .createDoc(title)
      .then((fileName) => {
        requestAction({ type: "openSketch", fileName });
      })
      .catch(() => {
        // 新建失败静默：列表不变，用户可重试
      });
  }, [sketchesStore, requestAction]);

  const renameSketchTab = useCallback((oldFile: string, nextFile: string) => {
    if (oldFile === nextFile) return;
    setDocumentTabs((current) => {
      const updated = current.map((tab) => tab.kind === "sketch" && tab.id === oldFile ? { ...tab, id: nextFile } : tab);
      return updated.filter((tab, index) => updated.findIndex((other) => documentTabKey(other) === documentTabKey(tab)) === index);
    });
    setActiveTabKey((current) => current === documentTabKey({ kind: "sketch", id: oldFile }) ? documentTabKey({ kind: "sketch", id: nextFile }) : current);
    setOpenedSketchFile((current) => current === oldFile ? nextFile : current);
  }, []);

  const handleSelectDrawio = useCallback(
    (fileName: string) => {
      requestAction({ type: "openDrawio", fileName });
    },
    [requestAction],
  );

  const handleCreateDrawio = useCallback(() => {
    const title = `图表 ${drawiosStore.docs.length + 1}`;
    void drawiosStore
      .createDoc(title, "")
      .then((fileName) => {
        requestAction({ type: "openDrawio", fileName });
      })
      .catch(() => {
        // 新建失败静默：列表不变，用户可重试
      });
  }, [drawiosStore, requestAction]);

  /** 导入 .drawio：前端 XML 良构预校验 → 新建 → 打开编辑器（原 DrawIOView 列表态入口上移） */
  const handleImportDrawio = useCallback(
    (file: File) => {
      void (async () => {
        const text = await file.text();
        // 良构预校验（与后端保存侧同语义）：失败明确报错，不落盘
        if (!isWellFormedXml(text)) {
          showNotice(`导入失败：「${file.name}」不是有效的 drawio XML 文件`);
          return;
        }
        const title = drawioTitleFromFileName(file.name);
        const fileName = await drawiosStore.createDoc(title !== "" ? title : "导入图表", text);
        requestAction({ type: "openDrawio", fileName });
      })().catch(() => {
        showNotice(`导入失败：「${file.name}」读取或保存出错`);
      });
    },
    [drawiosStore, requestAction, showNotice],
  );

  /** drawio 改名后同步文档标签与焦点（fileName 即标签 id，镜像 renameSketchTab） */
  const renameDrawioTab = useCallback((oldFile: string, nextFile: string) => {
    if (oldFile === nextFile) return;
    setDocumentTabs((current) => {
      const updated = current.map((tab) => tab.kind === "drawio" && tab.id === oldFile ? { ...tab, id: nextFile } : tab);
      return updated.filter((tab, index) => updated.findIndex((other) => documentTabKey(other) === documentTabKey(tab)) === index);
    });
    setActiveTabKey((current) => current === documentTabKey({ kind: "drawio", id: oldFile }) ? documentTabKey({ kind: "drawio", id: nextFile }) : current);
    setOpenedDrawioFile((current) => current === oldFile ? nextFile : current);
  }, []);

  const handleRenameDrawio = useCallback(
    (fileName: string, newTitle: string) => {
      void drawiosStore
        .renameDoc(fileName, newTitle)
        .then((nextFile) => {
          renameDrawioTab(fileName, nextFile);
        })
        .catch(() => {
          // 改名失败静默：列表保持原名
        });
    },
    [drawiosStore, renameDrawioTab],
  );

  const handleUpdateDrawioMeta = useCallback(
    (fileName: string, patch: { tags?: string[]; status?: "draft" | "archived" }) => {
      void drawiosStore.saveDocMeta(fileName, patch).catch(() => {});
    },
    [drawiosStore],
  );

  const handleDeleteDrawio = useCallback(
    (doc: DrawioListItem) => {
      void drawiosStore
        .deleteDoc(doc.fileName)
        .then((deleted) => {
          if (!deleted) return;
          // 清理已开的 drawio 标签与焦点（网格卡片删除；编辑器打开中不会走到这里）
          setDocumentTabs((current) =>
            current.filter((tab) => !(tab.kind === "drawio" && tab.id === doc.fileName)),
          );
          const key = documentTabKey({ kind: "drawio", id: doc.fileName });
          setActiveTabKey((current) => (current === key ? WORKSPACE_TAB : current));
          setOpenedDrawioFile((current) => (current === doc.fileName ? null : current));
        })
        .catch(() => {});
    },
    [drawiosStore],
  );

  const handleRenameSketch = useCallback(
    (fileName: string, newTitle: string) => {
      void sketchesStore
        .renameDoc(fileName, newTitle)
        .then((nextFile) => {
          renameSketchTab(fileName, nextFile);
        })
        .catch(() => {
          // 改名失败静默：列表保持原名
        });
    },
    [sketchesStore, renameSketchTab],
  );

  const handleRequestSketchDelete = useCallback((doc: SketchListItem) => {
    setPendingSketchDelete(doc);
  }, []);

  const handleConfirmSketchDelete = useCallback(async () => {
    const target = pendingSketchDelete;
    if (!target) {
      return;
    }
    setIsDeletingSketch(true);
    try {
      // 删除当前打开文档：走 SketchView 上提的实例级删除通道（先丢弃 pending
      // 防抖与 doc 缓存再删文件，防止卸载 flush 复活已删文件）；其余走列表级通道
      if (
        openedSketchFile === target.fileName &&
        sketchDeleteHandleRef.current !== null
      ) {
        await sketchDeleteHandleRef.current(target.fileName);
      } else {
        await sketchesStore.deleteDoc(target.fileName);
      }
      setDocumentTabs((current) => current.filter((tab) => !(tab.kind === "sketch" && tab.id === target.fileName)));
      if (openedSketchFile === target.fileName) {
        showWorkspace("notes");
        if (activeFilterId === null && kindFilter !== "all") {
          setKindFilter("sketch");
          setStatusFilter("all");
          setSelectedTag(null);
        }
      }
      setPendingSketchDelete(null);
    } catch {
      // 删除失败：保留弹窗，用户可取消
    } finally {
      setIsDeletingSketch(false);
    }
  }, [pendingSketchDelete, sketchesStore, openedSketchFile, activeFilterId, kindFilter, showWorkspace]);

  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || (event.target instanceof Element && event.target.closest('[role="dialog"], dialog[open]'))) return;
      if (matchesShortcut(event, "search")) {
        event.preventDefault();
        requestAction({ type: "openSearch" });
        return;
      }

      if (matchesShortcut(event, "navigation")) {
        event.preventDefault();
        toggleNavigation();
        return;
      }

      if (matchesShortcut(event, "ai")) {
        event.preventDefault();
        setEffectiveAiPanel(!aiPanelOpen);
        return;
      }

      if (matchesShortcut(event, "create-note")) {
        event.preventDefault();
        requestAction({ type: "create", kind: "long" });
        return;
      }

      if (matchesShortcut(event, "create-card")) {
        event.preventDefault();
        requestAction({ type: "create", kind: "card" });
      } else if (matchesShortcut(event, "create-table")) {
        event.preventDefault();
        requestAction({ type: "create", kind: "table" });
      } else if (matchesShortcut(event, "create-canvas")) {
        event.preventDefault();
        handleCreateCanvas();
      } else if (matchesShortcut(event, "create-flowchart")) {
        event.preventDefault();
        handleCreateFlowchart();
      } else if (matchesShortcut(event, "create-sketch")) {
        event.preventDefault();
        handleCreateSketch();
      }
    };

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [requestAction, toggleNavigation, aiPanelOpen, setEffectiveAiPanel, handleCreateCanvas, handleCreateFlowchart, handleCreateSketch]);

  const fromNavigation = (action: () => void) => {
    if (!compactLayout || !compactNavigationOpen) {
      action();
      return;
    }
    if (compactNavigationClosing) return;
    pendingNavigation.current = action;
    setCompactNavigationClosing(true);
  };
  const requestFromNavigation = (action: PendingAction) => fromNavigation(() => requestAction(action));
  const navigationRail = (
    <NavigationRail
      activeSection={activeSection}
      onSelectSection={(section) =>
        requestFromNavigation({ type: "switchSection", section })
      }
      kindFilter={kindFilter}
      onKindFilter={(filter) =>
        requestFromNavigation({ type: "setKindFilter", filter })
      }
      counts={counts}
      resourceCount={resourceCount}
      pipelinesCount={pipelinesQuery.data?.length ?? 0}
      templatesCount={templatesQuery.data?.length ?? 0}
      tagsCount={tagsQuery.data?.length ?? 0}
      canvasesCount={canvasesStore.canvases.length}
      flowchartsCount={flowchartsStore.docs.length}
      sketchesCount={sketchesStore.docs.length}
      drawiosCount={drawiosStore.docs.length}
      showCalendar={!compactLayout}
      onDiaryDateSelect={(date) => fromNavigation(() => {
        setDiaryFocusDate(date);
        if (activeSection !== "diary") {
          requestAction({ type: "switchSection", section: "diary" });
        }
      })}
      onCreateCanvas={() => fromNavigation(handleCreateCanvas)}
      savedFilters={savedFiltersStore.filters}
      activeFilterId={activeFilterId}
      onSelectFilter={(id) => requestFromNavigation({ type: "selectFilter", id })}
      onCreateFilter={() => fromNavigation(() => setFilterEditor({ open: true, editing: null }))}
      onEditFilter={(filter) => fromNavigation(() => setFilterEditor({ open: true, editing: filter }))}
      onDeleteFilter={(filter) => {
        void savedFiltersStore.deleteFilter(filter.id).then(() => {
          if (activeFilterId === filter.id) {
            setActiveFilterId(null);
          }
        });
      }}
      onCreateNote={(kind) => requestFromNavigation({ type: "create", kind })}
      onCreateFlowchart={() => fromNavigation(handleCreateFlowchart)}
      onCreateSketch={() => fromNavigation(handleCreateSketch)}
      onCreateDrawio={() => fromNavigation(handleCreateDrawio)}
      onOpenTemplates={() => fromNavigation(() => setTemplatePicker({ open: true, initialKind: "all" }))}
      onOpenImport={(mode) =>
        fromNavigation(() => setImportDialog({ open: true, initialMode: mode }))
      }
      onOpenPipeline={() => fromNavigation(() => setPipelineDialogOpen(true))}
      isCreating={createMutation.isPending}
      theme={theme}
      aiPanelOpen={aiPanelOpen}
      onToggleAiPanel={() => fromNavigation(() => setEffectiveAiPanel(!aiPanelOpen))}
      onToggleTheme={toggleTheme}
      onConfigureSync={() => fromNavigation(() => {
        setSettingsSection("sync");
        setShowSettings(true);
      })}
      onSyncError={showNotice}
      onShowSettings={() => fromNavigation(() => setShowSettings(true))}
      onGoHome={() => requestFromNavigation({ type: "close" })}
    />
  );
  const aiPanel = (
    <Suspense fallback={<div role="status" className="p-4 text-sm text-fg-muted">正在加载…</div>}><AiPanel
      config={aiConfigQuery.data}
      messages={aiAgent.messages}
      isStreaming={aiAgent.isStreaming}
      notes={allNotes}
      resources={allResources}
      chats={aiAgent.chats}
      chatId={aiAgent.chatId}
      historyQuery={aiAgent.historyQuery}
      onHistoryQueryChange={aiAgent.setHistoryQuery}
      historyBusy={aiAgent.historyBusy}
      historyError={aiAgent.historyError}
      onOpenChat={aiAgent.openChat}
      onClose={() => setEffectiveAiPanel(false)}
      onSend={(text, includeNoteContext, attachments) =>
        aiAgent.send(text, includeNoteContext ? aiNoteContext : null, attachments)
      }
      onAbort={aiAgent.abort}
      onClear={aiAgent.clear}
      onOpenSettings={() => {
        if (compactLayout) setCompactAi(false);
        setShowSettings(true);
      }}
      currentNoteTitle={
        selectedId !== null && activeSection === "notes"
          ? (notesById.get(selectedId)?.title ?? null)
          : null
      }
    /></Suspense>
  );

  return (
    <div ref={workspaceShellRef} className="workspace-shell flex flex-col bg-canvas text-fg">
      <RecoveryBanner />
      <DraftRecovery onOpenNote={(draft) => {
        setEditorRestoreNonce((value) => value + 1);
        requestAction({ type: "select", id: draft.noteId });
      }} />
      <ConfirmDialog
        isOpen={exit.blocked !== null}
        isLoading={exit.busy}
        title="仍有未保存的修改"
        description={exit.message}
        onClose={exit.cancel}
        actions={[
          { label: "继续编辑", variant: "secondary", onClick: exit.cancel },
          ...(editingDraft() ? [
            { label: "导出草稿", variant: "secondary" as const, onClick: () => void exit.exportCopy() },
            { label: "保留草稿后离开", variant: "secondary" as const, onClick: () => {
              if (exit.blocked) void exit.leaveWithDraft(exit.blocked);
            } },
          ] : []),
          { label: "保存并继续", variant: "primary", onClick: () => { if (exit.blocked) void guard(exit.blocked, true); } },
        ]}
      />

      <div className="flex min-h-0 flex-1">
        {compactLayout ? (
          compactNavigationOpen ? (
            <CompactDialog placement="left" label="工作区导航" dismissRequested={compactNavigationClosing} onDismiss={finishNavigation}>{navigationRail}</CompactDialog>
          ) : null
        ) : (
          <SlidingWorkspacePanel panel="navigation" open={!prefs.railCollapsed}>{navigationRail}</SlidingWorkspacePanel>
        )}

        <main className="flex min-w-0 flex-1 flex-col bg-canvas">
          {syncChange && (
            <div role="alert" className="flex flex-wrap items-center gap-2 border-b border-warning/30 bg-warning-soft px-4 py-2 text-xs text-warning">
              <span className="min-w-0 flex-1">同步更新了 {syncChange}。当前编辑内容仍保留，请先备份草稿，再查看同步明细。</span>
              <button type="button" className="rounded border border-warning/30 px-2 py-1" onClick={() => { setSettingsSection("sync"); setShowSettings(true); }}>查看同步明细</button>
              <button type="button" className="rounded border border-warning/30 px-2 py-1" onClick={() => setSyncChange(null)}>关闭提示</button>
            </div>
          )}
          <WorkspaceTabsBar
            onOpenNavigation={compactLayout ? toggleNavigation : undefined}
            tabs={documentTabs}
            lockedTabs={lockedTabs}
            active={activeTabKey}
            titleFor={(tab) => tab.kind === "note"
              ? (notesById.get(tab.id)?.title || "笔记")
              : tab.kind === "canvas"
                ? (canvasesStore.canvases.find((item) => item.id === tab.id)?.name || "画布")
                : tab.kind === "sketch"
                  ? (sketchesStore.docs.find((item) => item.fileName === tab.id)?.title || tab.id)
                  : tab.kind === "drawio"
                    ? drawioTitleFromFileName(tab.id)
                    : (flowchartsStore.docs.find((item) => item.fileName === tab.id)?.title || tab.id)}
            noteKindFor={(id) => notesById.get(id)?.kind}
            onActivate={(key) => requestAction({ type: "activateTab", key })}
            onClose={(keys) => requestAction({ type: "closeTabs", keys })}
            onToggleLock={(key) => setLockedTabs((current) => {
              const next = new Set(current);
              if (next.has(key)) next.delete(key); else next.add(key);
              return next;
            })}
          />
          <div ref={workspaceViewRef} className="workspace-view flex min-h-0 min-w-0 flex-1 flex-col">
            <Suspense fallback={<div role="status" className="p-6 text-sm text-fg-muted">正在加载…</div>}>
            {activeSection === "resources" ? (
              <ResourceLibraryView
                viewMode={prefs.resourceViewMode}
                onViewModeChange={setResourceViewMode}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                selectedResourceId={selectedResourceId}
                onSelectResourceId={setSelectedResourceId}
                onNavigateNote={(id) => requestAction({ type: "select", id })}
                onCaptureSaved={setCaptureResult}
              />
            ) : activeSection === "pipelines" ? (
              <PipelinesView
                query={pipelinesQuery}
                busy={Boolean(pipelineRunner.run && !pipelineRunner.run.finished)}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                onRun={(id) => {
                  setSelectedPipelineId(id);
                  setPipelineDialogOpen(true);
                }}
                onDeleted={(id) => setSelectedPipelineId((selected) => selected === id ? null : selected)}
                onNotice={showNotice}
              />
            ) : activeSection === "templates" ? (
              <TemplatesView
                notesById={notesById}
                gridDensity={prefs.gridDensity}
                onGridDensityChange={setGridDensity}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                onCreatedNote={(id) => requestAction({ type: "select", id })}
                onNavigateNote={(id) => requestAction({ type: "select", id })}
              />
            ) : activeSection === "tags" ? (
              <TagManagerSection
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
              />
            ) : activeSection === "canvas" && openedCanvas !== null ? (
              <CanvasView
                key={openedCanvas.id}
                canvasId={openedCanvas.id}
                canvasName={openedCanvas.name}
                canvasTags={openedCanvas.tags}
                canvasStatus={openedCanvas.status}
                onUpdateCanvasMeta={(patch) => {
                  void canvasesStore.updateCanvasMeta(openedCanvas.id, patch).catch(() => {});
                }}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                onBackToList={() => {
                  if (activeFilterId === null && kindFilter !== "all" && kindFilter !== "canvas") {
                    setKindFilter("canvas");
                  }
                  requestAction({ type: "back" });
                }}
                onOpenNote={(id) => requestAction({ type: "select", id })}
              />
            ) : activeSection === "flowcharts" && openedFlowchartFile !== null ? (
              /* 流程图编辑视图：卸载或返回时自动 flush 未保存内容 */
              <FlowchartView
                deleteHandleRef={flowchartDeleteHandleRef}
                flushHandleRef={flowchartFlushHandleRef}
                fileName={openedFlowchartFile}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                onBackToList={() => {
                  if (activeFilterId === null && kindFilter !== "all" && kindFilter !== "flowchart") {
                    setKindFilter("flowchart");
                  }
                  requestAction({ type: "back" });
                }}
                onRenamed={(nextFile) => renameFlowchartTab(openedFlowchartFile, nextFile)}
                onRequestDelete={handleRequestFlowchartDelete}
              />
            ) : activeSection === "sketches" && openedSketchFile !== null ? (
              /* 手绘编辑视图：卸载或返回时自动 flush 未保存内容；
                 无视图内文档列表（PRD D7），改名/删除走网格卡片右键菜单 */
              <SketchView
                flushHandleRef={sketchFlushHandleRef}
                fileName={openedSketchFile}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                onBackToList={() => {
                  if (activeFilterId === null && kindFilter !== "all" && kindFilter !== "sketch") {
                    setKindFilter("sketch");
                  }
                  requestAction({ type: "back" });
                }}
                theme={theme}
                deleteHandleRef={sketchDeleteHandleRef}
                onOpenFile={(file) => requestAction({ type: "openSketch", fileName: file })}
                onNotice={showNotice}
              />
            ) : activeSection === "diary" ? (
              /* 日记视图：一天一篇，防抖自动保存；focusDate 为日历外部定位（外部优先） */
              <DiaryView
                focusDate={diaryFocusDate}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                onNavigateNote={(id) => requestAction({ type: "select", id })}
              />
            ) : activeSection === "todos" ? (
              /* 待办视图：四象限分组列表（今天 → 未来 → 已完成 → 无日期） */
              <TodoView isFocusMode={isFocusMode} onToggleFocusMode={toggleNavigation} />
            ) : activeSection === "review" ? (
              /* 回顾视图：按创建时间范围与标签翻看旧卡片；
                 点击卡片经 requestAction({ type: "select" }) 打开笔记编辑（镜像 diary→notes 链路），
                 返回经 workspace tab / 编辑器返回回到本视图，筛选条件持久化在 localStorage */
              <ReviewView
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                onOpenNote={(id) => requestAction({ type: "select", id })}
              />
            ) : activeSection === "drawio" && openedDrawioFile !== null ? (
              /* DrawIO 编辑视图：仅编辑态，列表态 = 统一网格 DrawIO 页签（与手绘同款）。
                 保存走 800ms 防抖 + 卸载 flush，静默无弹窗；文件缺失回网格并提示 */
              <DrawIOView
                fileName={openedDrawioFile}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                onNotice={showNotice}
                onBackToList={() => {
                  if (activeFilterId === null && kindFilter !== "all" && kindFilter !== "drawio") {
                    setKindFilter("drawio");
                  }
                  requestAction({ type: "back" });
                }}
              />
            ) : selectedId === null ? (
              <NoteGridView
                notesById={notesById}
                resourcesById={resourcesById}
                targetCanvasId={canvasesStore.selectedCanvasId ?? ""}
                kindFilter={kindFilter}
                onKindFilter={setKindFilter}
                statusFilter={statusFilter}
                onStatusFilter={setStatusFilter}
                selectedTag={selectedTag}
                onSelectedTagChange={setSelectedTag}
                searchQuery={searchQuery}
                onSearchChange={setSearchQuery}
                searchInputRef={searchInputRef}
                sortOrder={sortOrder}
                onSortChange={setSortOrder}
                gridDensity={prefs.gridDensity}
                onGridDensityChange={setGridDensity}
                initialScrollSnapshot={gridSnapshot}
                onSaveScrollSnapshot={setGridSnapshot}
                onClearScrollSnapshot={clearGridSnapshot}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                isCreating={createMutation.isPending}
                onSelectNote={(id) => requestAction({ type: "select", id })}
                onCreateNote={(kind) => requestAction({ type: "create", kind })}
                onOpenImport={() =>
                  setImportDialog({
                    open: true,
                    initialMode:
                      kindFilter === "card" || kindFilter === "long" ? kindFilter : "auto",
                  })
                }
                activeFilter={activeFilter}
                onEditActiveFilter={() => {
                  if (activeFilter) {
                    setFilterEditor({ open: true, editing: activeFilter });
                  }
                }}
                onSaveAsFilter={() =>
                  setFilterEditor({
                    open: true,
                    editing: null,
                    seedRules: buildRulesFromQuickFilters({
                      kindFilter,
                      statusFilter,
                      selectedTag,
                      searchQuery,
                    }),
                  })
                }
                canvases={canvasesStore.canvases}
                canvasesLoading={canvasesStore.isListLoading}
                onOpenCanvas={handleSelectCanvas}
                onCreateCanvas={handleCreateCanvas}
                onRenameCanvas={handleRenameCanvas}
                onUpdateCanvasMeta={(id, patch) => {
                  void canvasesStore.updateCanvasMeta(id, patch).catch(() => {});
                }}
                onDeleteCanvas={handleRequestCanvasDelete}
                flowcharts={flowchartsStore.docs}
                flowchartsLoading={flowchartsStore.isListLoading}
                onOpenFlowchart={handleSelectFlowchart}
                onCreateFlowchart={handleCreateFlowchart}
                onRenameFlowchart={handleRenameFlowchart}
                onUpdateFlowchartMeta={(fileName, patch) => {
                  void flowchartsStore.updateDocMeta(fileName, patch).catch(() => {});
                }}
                onDeleteFlowchart={handleRequestFlowchartDelete}
                sketches={sketchesStore.docs}
                sketchesLoading={sketchesStore.isListLoading}
                onOpenSketch={handleSelectSketch}
                onCreateSketch={handleCreateSketch}
                onRenameSketch={handleRenameSketch}
                onUpdateSketchMeta={(fileName, patch) => {
                  void sketchesStore.updateDocMeta(fileName, patch).catch(() => {});
                }}
                onDeleteSketch={handleRequestSketchDelete}
                drawios={drawiosStore.docs}
                drawiosLoading={drawiosStore.isListLoading}
                onOpenDrawio={handleSelectDrawio}
                onCreateDrawio={handleCreateDrawio}
                onImportDrawio={handleImportDrawio}
                onRenameDrawio={handleRenameDrawio}
                onUpdateDrawioMeta={handleUpdateDrawioMeta}
                onDeleteDrawio={handleDeleteDrawio}
                onBulkDeleteEntry={async (kind, id) => {
                  if (kind === "note") {
                    await api.deleteNote(id);
                  } else if (kind === "canvas") {
                    if (!(await api.canvasDelete(id)).deleted) throw new Error("画布未删除");
                  } else if (kind === "flowchart") {
                    if (!(await api.flowchartsDelete(id)).deleted) throw new Error("流程图未删除");
                  } else if (kind === "drawio") {
                    if (!(await api.drawiosDelete(id)).deleted) throw new Error("图表未删除");
                  } else {
                    if (!(await api.sketchesDelete(id)).deleted) throw new Error("手绘未删除");
                  }
                  setDocumentTabs((current) => current.filter((tab) => !(tab.kind === kind && tab.id === id)));
                }}
              />
            ) : (
              <NoteEditorContainer
                key={`${selectedId}:${editorRestoreNonce}`}
                id={selectedId}
                notes={allNotes}
                notesById={notesById}
                resources={allResources}
                resourcesById={resourcesById}
                insertSignal={editorInsert}
                onTransientNotice={showNotice}
                editorMode={normalizeEditorMode(prefs.editorMode)}
                onEditorModeChange={setEditorMode}
                inspectorOpen={compactLayout ? compactInspector : prefs.inspectorOpen}
                onInspectorOpenChange={compactLayout ? setCompactInspector : setInspectorOpen}
                inspectorPlacement={prefs.inspectorPlacement}
                onInspectorPlacementChange={setInspectorPlacement}
                compactLayout={compactLayout}
                inspectorTab={prefs.inspectorTab}
                onInspectorTabChange={setInspectorTab}
                isFocusMode={isFocusMode}
                onToggleFocusMode={toggleNavigation}
                latexHintsEnabled={prefs.latexHintsEnabled}
                onNavigateNote={(id) => requestAction({ type: "select", id })}
                onNavigateResource={(id) => requestAction({ type: "openResource", id })}
                onBackToOverview={() => requestAction({ type: "back" })}
                onDirtyChange={setEditorDirty}
                saveHandleRef={saveHandleRef}
                onDeleted={() => {
                  setEditorDirty(false);
                  setDocumentTabs((current) => current.filter((tab) => !(tab.kind === "note" && tab.id === selectedId)));
                  showWorkspace();
                }}
              />
            )}
            </Suspense>
          </div>
        </main>

        {compactLayout ? (
          aiPanelOpen ? <CompactDialog placement="right" label="AI 助手" onDismiss={() => setCompactAi(false)}>{aiPanel}</CompactDialog> : null
        ) : (
          <SlidingWorkspacePanel panel="ai" open={aiPanelOpen}>{aiPanel}</SlidingWorkspacePanel>
        )}
      </div>

      {/* 截图入库完成弹层：插入动作经 editorInsert 信号下发到 NoteEditor */}
      <CaptureResultDialog
        result={captureResult}
        insertDisabledReason={insertDisabledReason}
        onClose={() => setCaptureResult(null)}
        onInsert={handleInsertCaptureIntoNote}
      />

      {/* 删除画布确认（D4）：仅删画布壳但项级联清除，删除前提示项目数 */}
      <ConfirmDialog
        isOpen={pendingCanvasDelete !== null}
        title={`删除画布「${pendingCanvasDelete?.name ?? ""}」？`}
        description={`画布中的 ${pendingCanvasDelete?.itemCount ?? 0} 个项目（笔记卡片与组框）将一并删除，此操作不可撤销。`}
        isLoading={isDeletingCanvas}
        onClose={() => setPendingCanvasDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingCanvasDelete(null),
          },
          {
            label: "删除画布",
            variant: "danger",
            onClick: () => void handleConfirmCanvasDelete(),
          },
        ]}
      />

      {/* 删除流程图确认 */}
      <ConfirmDialog
        isOpen={pendingFlowchartDelete !== null}
        title={`删除流程图「${pendingFlowchartDelete?.title || pendingFlowchartDelete?.fileName || ""}」？`}
        description="该文档文件将从流程图目录移除，此操作不可撤销。"
        isLoading={isDeletingFlowchart}
        onClose={() => setPendingFlowchartDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingFlowchartDelete(null),
          },
          {
            label: "删除流程图",
            variant: "danger",
            onClick: () => void handleConfirmFlowchartDelete(),
          },
        ]}
      />

      {/* 删除手绘确认 */}
      <ConfirmDialog
        isOpen={pendingSketchDelete !== null}
        title={`删除手绘「${pendingSketchDelete?.title || pendingSketchDelete?.fileName || ""}」？`}
        description={`该文档（${pendingSketchDelete?.tags.length ?? 0} 个标签）将从手绘目录移除，此操作不可撤销。`}
        isLoading={isDeletingSketch}
        onClose={() => setPendingSketchDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingSketchDelete(null),
          },
          {
            label: "删除手绘",
            variant: "danger",
            onClick: () => void handleConfirmSketchDelete(),
          },
        ]}
      />

      {showSettings && <Suspense fallback={null}><SettingsDialog
        isOpen={showSettings}
        onClose={() => setShowSettings(false)}
        section={settingsSection}
        onSectionChange={setSettingsSection}
        theme={theme}
        onToggleTheme={toggleTheme}
        hasUnsavedChanges={editorDirty}
        gridDensity={prefs.gridDensity}
        onGridDensityChange={setGridDensity}
        latexHintsEnabled={prefs.latexHintsEnabled}
        onLatexHintsEnabledChange={setLatexHintsEnabled}
        onLibraryChanged={() => {
          setDocumentTabs([]);
          setActiveTabKey(WORKSPACE_TAB);
          setWorkspaceSection("notes");
          setActiveSection("notes");
          setSelectedId(null);
          setEditorDirty(false);
          setSelectedTag(null);
          setActiveFilterId(null);
          setOpenedCanvasId(null);
          setOpenedFlowchartFile(null);
          setOpenedSketchFile(null);
          setSelectedResourceId(null);
          setGridSnapshot(null);
        }}
      /></Suspense>}

      <ImportNotesDialog
        isOpen={importDialog.open}
        initialKindMode={importDialog.initialMode}
        onClose={() => setImportDialog((prev) => ({ ...prev, open: false }))}
        onOpenNote={(id) => requestAction({ type: "select", id })}
        onGoGrid={() => requestAction({ type: "close" })}
      />

      {/* 模板选择：创建成功后走既有选中链路（导航直接执行，改动由卸载 flush 静默保存）；预览内链先关弹层再跳转 */}
      <TemplatePickerDialog
        isOpen={templatePicker.open}
        notesById={notesById}
        initialKindFilter={templatePicker.initialKind}
        onManageInWorkspace={() => {
          setTemplatePicker({ open: false, initialKind: "all" });
          requestAction({ type: "switchSection", section: "templates" });
        }}
        onClose={() => setTemplatePicker((prev) => ({ ...prev, open: false }))}
        onCreated={(id) => requestAction({ type: "select", id })}
        onNavigateNote={(id) => {
          setTemplatePicker((prev) => ({ ...prev, open: false }));
          requestAction({ type: "select", id });
        }}
      />

      {/* 流程管道执行：产出笔记点击后关弹层并走既有选中链路 */}
      <PipelineRunDialog
        runner={pipelineRunner}
        selectedPipelineId={selectedPipelineId}
        setSelectedPipelineId={setSelectedPipelineId}
        isOpen={pipelineDialogOpen}
        onClose={() => setPipelineDialogOpen(false)}
        onOpenNote={(id) => {
          setPipelineDialogOpen(false);
          requestAction({ type: "select", id });
        }}
      />

      {/* 筛选器新建 / 编辑（支持改名与多属性规则） */}
      <FilterEditorDialog
        isOpen={filterEditor.open}
        editingFilter={filterEditor.editing}
        seedRules={filterEditor.seedRules}
        allCards={allFilterableItems}
        availableTags={availableTags}
        isSaving={savedFiltersStore.isSaving}
        onClose={() => setFilterEditor({ open: false, editing: null })}
        onSave={async (input) => {
          const saved = await savedFiltersStore.upsertFilter(input);
          if (!input.id) {
            setGridSnapshot(null);
            setActiveFilterId(saved.id);
            setKindFilter("all");
            setStatusFilter("all");
            setSelectedTag(null);
            setActiveSection("notes");
            setWorkspaceSection("notes");
            setActiveTabKey(WORKSPACE_TAB);
            setSelectedId(null);
          }
        }}
        onDelete={async (id) => {
          await savedFiltersStore.deleteFilter(id);
          if (activeFilterId === id) {
            setActiveFilterId(null);
          }
        }}
      />

      {/* 通用瞬态提示（不阻断操作，6 秒自动消失）：Zotero 导入 / 图床上传等共用 */}
      {notice ? (
        <div
          role="status"
          className="fixed right-4 bottom-4 z-50 max-w-xs rounded-md border border-border-subtle bg-elevated px-3 py-2 text-xs text-fg-secondary shadow-lg"
        >
          {notice}
        </div>
      ) : null}

      {/* 启动骨架屏门控：全屏占位覆盖层，数据就绪后淡出再卸载（见上方「启动骨架屏门控」注释块） */}
    </div>
  );
}

export default App;
