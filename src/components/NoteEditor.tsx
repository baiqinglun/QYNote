import { useWorkspaceViewMotion } from "../hooks/useWorkspaceViewMotion";
import { useEditorWidth } from "../hooks/useEditorWidth";
import { getPendingRestore, useAutoSave, useAutoSaveEnabled } from "../hooks/useAutoSave";
import { displayShortcut, matchesShortcut, useShortcuts, type ShortcutAction } from "../hooks/useShortcuts";
import { SlidingWorkspacePanel } from "./SlidingWorkspacePanel";
import { CompactDialog } from "./CompactDialog";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useId,
  useState,
  type CSSProperties,
  type MutableRefObject,
} from "react";
import { Prec } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import {
  useAddResource,
  useAddResourceFromPath,
  useDeleteNote,
  useNote,
  usePicgoConfig,
  useSaveNote,
} from "../hooks";
import type { InspectorPlacement, InspectorTab } from "../hooks/useLayoutPrefs";
import { api } from "../lib/api";
import {
  EDITOR_MODE_OPTIONS,
  KIND_LABELS,
  type EditorMode,
} from "../lib/constants";
import {
  areStringArraysEqual,
  countTextStats,
  formatFullLocalTime,
  normalizeTags,
  parseTags,
} from "../lib/format";
import {
  detectLatexHintContext,
  filterLatexHints,
  type LatexHintItem,
} from "../lib/latexHints";
import type { ListKind } from "../lib/listEdit";
import { extractHeadings, type OutlineHeading } from "../lib/markdown";
import { resourceReferenceMarkdown } from "../lib/resourceRef";
import { TABLE_INSERT_TEMPLATE } from "../lib/tableEdit";
import {
  applyResourceImageRefAt,
  applyResourceImageRefReplacements,
  findResourceImageRefs,
  replaceResourceImageRefSrc,
  type ResourceImageRef,
} from "../lib/picgoImageRef";
import type {
  NoteDetail,
  NoteKind,
  NoteStatus,
  NoteSummary,
  ResourceItem,
  SaveStatus,
} from "../lib/types";
import { AppError } from "../lib/types";
import { CmEditor, type CmEditorHandle, type CmSelection } from "./editor/CmEditor";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { toggleListCommand } from "./editor/cmListCommands";
import { toggleInlineFormat, toggleLineFormat } from "./editor/cmFormatToggle";
import { ConfirmDialog } from "./ConfirmDialog";
import { FootnoteDialog } from "./FootnoteDialog";
import { buildFootnoteDefinition, canStartFootnote, footnoteInsertionStart, nextFootnoteId } from "../lib/footnoteInsert";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  BoldIcon,
  CardIcon,
  CodeIcon,
  CopyIcon,
  DocumentIcon,
  HistoryIcon,
  DraftIcon,
  EditIcon,
  EyeIcon,
  HeadingIcon,
  HighlighterIcon,
  ItalicIcon,
  LinkIcon,
  ListIcon,
  OrderedListIcon,
  PanelLeftIcon,
  PanelRightIcon,
  QuoteIcon,
  SaveIcon,
  SpinnerIcon,
  TableIcon,
  TrashIcon,
  UploadIcon,
} from "./Icons";
import { LatexHintBar } from "./LatexHintBar";
import { LinkPickerPopover } from "./LinkPickerPopover";
import { MarkdownPreview } from "./MarkdownPreview";
import { NoteInspectorPanel } from "./NoteInspectorPanel";
import { SaveTemplateDialog } from "./SaveTemplateDialog";
import { ScrollProgressBar, measureScrollProgress } from "./ScrollProgressBar";
import { StatusBar } from "./StatusBar";
import { TableEditor } from "./TableEditor";

/** 右下角瞬态提示回调（App 层通用 notice 通道：粘贴回退 / 批量上传汇总 / 悬浮上传结果共用） */
export type TransientNoticeHandler = (text: string) => void;

/** 剪贴板图片 MIME → 资料库扩展名（与后端 infer_mime_type 可识别集合对齐） */
const PASTE_IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/x-icon": "ico",
};

/** 粘贴图片的文件扩展名：优先按 MIME 映射，退回文件名后缀，最后兜底 png。 */
function resolvePasteImageExtension(mimeType: string, fileName: string): string {
  const known = PASTE_IMAGE_EXTENSIONS[mimeType.toLowerCase()];
  if (known !== undefined) {
    return known;
  }
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex !== -1 && dotIndex < fileName.length - 1) {
    return fileName.slice(dotIndex + 1).toLowerCase();
  }
  return "png";
}

/** 粘贴图片命名时间戳：yyyyMMdd-HHmmss（本地时间，命名形如 `粘贴-20261201-101530.png`） */
function formatPasteTimestamp(date: Date): string {
  const pad2 = (value: number): string => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
  );
}

/** 把剪贴板图片文件读成 base64（去掉 data URL 前缀，供 add_resource 入库）。 */
function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => {
      reject(reader.error ?? new Error("无法读取剪贴板内容"));
    };
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("无法读取剪贴板内容"));
        return;
      }
      const commaIndex = result.indexOf(",");
      resolve(commaIndex === -1 ? "" : result.slice(commaIndex + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** 统一把未知错误转成可读文案（瞬态提示与失败清单共用）。 */
function toErrorMessage(error: unknown): string {
  return error instanceof Error && error.message !== "" ? error.message : "未知错误";
}

interface NoteEditorContainerProps {
  id: string;
  notes: NoteSummary[];
  notesById: Map<string, NoteSummary>;
  resources: ResourceItem[];
  resourcesById: Map<string, ResourceItem>;
  /** 外部插入指令信号（截图插入等）；nonce 变化触发一次光标处插入 */
  insertSignal?: { text: string; nonce: number } | null;
  /** 右下角瞬态提示通道（图床上传等异步结果反馈） */
  onTransientNotice?: TransientNoticeHandler;
  editorMode: EditorMode;
  onEditorModeChange: (mode: EditorMode) => void;
  compactLayout: boolean;
  inspectorOpen: boolean;
  onInspectorOpenChange: (open: boolean) => void;
  inspectorPlacement: InspectorPlacement;
  onInspectorPlacementChange: (placement: InspectorPlacement) => void;
  inspectorTab: InspectorTab;
  onInspectorTabChange: (tab: InspectorTab) => void;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  latexHintsEnabled?: boolean;
  onNavigateNote: (id: string) => void;
  onNavigateResource: (id: string) => void;
  onBackToOverview: () => void;
  onDirtyChange: (dirty: boolean) => void;
  saveHandleRef: MutableRefObject<(() => Promise<boolean>) | null>;
  onDeleted: () => void;
}

/**
 * 编辑器容器：加载单条笔记详情并持有「保存状态消息」。
 * 按笔记标识切换编辑器，保存后保留当前编辑状态。
 */
export function NoteEditorContainer({
  id,
  notes,
  notesById,
  resources,
  resourcesById,
  insertSignal = null,
  onTransientNotice,
  editorMode,
  onEditorModeChange,
  compactLayout,
  inspectorOpen,
  onInspectorOpenChange,
  inspectorPlacement,
  onInspectorPlacementChange,
  inspectorTab,
  onInspectorTabChange,
  isFocusMode,
  onToggleFocusMode,
  latexHintsEnabled = true,
  onNavigateNote,
  onNavigateResource,
  onBackToOverview,
  onDirtyChange,
  saveHandleRef,
  onDeleted,
}: NoteEditorContainerProps): JSX.Element {
  const noteQuery = useNote(id);
  const [status, setStatus] = useState<SaveStatus | null>(null);
  const [changeSummary, setChangeSummary] = useState("");
  // 容器级记录避免同一插入信号被重复处理。
  const [consumedInsertNonce, setConsumedInsertNonce] = useState<number | null>(null);

  useEffect(() => {
    setStatus(null);
    setChangeSummary("");
  }, [id]);

  // 表格笔记按 PRD 排除插入信号（TableEditor 不消费）：这里代为回执 nonce，
  // 否则未消费的信号会在切换到下一个 Markdown 笔记时被误插入
  useEffect(() => {
    if (
      noteQuery.data?.kind === "table" &&
      insertSignal !== null &&
      insertSignal.nonce !== consumedInsertNonce
    ) {
      setConsumedInsertNonce(insertSignal.nonce);
    }
  }, [noteQuery.data?.kind, insertSignal, consumedInsertNonce]);

  if (noteQuery.isLoading) {
    return (
      <div className="flex flex-1 flex-col bg-canvas">
        <div className="h-12 border-b border-border-subtle" />
        <div className="mx-auto w-full max-w-3xl flex-1 space-y-4 p-8">
          <div className="h-8 w-2/3 animate-pulse rounded bg-subtle" />
          <div className="h-4 w-1/3 animate-pulse rounded bg-subtle" />
          <div className="h-40 w-full animate-pulse rounded bg-subtle" />
        </div>
      </div>
    );
  }

  if (noteQuery.error || !noteQuery.data) {
    const message =
      noteQuery.error instanceof Error ? noteQuery.error.message : "未知错误";
    return (
      <div className="flex flex-1 items-center justify-center bg-canvas p-6">
        <div className="rounded-lg border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger">
          打开笔记失败：{message}
        </div>
      </div>
    );
  }

  const editorProps: NoteEditorProps = {
    note: noteQuery.data,
    notes,
    notesById,
    resources,
    resourcesById,
    status,
    onStatus: setStatus,
    changeSummary,
    onChangeSummaryChange: setChangeSummary,
    insertSignal:
      insertSignal !== null && insertSignal.nonce !== consumedInsertNonce
        ? insertSignal
        : null,
    onInsertConsumed: setConsumedInsertNonce,
    onTransientNotice,
    editorMode,
    onEditorModeChange,
    compactLayout,
    inspectorOpen,
    onInspectorOpenChange,
    inspectorPlacement,
    onInspectorPlacementChange,
    inspectorTab,
    onInspectorTabChange,
    isFocusMode,
    onToggleFocusMode,
    latexHintsEnabled,
    onNavigateNote,
    onNavigateResource,
    onBackToOverview,
    onDirtyChange,
    saveHandleRef,
    onDeleted,
  };

  if (noteQuery.data.kind === "table") {
    return <TableEditor key={noteQuery.data.id} {...editorProps} />;
  }

  return <NoteEditor key={noteQuery.data.id} {...editorProps} />;
}

export interface NoteEditorProps {
  note: NoteDetail;
  notes: NoteSummary[];
  notesById: Map<string, NoteSummary>;
  resources: ResourceItem[];
  resourcesById: Map<string, ResourceItem>;
  status: SaveStatus | null;
  onStatus: (status: SaveStatus | null) => void;
  changeSummary: string;
  onChangeSummaryChange: (value: string) => void;
  /** 待消费的外部插入指令（由容器按 nonce 去重后下发） */
  insertSignal?: { text: string; nonce: number } | null;
  /** 插入指令已消费的回执（容器据此过滤重复信号） */
  onInsertConsumed?: (nonce: number) => void;
  /** 右下角瞬态提示通道（图床上传等异步结果反馈） */
  onTransientNotice?: TransientNoticeHandler;
  editorMode: EditorMode;
  onEditorModeChange: (mode: EditorMode) => void;
  compactLayout: boolean;
  inspectorOpen: boolean;
  onInspectorOpenChange: (open: boolean) => void;
  inspectorPlacement: InspectorPlacement;
  onInspectorPlacementChange: (placement: InspectorPlacement) => void;
  inspectorTab: InspectorTab;
  onInspectorTabChange: (tab: InspectorTab) => void;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  latexHintsEnabled?: boolean;
  onNavigateNote: (id: string) => void;
  onNavigateResource: (id: string) => void;
  onBackToOverview: () => void;
  onDirtyChange: (dirty: boolean) => void;
  saveHandleRef: MutableRefObject<(() => Promise<boolean>) | null>;
  onDeleted: () => void;
}

const MODE_ICONS: Record<EditorMode, JSX.Element> = {
  edit: <EditIcon size={15} />,
  preview: <EyeIcon size={15} />,
};

/** 文档优先编辑器：极简顶栏、无边框标题、标签胶囊、Markdown 快捷栏与内链插入、编辑/预览两态。 */
function NoteEditor({
  note,
  notes,
  notesById,
  resources,
  resourcesById,
  changeSummary,
  onChangeSummaryChange,
  status,
  onStatus,
  insertSignal = null,
  onInsertConsumed,
  onTransientNotice,
  editorMode,
  onEditorModeChange,
  compactLayout,
  inspectorOpen,
  onInspectorOpenChange,
  inspectorPlacement,
  onInspectorPlacementChange,
  inspectorTab,
  onInspectorTabChange,
  isFocusMode,
  onToggleFocusMode,
  latexHintsEnabled = true,
  onNavigateNote,
  onNavigateResource,
  onBackToOverview,
  onDirtyChange,
  saveHandleRef,
  onDeleted,
}: NoteEditorProps): JSX.Element {
  const editorWidth = useEditorWidth();
  const autoSaveEnabled = useAutoSaveEnabled();
  /** 键盘快捷键配置（设置页可改）：行内格式快捷键实时下发给 CmEditor 匹配 */
  const shortcuts = useShortcuts();
  /** 工具栏提示用：按当前配置显示实际组合键，未绑定则省略。 */
  const formatShortcutHint = (action: ShortcutAction): string => {
    const binding = shortcuts.find((item) => item.action === action);
    return binding ? `（${displayShortcut(binding.combo)}）` : "";
  };
  const contentWidth = editorWidth === 0 ? "100%" : `${editorWidth}px`;
  // 恢复会话只读取一次：若从本地草稿恢复，首屏即为草稿内容且视为未保存。
  const restored = getPendingRestore(note.id);
  const [title, setTitle] = useState(restored?.title ?? note.title);
  // 类型创建后不可更改（UI 无切换入口），只读持有初始值用于保存与徽标展示
  const [kind] = useState<NoteKind>(note.kind);
  const [noteStatus, setNoteStatus] = useState<NoteStatus>(restored?.status ?? note.status);
  const [content, setContent] = useState(restored?.content ?? note.content);
  const [tags, setTags] = useState<string[]>(restored?.tags ?? note.tags);
  const [properties, setProperties] = useState(restored?.properties ?? note.properties ?? []);
  const [tagDraft, setTagDraft] = useState("");
  const [savingMode, setSavingMode] = useState<"plain" | "version" | null>(null);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [footnoteDraft, setFootnoteDraft] = useState<{ from: number; id: string } | null>(null);
  const [showLinkPicker, setShowLinkPicker] = useState(false);
  /** 输入 [[ / 【【 触发的引用弹窗（anchor = 触发字符起始位置，选中引用后替换之） */
  const [wikiTrigger, setWikiTrigger] = useState<{
    anchor: number;
    caret: { left: number; top: number };
  } | null>(null);
  const [showSaveTemplate, setShowSaveTemplate] = useState(false);
  const [cursorPos, setCursorPos] = useState<number | null>(null);
  const [latexHintIndex, setLatexHintIndex] = useState(0);
  const [latexCompletionsDismissed, setLatexCompletionsDismissed] = useState(false);

  const previewRef = useRef<HTMLDivElement>(null);
  /** CmEditor 命令句柄（insertSignal / 工具栏片段 / latex 补全经此操作编辑器） */
  const editorHandleRef = useRef<CmEditorHandle | null>(null);
  /** 最近一次已知选区：跨预览卸载持久（等价旧 textarea lastSelectionRef 语义） */
  const lastKnownSelectionRef = useRef<CmSelection>({ start: 0, end: 0 });
  /** 预览态收到的插入信号先暂存，切回编辑、CmEditor 挂载后再补做插入 */
  const pendingInsertRef = useRef<string | null>(null);
  /** latex 补全 keymap 经它读取每次渲染的最新补全态（扩展挂载时只读一次） */
  const latexNavRef = useRef<{
    show: boolean;
    suggestions: LatexHintItem[];
    index: number;
    accept: (item: LatexHintItem) => void;
    dismiss: () => void;
  }>({ show: false, suggestions: [], index: 0, accept: () => {}, dismiss: () => {} });
  const [scrollState, setScrollState] = useState({ progress: 0, scrollable: false });
  const readingProgressRef = useRef(0);
  const restoringScrollRef = useRef(false);
  const previousModeRef = useRef(editorMode);
  const saveMutation = useSaveNote();
  const deleteMutation = useDeleteNote();
  // PicGo 图床：配置常开拉取（单个轻量设置查询）决定粘贴行为；入库 mutation 供粘贴管线复用
  const picgoConfigQuery = usePicgoConfig();
  const addResourceMutation = useAddResource();
  /** 拖入文件按本地路径复制入库（流式，避免整文件读入内存） */
  const addResourceFromPathMutation = useAddResourceFromPath();
  /** Tauri 原生拖放悬停态：指针落在编辑/预览区域时显示「松开入库」提示 */
  const [fileDragOver, setFileDragOver] = useState(false);
  /** 批量上传运行态（非 null 即运行中：按钮禁用并展示进度 done/total） */
  const [picgoBatch, setPicgoBatch] = useState<{ done: number; total: number } | null>(null);
  /** 粘贴图片行为：配置未就绪时按保守默认「存到资源库」处理 */
  const pasteImageMode = picgoConfigQuery.data?.pasteImageMode ?? "library";

  const updateScrollState = useCallback((el: HTMLElement | null) => {
    if (restoringScrollRef.current) return;
    const next = measureScrollProgress(el);
    if (next.scrollable) readingProgressRef.current = next.progress;
    setScrollState((prev) => {
      if (
        prev.scrollable === next.scrollable &&
        Math.abs(prev.progress - next.progress) <= 0.001
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (previousModeRef.current === editorMode) return;
    previousModeRef.current = editorMode;
    const progress = readingProgressRef.current;
    restoringScrollRef.current = true;
    let secondFrame = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        const el = editorMode === "preview" ? previewRef.current : editorHandleRef.current?.getView()?.scrollDOM;
        if (el) el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight) * progress;
        restoringScrollRef.current = false;
        if (el) updateScrollState(el);
      });
    });
    return () => { window.cancelAnimationFrame(firstFrame); window.cancelAnimationFrame(secondFrame); restoringScrollRef.current = false; };
  }, [editorMode, updateScrollState]);

  useEffect(() => {
    const editorScrollEl = editorHandleRef.current?.getView()?.scrollDOM ?? null;
    const activeEl =
      editorMode === "preview" ? previewRef.current : editorScrollEl;
    const rafId = window.requestAnimationFrame(() => {
      updateScrollState(activeEl);
    });
    if (typeof ResizeObserver === "undefined") {
      return () => window.cancelAnimationFrame(rafId);
    }
    const observer = new ResizeObserver(() => {
      updateScrollState(activeEl);
    });
    if (activeEl) {
      observer.observe(activeEl);
    }
    if (editorMode === "preview" && previewRef.current?.firstElementChild) {
      observer.observe(previewRef.current.firstElementChild);
    }
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [content, editorMode, inspectorOpen, updateScrollState]);

  // 滚动进度条 seek（三期 D7：分栏滚动同步已随分栏移除，进度条保留——
  // 纯编辑/纯预览模式下都作为阅读进度使用，只写当前活跃面板）
  const handleSeekScroll = useCallback(
    (ratio: number) => {
      const clamped = Math.min(1, Math.max(0, ratio));
      readingProgressRef.current = clamped;
      const activeEl =
        editorMode === "preview"
          ? previewRef.current
          : (editorHandleRef.current?.getView()?.scrollDOM ?? null);
      if (activeEl) {
        const maxScroll = activeEl.scrollHeight - activeEl.clientHeight;
        if (maxScroll > 1) {
          activeEl.scrollTop = clamped * maxScroll;
        }
      }
      setScrollState({ progress: clamped, scrollable: true });
    },
    [editorMode],
  );

  // 编辑侧滚动进度测量：监听 CM6 scrollDOM（编辑面板随模式切换重挂时重挂监听）
  useEffect(() => {
    const scrollEl = editorHandleRef.current?.getView()?.scrollDOM;
    if (!scrollEl) {
      return;
    }
    const onEditorScroll = () => updateScrollState(scrollEl);
    scrollEl.addEventListener("scroll", onEditorScroll);
    return () => scrollEl.removeEventListener("scroll", onEditorScroll);
  }, [updateScrollState, editorMode]);

  const mergedTags = useMemo(
    () => normalizeTags([...tags, ...parseTags(tagDraft)]),
    [tags, tagDraft],
  );

  // 「存为模板」来源快照：取编辑器当前态（含未保存修改），仅弹层打开时组装以稳定引用
  const saveTemplateSource = useMemo(
    () =>
      showSaveTemplate
        ? {
            name: title.trim() !== "" ? title : note.title,
            kind,
            tags: mergedTags,
            content,
          }
        : null,
    [showSaveTemplate, title, note.title, kind, mergedTags, content],
  );

  const isDirty = useMemo(() => {
    return (
      title !== note.title ||
      kind !== note.kind ||
      noteStatus !== note.status ||
      content !== note.content ||
      !areStringArraysEqual(mergedTags, note.tags) ||
      JSON.stringify(properties) !== JSON.stringify(note.properties ?? [])
    );
  }, [title, kind, noteStatus, content, mergedTags, properties, note]);

  const baseRevision = useRef(note.revision);
  const previousNoteRef = useRef(note);
  useEffect(() => {
    const previous = previousNoteRef.current;
    previousNoteRef.current = note;
    if (previous === note) return;
    const wasClean = title === previous.title && noteStatus === previous.status &&
      content === previous.content && areStringArraysEqual(mergedTags, previous.tags) &&
      JSON.stringify(properties) === JSON.stringify(previous.properties ?? []);
    if (wasClean || !isDirty) {
      baseRevision.current = note.revision;
      setTitle(note.title);
      setNoteStatus(note.status);
      setContent(note.content);
      setTags(note.tags);
      setProperties(note.properties ?? []);
    }
  }, [note, title, noteStatus, content, mergedTags, properties]);

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  const performSave = useCallback(
    async (bumpVersion: boolean, automatic = false): Promise<boolean> => {
      if (saveMutation.isPending) {
        return false;
      }
      const trimmedTitle = title.trim();
      if (properties.some((property) => !property.key.trim())) {
        onStatus({ level: "error", text: "请填写属性名称后再保存。" });
        return false;
      }
      if (trimmedTitle === "") {
        onStatus({ level: "error", text: "标题不能为空，请填写标题后再保存。" });
        return false;
      }

      onStatus(null);
      setSavingMode(bumpVersion ? "version" : "plain");
      const nextTags = normalizeTags([...tags, ...parseTags(tagDraft)]);
      if (!automatic && tagDraft !== "") {
        setTags(nextTags);
        setTagDraft("");
      }

      try {
        const result = await saveMutation.mutateAsync({
          id: note.id,
          baseVersion: note.saveVersion,
          baseRevision: baseRevision.current,
          title: trimmedTitle,
          kind,
          status: noteStatus,
          content,
          tags: nextTags,
          properties,
          changeSummary: bumpVersion ? changeSummary.trim() || undefined : undefined,
          bumpVersion,
        });
        baseRevision.current = result.revision;
        if (bumpVersion) {
          onChangeSummaryChange("");
          onStatus({ level: "ok", text: `已保存并更新至 v${result.saveVersion}` });
        } else if (automatic) {
          onStatus({ level: "ok", text: "已自动保存" });
        } else {
          onStatus({ level: "ok", text: `已保存（版本保持 v${result.saveVersion}）` });
        }
        return true;
      } catch (error) {
        if (error instanceof AppError && error.code === "VERSION_CONFLICT") {
          onStatus({
            level: "error",
            text: `版本冲突：库中已更新到 v${error.currentVersion ?? "?"}。当前草稿已保留，请复制草稿后查看最新内容。`,
          });
        } else {
          const message = error instanceof Error ? error.message : "未知错误";
          onStatus({ level: "error", text: `保存失败：${message}` });
        }
        return false;
      } finally {
        setSavingMode(null);
      }
    },
    [
      title,
      tags,
      tagDraft,
      properties,
      saveMutation,
      note.id,
      note.saveVersion,
      kind,
      noteStatus,
      content,
      changeSummary,
      onChangeSummaryChange,
      onStatus,
    ],
  );

  const handleRestoreVersion = useCallback(async (version: number) => {
    const snapshot = await api.getNoteSnapshot(note.id, version);
    setTitle(snapshot.title);
    setContent(snapshot.content);
    setTags(snapshot.tags);
    setProperties(snapshot.properties ?? []);
    setTagDraft("");
    onStatus({ level: "ok", text: `已载入 v${version} 的内容，保存后写入当前笔记` });
  }, [note.id, onStatus]);

  const handleSave = useAutoSave(note, isDirty, {
    title, status: noteStatus, content: content, tags: mergedTags, properties,
  }, performSave, onStatus);

  useEffect(() => {
    saveHandleRef.current = () => handleSave(false);
    return () => {
      saveHandleRef.current = null;
    };
  }, [handleSave, saveHandleRef]);

  const handleConfirmDelete = async () => {
    if (isDirty && !(await handleSave(false))) { setShowDeleteDialog(false); return; }
    deleteMutation.mutate(note.id, {
      onSuccess: () => {
        setShowDeleteDialog(false);
        onDirtyChange(false);
        onDeleted();
      },
      onError: (error) => {
        setShowDeleteDialog(false);
        const message = error instanceof Error ? error.message : "未知错误";
        onStatus({ level: "error", text: `删除失败：${message}` });
      },
    });
  };

  /** 选区变化（含编辑引起的映射）：供 latex 提示上下文与跨卸载选区恢复使用 */
  const handleSelectionChange = useCallback((sel: CmSelection) => {
    lastKnownSelectionRef.current = sel;
    setCursorPos((prev) => (prev === sel.start ? prev : sel.start));
  }, []);

  /** 在 CM6 当前选区处插入文本；编辑器未挂载（预览态兜底）时退化为文末追加 */
  const insertTextAtCursor = useCallback((text: string) => {
    const handle = editorHandleRef.current;
    if (handle && handle.getView()) {
      handle.insertAtCursor(text);
      return;
    }
    setContent((prev) => (prev === "" ? text : `${prev}\n${text}`));
  }, []);

  const cancelFootnote = useCallback(() => {
    const view = editorHandleRef.current?.getView();
    if (view && footnoteDraft) {
      const marker = `[^${footnoteDraft.id}]`;
      if (view.state.sliceDoc(footnoteDraft.from, footnoteDraft.from + marker.length) === marker) {
        view.dispatch({ changes: { from: footnoteDraft.from, to: footnoteDraft.from + marker.length, insert: "[^" }, selection: { anchor: footnoteDraft.from + 2 } });
      }
    }
    setFootnoteDraft(null);
    view?.focus();
  }, [footnoteDraft]);

  const saveFootnote = useCallback((body: string): boolean => {
    const view = editorHandleRef.current?.getView();
    if (!view || !footnoteDraft) return false;
    const marker = `[^${footnoteDraft.id}]`;
    if (view.state.sliceDoc(footnoteDraft.from, footnoteDraft.from + marker.length) !== marker) return false;
    const text = view.state.doc.toString();
    const insertFrom = footnoteInsertionStart(text);
    view.dispatch({ changes: { from: insertFrom, to: text.length, insert: buildFootnoteDefinition(text.slice(0, insertFrom), footnoteDraft.id, body) }, selection: { anchor: footnoteDraft.from + marker.length } });
    setFootnoteDraft(null);
    view.focus();
    return true;
  }, [footnoteDraft]);

  /**
   * 编辑器（重）挂载后把选区恢复到最近已知位置：textarea 版的选区持久在
   * lastSelectionRef（resolveInsertRange 的回退源），CM6 重挂后选区回到
   * pristine (0,0)，这里以它为标记做一次等价恢复——使预览切回编辑后的
   * Ctrl+L 插入 / 截图插入信号 / 工具栏片段都落在离开预览前的光标处。
   * 仅在选区仍为 pristine 时触发，不影响存活实例的实时选区。
   */
  useEffect(() => {
    const handle = editorHandleRef.current;
    const view = handle?.getView();
    if (!handle || !view) {
      return;
    }
    const main = view.state.selection.main;
    if (main.anchor !== 0 || main.head !== 0) {
      return; // 存活实例：实时选区即真相，不恢复
    }
    const sel = lastKnownSelectionRef.current;
    if (sel.start === 0 && sel.end === 0) {
      return;
    }
    handle.setSelection(sel.start, sel.end);
  }, [editorMode]);

  const runInlineFormat = (format: Parameters<typeof toggleInlineFormat>[1]) => {
    const view = editorHandleRef.current?.getView();
    if (view) toggleInlineFormat(view, format);
  };

  const runLineFormat = (format: Parameters<typeof toggleLineFormat>[1]) => {
    const view = editorHandleRef.current?.getView();
    if (view) toggleLineFormat(view, format);
  };

  /** 在光标处插入块级行间公式 `$$...$$`（智能补全前后换行并选中公式正文，单事务）。 */
  const applyBlockFormulaSnippet = () => {
    const fallback = "a^2 + b^2 = c^2";
    const handle = editorHandleRef.current;
    const view = handle?.getView();
    if (!handle || !view) {
      setContent((prev) =>
        prev.trim() === "" ? `$$\n${fallback}\n$$` : `${prev}\n$$\n${fallback}\n$$`,
      );
      return;
    }
    if (view.composing) {
      return; // IME 组合中不做程序化改写
    }
    const text = view.state.doc.toString();
    const { start, end } = handle.getSelection();
    const selected = text.slice(start, end);
    const inner = selected.trim() !== "" ? selected : fallback;
    const leadingNewline = start > 0 && text[start - 1] !== "\n" ? "\n" : "";
    const trailingNewline = end < text.length && text[end] !== "\n" ? "\n" : "";
    const snippet = `${leadingNewline}$$\n${inner}\n$$${trailingNewline}`;
    const cursorStart = start + leadingNewline.length + 3;
    view.dispatch({
      changes: { from: start, to: end, insert: snippet },
      selection: { anchor: cursorStart, head: cursorStart + inner.length },
      scrollIntoView: true,
    });
  };

  const insertSnippetAtCursor = (snippet: string) => {
    setShowLinkPicker(false);
    // [[ 触发态：替换掉触发字符本身（校验锚点处仍是成对括号，否则退化普通插入）
    if (wikiTrigger !== null) {
      setWikiTrigger(null);
      const handle = editorHandleRef.current;
      const view = handle?.getView();
      if (handle && view) {
        const pair = view.state.doc.sliceString(wikiTrigger.anchor, wikiTrigger.anchor + 2);
        if (pair === "[[" || pair === "【【") {
          handle.replaceRange(wikiTrigger.anchor, wikiTrigger.anchor + 2, snippet);
          view.focus();
          return;
        }
      }
    }
    insertTextAtCursor(snippet);
  };

  const handleInsertNoteLink = (target: NoteSummary) => {
    insertSnippetAtCursor(`[${target.title}](./${target.id}.md)`);
  };

  const handleInsertResourceLink = (resource: ResourceItem, asImage = false) => {
    const snippet = asImage
      ? `![${resource.name}](resource://${resource.id})`
      : `[${resource.name}](resource://${resource.id})`;
    insertSnippetAtCursor(snippet);
  };

  /** [[ / 【【 触发（CmEditor edge 检测上抛）：记录锚点与光标视口坐标 */
  const handleWikiTrigger = useCallback(
    (anchor: number, caret: { left: number; top: number }) => {
      setWikiTrigger({ anchor, caret });
    },
    [],
  );

  /** Wiki 弹窗候选按最近修改排序（RFC3339 字典序 = 时间序；列表本体已是降序，兜底重排） */
  const wikiSortedNotes = useMemo(() => [...notes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), [notes]);
  const wikiSortedResources = useMemo(
    () => [...resources].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [resources],
  );

  /**
   * 工具栏「插入表格」（三期 R11）：光标处插入三列表格模板（表头+分隔+空行），
   * 单事务回写（光标不在行首时智能补前置换行）；编辑器未挂载（预览态兜底）
   * 时退化为文末追加。
   */
  const applyTableTemplate = () => {
    const handle = editorHandleRef.current;
    const view = handle?.getView();
    if (!handle || !view) {
      setContent((prev) =>
        prev.trim() === "" ? TABLE_INSERT_TEMPLATE : `${prev}\n${TABLE_INSERT_TEMPLATE}`,
      );
      return;
    }
    if (view.composing) {
      return; // IME 组合中不做程序化改写
    }
    const text = view.state.doc.toString();
    const { start, end } = handle.getSelection();
    const leadingNewline = start > 0 && text[start - 1] !== "\n" ? "\n" : "";
    const snippet = `${leadingNewline}${TABLE_INSERT_TEMPLATE}`;
    view.dispatch({
      changes: { from: start, to: end, insert: snippet },
      selection: { anchor: start + snippet.length },
      scrollIntoView: true,
    });
  };

  // ---------------------------------------------------------------------------
  // PicGo 图床：粘贴图片管线 / 批量上传 / 预览悬浮单张上传
  // ---------------------------------------------------------------------------

  /**
   * 粘贴图片统一管线（design.md §3.3）：先入库（本地资源库始终有底档），
   * 再按 pasteImageMode 分流——library 模式保留 resource:// 引用即完成；
   * upload 模式入库插入后立即上传，成功把刚插入的那处引用替换为云端 URL
   * （functional 更新兜底上传期间的编辑），失败保留 resource:// 引用并右下角提示。
   */
  const handlePastedImage = async (file: File, mimeType: string) => {
    const extension = resolvePasteImageExtension(mimeType, file.name);
    const name = `粘贴-${formatPasteTimestamp(new Date())}.${extension}`;
    let dataBase64: string;
    try {
      dataBase64 = await readFileAsBase64(file);
    } catch (error) {
      onTransientNotice?.(`读取剪贴板图片失败：${toErrorMessage(error)}`);
      return;
    }
    let created: ResourceItem;
    try {
      created = await addResourceMutation.mutateAsync({
        name,
        mimeType: mimeType !== "" ? mimeType : undefined,
        dataBase64,
      });
    } catch (error) {
      onTransientNotice?.(`粘贴图片入库失败：${toErrorMessage(error)}`);
      return;
    }
    const snippet = `![${created.name}](resource://${created.id})`;
    insertSnippetAtCursor(snippet);
    if (pasteImageMode !== "upload") {
      return; // library 模式（默认）：保留 resource:// 引用
    }
    try {
      const uploaded = await api.uploadPicgoImage(created.id);
      // 光标补偿：仅当光标仍停在刚插入引用的末尾（粘贴后未移动）时，
      // replaceRange 单事务的选区自动映射会把光标平移到云端 URL 末尾；
      // 其余情况只走下方 React 状态回写（CM6 受控同步按 clamp 保持光标）
      const handle = editorHandleRef.current;
      const view = handle?.getView();
      if (handle && view) {
        const docText = view.state.doc.toString();
        const target = findResourceImageRefs(docText).find(
          (ref) => ref.raw === snippet,
        );
        const sel = handle.getSelection();
        if (target && sel.start === target.end && sel.end === target.end) {
          handle.replaceRange(
            target.start,
            target.end,
            replaceResourceImageRefSrc(target, uploaded.url),
          );
        }
      }
      setContent((prev) =>
        applyResourceImageRefReplacements(prev, new Map([[snippet, uploaded.url]])).content,
      );
    } catch (error) {
      // 失败回退：resource:// 引用保留（本地资源已入库），提示原因
      onTransientNotice?.(`图片已存入资料库，上传图床失败：${toErrorMessage(error)}`);
    }
  };

  /** 从引用原文串里取展示名：`![alt|400](…)` → `alt`（空 alt 回退资源 id） */
  const refDisplayName = (ref: ResourceImageRef): string => {
    const alt = ref.raw.slice(2, ref.raw.indexOf("]")).split("|")[0]?.trim() ?? "";
    return alt !== "" ? alt : ref.resourceId;
  };

  /**
   * 工具栏「图片上传图床」：扫描正文全部 resource:// 图片引用，仅 image 分类
   * 可上传（缺失/非图片计入失败清单），同资源多处引用只上传一次；逐张顺序
   * 上传不并发，结束后把成功结果的替换表一次性回写（不逐张触发保存）并汇总提示。
   */
  const handleBatchUploadImages = async () => {
    if (picgoBatch !== null) {
      return; // 运行中：按钮已禁用，这里兜底防重入
    }
    const refs = findResourceImageRefs(content);
    if (refs.length === 0) {
      onTransientNotice?.("当前笔记正文没有 resource:// 图片引用。");
      return;
    }
    const failures: string[] = [];
    const refsByResource = new Map<string, ResourceImageRef[]>();
    for (const ref of refs) {
      const resource = resourcesById.get(ref.resourceId);
      if (!resource) {
        failures.push(`${refDisplayName(ref)}（资料已删除）`);
        continue;
      }
      if (resource.category !== "image") {
        failures.push(`${resource.name}（非图片资料，跳过）`);
        continue;
      }
      const bucket = refsByResource.get(ref.resourceId);
      if (bucket) {
        bucket.push(ref);
      } else {
        refsByResource.set(ref.resourceId, [ref]);
      }
    }
    const total = refsByResource.size;
    if (total === 0) {
      onTransientNotice?.(`没有可上传的图片：${failures.join("；")}`);
      return;
    }

    const newSrcByRaw = new Map<string, string>();
    let done = 0;
    let okCount = 0;
    setPicgoBatch({ done: 0, total });
    for (const [resourceId, bucket] of refsByResource) {
      try {
        const uploaded = await api.uploadPicgoImage(resourceId);
        for (const ref of bucket) {
          newSrcByRaw.set(ref.raw, uploaded.url);
        }
        okCount += 1;
      } catch (error) {
        const name = resourcesById.get(resourceId)?.name ?? resourceId;
        failures.push(`${name}（${toErrorMessage(error)}）`);
      }
      done += 1;
      setPicgoBatch({ done, total });
    }
    setPicgoBatch(null);

    // 单次最终回写：映射表按当前正文重新扫描逐处替换（上传期间的编辑不丢）
    if (newSrcByRaw.size > 0) {
      setContent((prev) =>
        applyResourceImageRefReplacements(prev, newSrcByRaw).content,
      );
    }
    if (okCount === total) {
      onTransientNotice?.(`已上传 ${total} 张图片到图床并替换引用`);
    } else if (okCount > 0) {
      onTransientNotice?.(`图床上传完成：成功 ${okCount}/${total}，失败项：${failures.join("；")}`);
    } else {
      onTransientNotice?.(`图床上传全部失败：${failures.join("；")}`);
    }
  };

  /** 预览悬浮单张上传：上传指定资源并把「仍为 resource:// 的第一处引用」替换为云端 URL */
  const handleUploadSingleImage = async (resourceId: string) => {
    const target = findResourceImageRefs(content).find(
      (ref) => ref.resourceId === resourceId,
    );
    if (!target) {
      onTransientNotice?.("正文中已没有该图片的本地引用，无需上传。");
      return;
    }
    try {
      const uploaded = await api.uploadPicgoImage(resourceId);
      // 在最新正文上重新定位该资源的第一处引用（上传期间可能有编辑），仅替换该处
      setContent((prev) => {
        const current = findResourceImageRefs(prev).find(
          (ref) => ref.resourceId === resourceId,
        );
        return current ? applyResourceImageRefAt(prev, current, uploaded.url) : prev;
      });
      onTransientNotice?.("已上传图床并替换该处引用");
    } catch (error) {
      onTransientNotice?.(`上传图床失败：${toErrorMessage(error)}`);
    }
  };

  /** 工具栏：所选行（无选中则光标所在行）↔ 列表标识切换（CM6 单事务，入原生撤销栈） */
  const runListToggle = (listKind: ListKind) => {
    const view = editorHandleRef.current?.getView();
    if (view) {
      toggleListCommand(listKind)(view);
    }
  };

  // 外部插入指令（PDF 截图插入）：预览模式先暂存信号并切回编辑模式，
  // 待 CmEditor 挂载完成后再补做插入；编辑态直接走 CM6 当前选区插入。
  // nonce 回执机制不变。
  const lastInsertNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (insertSignal === null || insertSignal.nonce === lastInsertNonceRef.current) {
      return;
    }
    lastInsertNonceRef.current = insertSignal.nonce;
    onInsertConsumed?.(insertSignal.nonce);
    if (editorMode === "preview") {
      pendingInsertRef.current = insertSignal.text;
      onEditorModeChange("edit");
      return;
    }
    insertTextAtCursor(insertSignal.text);
  }, [insertSignal, editorMode, onEditorModeChange, onInsertConsumed, insertTextAtCursor]);

  // 预览切回编辑后的补做插入：CmEditor 挂载 effect 与上方选区恢复 effect
  // 都先于本 effect 执行（React 保证子 effect 先行、父 effect 按声明序），
  // 此时句柄可用且光标已回到进入预览前的位置。
  useEffect(() => {
    const pending = pendingInsertRef.current;
    if (pending === null) {
      return;
    }
    pendingInsertRef.current = null;
    insertTextAtCursor(pending);
  }, [editorMode, insertTextAtCursor]);

  const stats = useMemo(() => countTextStats(content), [content]);
  const headings = useMemo(() => extractHeadings(content), [content]);
  // D7 模式简化：编辑（实时渲染）/ 预览两态，不再有分栏
  const editorPaneRef = useRef<HTMLDivElement>(null);
  useWorkspaceViewMotion(editorPaneRef, editorMode);
  const showEditorPane = editorMode === "edit";
  const showPreviewPane = editorMode === "preview";

  /**
   * 拖入文件管线：Tauri 原生拖放提供绝对路径，按路径流式复制入资料库后
   * 在光标处插入 resource:// 引用（图片用 ![] 内嵌，其余用 [] 链接）。
   * 指针不在编辑/预览区域内的拖放不接管。
   */
  const dropImportRef = useRef<{
    importPath: (path: string) => Promise<ResourceItem>;
    insert: (snippet: string) => void;
    notice: (message: string) => void;
  }>({
    importPath: () => Promise.reject(new Error("拖入管线尚未就绪")),
    insert: () => {},
    notice: () => {},
  });
  dropImportRef.current = {
    importPath: (path) => addResourceFromPathMutation.mutateAsync({ path }),
    insert: insertSnippetAtCursor,
    notice: (message) => {
      onTransientNotice?.(message);
    },
  };

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    const pointerInsidePane = (position?: { x: number; y: number }): boolean => {
      const pane = editorPaneRef.current;
      if (!pane) return false;
      if (!position) return true;
      const dpr = window.devicePixelRatio || 1;
      const rect = pane.getBoundingClientRect();
      const x = position.x / dpr;
      const y = position.y / dpr;
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };
    const importDroppedPaths = async (paths: string[]): Promise<void> => {
      const { importPath, insert, notice } = dropImportRef.current;
      const snippets: string[] = [];
      const failures: string[] = [];
      for (const path of paths) {
        const fileName = path.split(/[\\/]/).pop() ?? path;
        try {
          const created = await importPath(path);
          snippets.push(resourceReferenceMarkdown(created));
        } catch (error) {
          failures.push(`${fileName}（${toErrorMessage(error)}）`);
        }
      }
      if (snippets.length > 0) insert(snippets.join("\n"));
      if (snippets.length > 0 && failures.length > 0) {
        notice(`已插入 ${snippets.length} 个文件；失败：${failures.join("；")}`);
      } else if (failures.length > 0) {
        notice(`拖入文件入库失败：${failures.join("；")}`);
      } else if (snippets.length > 0) {
        notice(`已存入资料库并插入 ${snippets.length} 个文件`);
      }
    };
    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          const payload = event.payload;
          if (payload.type === "enter" || payload.type === "over") {
            setFileDragOver(pointerInsidePane(payload.position));
          } else if (payload.type === "leave") {
            setFileDragOver(false);
          } else if (payload.type === "drop") {
            const inside = pointerInsidePane(payload.position);
            setFileDragOver(false);
            if (inside && payload.paths.length > 0) void importDroppedPaths(payload.paths);
          }
        })
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    } catch {
      // 纯浏览器预览环境没有 Tauri Webview，忽略原生拖放绑定
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const mathContext = useMemo(() => {
    if (!latexHintsEnabled || !showEditorPane || cursorPos === null) {
      return null;
    }
    return detectLatexHintContext(content, cursorPos);
  }, [latexHintsEnabled, showEditorPane, content, cursorPos]);

  const latexSuggestions = useMemo(() => {
    if (!mathContext || !mathContext.hasSlashPrefix) {
      return [];
    }
    return filterLatexHints(mathContext.query, 9);
  }, [mathContext]);

  const showLatexCompletions =
    Boolean(mathContext?.hasSlashPrefix) &&
    !latexCompletionsDismissed &&
    latexSuggestions.length > 0;

  useEffect(() => {
    setLatexHintIndex(0);
    setLatexCompletionsDismissed(false);
  }, [mathContext?.query, mathContext?.hasSlashPrefix, mathContext?.replaceStart]);

  const acceptLatexHint = useCallback(
    (item: LatexHintItem) => {
      const ctx = mathContext;
      setLatexCompletionsDismissed(false);
      const handle = editorHandleRef.current;
      const view = handle?.getView();
      if (handle && view) {
        if (view.composing) {
          return; // IME 组合中不做程序化改写
        }
        const sel = handle.getSelection();
        const replaceStart = ctx ? ctx.replaceStart : sel.start;
        const replaceEnd = ctx ? ctx.replaceEnd : sel.end;
        // 单事务：替换 `\cmd` 前缀并把光标落位到片段内（cursorOffset 语义，
        // 如 \frac{}{} 落在第一个 {} 内）；句柄 replaceRange 不放置光标，故直接 dispatch
        view.dispatch({
          changes: { from: replaceStart, to: replaceEnd, insert: item.insertText },
          selection: { anchor: replaceStart + item.cursorOffset },
          scrollIntoView: true,
        });
        return;
      }
      // 兜底（编辑器未挂载，正常不可达）：按 React 状态文本拼接
      const replaceStart = ctx ? ctx.replaceStart : content.length;
      const replaceEnd = ctx ? ctx.replaceEnd : replaceStart;
      setContent(
        content.slice(0, replaceStart) + item.insertText + content.slice(replaceEnd),
      );
    },
    [mathContext, content],
  );

  // latex 补全 keymap 读取的实时态：每次渲染同步（CM6 扩展只在挂载时组装一次）
  latexNavRef.current = {
    show: showLatexCompletions,
    suggestions: latexSuggestions,
    index: latexHintIndex,
    accept: acceptLatexHint,
    dismiss: () => setLatexCompletionsDismissed(true),
  };

  /** keymap 共用：接受当前高亮的 latex 提示（对齐旧 onKeyDown 的 Tab/Enter 分支） */
  const acceptActiveLatexHint = (view: EditorView): boolean => {
    const nav = latexNavRef.current;
    if (!nav.show || view.composing) {
      return false; // 未在补全态或 IME 组合中 → 放行默认行为
    }
    const target = nav.suggestions[nav.index] ?? nav.suggestions[0];
    if (!target) {
      return false;
    }
    nav.accept(target);
    return true;
  };

  // 注入 CmEditor 的扩展：latex 补全 keymap（Prec.high 使其先于列表续写与默认
  // 换行处理 Enter/Tab/方向键，行为对齐旧 textarea onKeyDown 的优先级）+ 占位文案
  const editorExtensions = useMemo(
    () => [
      EditorView.inputHandler.of((view, from, to, inserted) => {
        if (inserted !== "^" || from !== to || view.composing || view.state.selection.ranges.length !== 1) return false;
        const text = view.state.doc.toString();
        if (!canStartFootnote(text, from, syntaxTree(view.state))) return false;
        const id = nextFootnoteId(text);
        view.dispatch({ changes: { from, to, insert: `^${id}]` }, selection: { anchor: from + id.length + 2 }, userEvent: "input.type" });
        setFootnoteDraft({ from: view.state.selection.main.head - (`[^${id}]`).length, id });
        return true;
      }),
      Prec.high(
        keymap.of([
          {
            key: "ArrowDown",
            run: (view) => {
              const nav = latexNavRef.current;
              if (!nav.show || view.composing) {
                return false;
              }
              setLatexHintIndex((prev) => (prev + 1) % nav.suggestions.length);
              return true;
            },
          },
          {
            key: "ArrowUp",
            run: (view) => {
              const nav = latexNavRef.current;
              if (!nav.show || view.composing) {
                return false;
              }
              setLatexHintIndex(
                (prev) => (prev - 1 + nav.suggestions.length) % nav.suggestions.length,
              );
              return true;
            },
          },
          { key: "Tab", run: acceptActiveLatexHint },
          // 旧 onKeyDown 按 event.key 判定、修饰键无关：补全展开时
          // Shift/Ctrl/Cmd/Alt + Enter 同样接受提示，这里显式补齐组合键绑定
          { key: "Enter", run: acceptActiveLatexHint },
          { key: "Shift-Enter", run: acceptActiveLatexHint },
          { key: "Mod-Enter", run: acceptActiveLatexHint },
          { key: "Alt-Enter", run: acceptActiveLatexHint },
          {
            key: "Escape",
            run: (view) => {
              const nav = latexNavRef.current;
              if (!nav.show || view.composing) {
                return false;
              }
              nav.dismiss();
              return true;
            },
          },
        ]),
      ),
      placeholder("开始书写 Markdown 正文…"),
    ],
    [],
  );

  const headingJumpRef = useRef(0);
  const cancelHeadingJumpRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    headingJumpRef.current += 1;
    cancelHeadingJumpRef.current?.();
  }, []);

  const handleJumpHeading = useCallback((heading: OutlineHeading) => {
    cancelHeadingJumpRef.current?.();
    const jumpId = ++headingJumpRef.current;
    const handle = editorHandleRef.current;
    const view = handle?.getView();
    if (handle && view) {
      handle.focus();
      const position = Math.min(heading.offset, view.state.doc.length);
      const scrollElement = view.scrollDOM;
      const previousOpacity = scrollElement.style.opacity;
      scrollElement.style.opacity = "0";
      let frame = 0;
      let timeout = 0;
      const finish = () => {
        window.cancelAnimationFrame(frame);
        window.clearTimeout(timeout);
        scrollElement.style.opacity = previousOpacity;
        scrollElement.removeEventListener("wheel", finish);
        scrollElement.removeEventListener("touchstart", finish);
        scrollElement.removeEventListener("pointerdown", finish);
        scrollElement.removeEventListener("keydown", finish);
        if (cancelHeadingJumpRef.current === finish) cancelHeadingJumpRef.current = null;
      };
      cancelHeadingJumpRef.current = finish;
      scrollElement.addEventListener("wheel", finish, { passive: true });
      scrollElement.addEventListener("touchstart", finish, { passive: true });
      scrollElement.addEventListener("pointerdown", finish, { passive: true });
      scrollElement.addEventListener("keydown", finish);
      timeout = window.setTimeout(finish, 1000);
      view.dispatch({
        selection: { anchor: position, head: position },
      });
      if (heading.index === headings.length - 1 && position >= view.state.doc.length * 0.85) {
        scrollElement.scrollTop = scrollElement.scrollHeight;
      } else {
        const targetTop = view.documentTop + view.lineBlockAt(position).top;
        scrollElement.scrollTop += targetTop - scrollElement.getBoundingClientRect().top - 36;
      }
      let attempts = 0;
      let stableFrames = 0;
      const alignHeading = () => {
        if (headingJumpRef.current !== jumpId || editorHandleRef.current?.getView() !== view || view.state.selection.main.head !== position) {
          finish();
          return;
        }
        attempts += 1;
        const selection = view.dom.ownerDocument.getSelection();
        if (selection?.rangeCount && selection.anchorNode && view.contentDOM.contains(selection.anchorNode)) {
          const range = selection.getRangeAt(0).cloneRange();
          range.collapse(true);
          const target = range.getBoundingClientRect();
          if (target.height > 0) {
            const delta = target.top - view.scrollDOM.getBoundingClientRect().top - 36;
            const previous = view.scrollDOM.scrollTop;
            view.scrollDOM.scrollTop += delta;
            stableFrames = Math.abs(delta) < 2 || view.scrollDOM.scrollTop === previous ? stableFrames + 1 : 0;
          }
        }
        if (attempts < 45 && stableFrames < 3) frame = window.requestAnimationFrame(alignHeading);
        else finish();
      };
      frame = window.requestAnimationFrame(alignHeading);
    }

    const preview = previewRef.current;
    if (preview) {
      const target = preview.querySelector<HTMLElement>(
        `[data-heading-index="${heading.index}"]`,
      );
      if (target) {
        target.scrollIntoView({ behavior: "instant", block: "start" });
      }
    }
  }, [headings.length]);

  const pendingHeadingRef = useRef<OutlineHeading | null>(null);
  useEffect(() => {
    if (inspectorOpen || !pendingHeadingRef.current) return;
    const heading = pendingHeadingRef.current;
    pendingHeadingRef.current = null;
    const frame = window.requestAnimationFrame(() => handleJumpHeading(heading));
    return () => window.cancelAnimationFrame(frame);
  }, [inspectorOpen, handleJumpHeading]);

  const archiveAction = (
    <button
      type="button"
      onClick={() =>
        setNoteStatus((prev) => (prev === "draft" ? "archived" : "draft"))
      }
      title={noteStatus === "archived" ? "已归档，点击恢复为草稿" : "草稿，点击归档"}
      aria-label={noteStatus === "archived" ? "恢复为草稿" : "归档笔记"}
      aria-pressed={noteStatus === "archived"}
      className={`rounded-md p-1.5 transition-colors ${
        noteStatus === "archived"
          ? "bg-subtle text-fg-secondary hover:bg-hover"
          : "text-fg-muted hover:bg-hover hover:text-fg"
      }`}
    >
      {noteStatus === "archived" ? (
        <ArchiveIcon size={14} />
      ) : (
        <DraftIcon size={14} />
      )}
    </button>
  );

  const inspectorId = useId();
  const inspectorToggleRef = useRef<HTMLButtonElement>(null);
  const inspector = (
    <NoteInspectorPanel
      id={inspectorId}
      desktop={compactLayout ? undefined : {
        label: "笔记信息",
        placement: inspectorPlacement,
        onPlacementChange: onInspectorPlacementChange,
        onClose: () => {
          inspectorToggleRef.current?.focus();
          onInspectorOpenChange(false);
        },
      }}
      properties={properties} setProperties={setProperties} tags={tags} setTags={setTags} tagDraft={tagDraft} setTagDraft={setTagDraft}
      noteId={note.id}
      headings={headings}
      activeTab={inspectorTab}
      onTabChange={onInspectorTabChange}
      changeSummary={changeSummary}
      onChangeSummaryChange={onChangeSummaryChange}
      onJumpHeading={(heading) => {
        if (compactLayout) {
          pendingHeadingRef.current = heading;
          onInspectorOpenChange(false);
        } else {
          handleJumpHeading(heading);
        }
      }}
      onNavigateNote={(id) => {
        if (compactLayout) onInspectorOpenChange(false);
        onNavigateNote(id);
      }}
      onNavigateResource={(id) => {
        if (compactLayout) onInspectorOpenChange(false);
        onNavigateResource(id);
      }}
      onOpenLinkPicker={() => {
        if (compactLayout) onInspectorOpenChange(false);
        if (editorMode === "preview") {
          onEditorModeChange("edit");
        }
        setShowLinkPicker(true);
      }}
      onRestoreVersion={handleRestoreVersion}
    />
  );

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-canvas"
      onKeyDown={(event) => {
        if (matchesShortcut(event.nativeEvent, "save-version") || matchesShortcut(event.nativeEvent, "save")) {
          event.preventDefault();
          void handleSave(matchesShortcut(event.nativeEvent, "save-version"));
        } else if (matchesShortcut(event.nativeEvent, "insert-link")) {
          event.preventDefault();
          if (editorMode === "preview") {
            onEditorModeChange("edit");
          }
          setShowLinkPicker(true);
        }
      }}
    >
      {/* 极简顶栏 */}
      <header className="note-editor-header relative z-20 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4">
        <div className="note-editor-heading flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onToggleFocusMode}
            title={isFocusMode ? "退出专注模式" : "进入专注模式"}
            aria-label={isFocusMode ? "退出专注模式" : "进入专注模式"}
            className={`rounded-md p-1.5 transition-colors ${
              isFocusMode
                ? "bg-accent-soft text-accent"
                : "text-fg-muted hover:bg-hover hover:text-fg"
            }`}
          >
            <PanelLeftIcon size={16} />
          </button>

          <button
            type="button"
            onClick={onBackToOverview}
            title="返回网格视图"
            aria-label="返回网格视图"
            className="note-editor-back inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <ArrowLeftIcon size={15} />
            <span className="hidden md:inline">网格</span>
          </button>

          <span className="h-4 w-px bg-border" aria-hidden="true" />

          {/* 只读类型徽标：类型创建后不可更改 */}
          <span
            title={`类型：${KIND_LABELS[kind]}（创建后不可更改）`}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border-subtle bg-subtle px-2 py-0.5 text-[11px] font-medium text-fg-secondary"
          >
            {kind === "card" ? (
              <CardIcon size={12} className="text-card" />
            ) : (
              <DocumentIcon size={12} className="text-long" />
            )}
            {KIND_LABELS[kind]}
          </span>

          {/* 状态切换图标钮：草稿 <-> 已归档 */}
          {archiveAction}
        </div>

        <div className="note-editor-actions ml-auto flex min-w-0 items-center justify-end gap-2">
          {/* 编辑 / 预览切换：全图标 + title */}
          <div
            role="group"
            aria-label="视图模式"
            className="inline-flex rounded-md bg-subtle ring-1 ring-inset ring-border"
          >
            {EDITOR_MODE_OPTIONS.map((option) => {
              const active = editorMode === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => onEditorModeChange(option.value)}
                  title={`${option.label}模式`}
                  aria-label={`${option.label}模式`}
                  aria-pressed={active}
                  className={`inline-grid size-7 shrink-0 place-items-center max-lg:size-9 rounded-[5px] transition-colors ${
                    active
                      ? "bg-elevated text-fg shadow-sm"
                      : "text-fg-muted hover:text-fg"
                  }`}
                >
                  {MODE_ICONS[option.value]}
                </button>
              );
            })}
          </div>

          {/* 保存 / 存新版图标钮 */}
          <button
            type="button"
            onClick={() => void handleSave(false)}
            disabled={saveMutation.isPending}
            title="保存当前修改，不更替版本"
            aria-label="保存"
            className={`inline-grid size-7 shrink-0 place-items-center max-lg:size-9 rounded-md transition-colors disabled:opacity-50 ${
              isDirty
                ? "bg-accent text-accent-fg shadow-sm hover:opacity-90"
                : "text-fg-muted hover:bg-hover hover:text-fg"
            }`}
          >
            {savingMode === "plain" ? (
              <SpinnerIcon size={15} />
            ) : (
              <SaveIcon size={15} />
            )}
          </button>

          <div className="note-editor-extra flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleSave(true)}
              disabled={saveMutation.isPending}
              title="保存并更新版本，记录本次版本说明"
              aria-label="存为新版本"
              className="inline-grid size-7 shrink-0 place-items-center max-lg:size-9 rounded-md text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
            >
              {savingMode === "version" ? (
                <SpinnerIcon size={15} />
              ) : (
                <HistoryIcon size={15} />
              )}
            </button>

            <button
              type="button"
              onClick={() => setShowSaveTemplate(true)}
              title="存为模板"
              aria-label="存为模板"
              className="inline-grid size-7 shrink-0 place-items-center max-lg:size-9 rounded-md text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <CopyIcon size={15} />
            </button>

            <button
              type="button"
              onClick={() => setShowDeleteDialog(true)}
              disabled={deleteMutation.isPending}
              title="删除笔记"
              aria-label="删除笔记"
              className="inline-grid size-7 shrink-0 place-items-center max-lg:size-9 rounded-md border border-transparent text-fg-muted transition-colors hover:border-danger/30 hover:bg-danger-soft hover:text-danger disabled:opacity-50"
            >
              <TrashIcon size={15} />
            </button>
          </div>
        </div>
        <button
          ref={inspectorToggleRef}
          type="button"
          onClick={() => onInspectorOpenChange(!inspectorOpen)}
          title={inspectorOpen ? "收起右侧信息面板" : "展开右侧信息面板（属性 / 目录 / 链接 / 说明）"}
          aria-label={inspectorOpen ? "收起右侧信息面板" : "展开右侧信息面板"}
          aria-expanded={inspectorOpen}
          aria-controls={inspectorOpen ? inspectorId : undefined}
          aria-haspopup={compactLayout ? "dialog" : undefined}
          className={`note-editor-panel-toggle shrink-0 rounded-md p-1.5 transition-colors ${
            inspectorOpen
              ? "bg-accent-soft text-accent"
              : "text-fg-muted hover:bg-hover hover:text-fg"
          }`}
        >
          <PanelRightIcon size={16} />
        </button>
      </header>

      {/* 文档主体与右侧信息面板 */}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" style={{ "--note-content-width": contentWidth } as CSSProperties}>
          {/* 文档头部：居中舒适阅读宽度 */}
        <div className="mx-auto w-full shrink-0 border-b border-border-subtle px-3 pb-2 pt-3 lg:px-6 lg:pb-3 lg:pt-5" style={{ maxWidth: contentWidth }}>
          <input
            type="text"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                editorHandleRef.current?.focus();
              }
            }}
            placeholder="无标题笔记"
            aria-label="笔记标题"
            title={`创建于 ${formatFullLocalTime(note.createdAt)} · 更新于 ${formatFullLocalTime(note.updatedAt)}`}
            className="w-full bg-transparent text-2xl font-bold tracking-tight text-fg placeholder:text-fg-muted/60 focus:outline-none"
          />

          {showEditorPane ? (
            <div className="note-format-toolbar relative mt-3 flex flex-wrap items-center gap-1 border-t border-border-subtle pt-2">
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runLineFormat("heading")}
                title="插入二级标题"
                aria-label="插入二级标题"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <HeadingIcon size={14} />
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runInlineFormat("bold")}
                title={`加粗${formatShortcutHint("format-bold")}`}
                aria-label="加粗"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <BoldIcon size={14} />
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runInlineFormat("italic")}
                title={`斜体${formatShortcutHint("format-italic")}`}
                aria-label="斜体"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <ItalicIcon size={14} />
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runInlineFormat("highlight")}
                title={`高亮 (==文本==)${formatShortcutHint("format-highlight")}`}
                aria-label="高亮"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <HighlighterIcon size={14} />
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runLineFormat("quote")}
                title="引用"
                aria-label="引用"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <QuoteIcon size={14} />
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runListToggle("unordered")}
                title="无序列表（切换所选行）"
                aria-label="无序列表"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <ListIcon size={14} />
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runListToggle("ordered")}
                title="有序列表（切换所选行）"
                aria-label="有序列表"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <OrderedListIcon size={14} />
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void handleBatchUploadImages()}
                disabled={picgoBatch !== null}
                title={
                  picgoBatch !== null
                    ? `正在上传图片到图床（${picgoBatch.done}/${picgoBatch.total}）…`
                    : "把正文中全部 resource:// 图片上传到图床并替换为云端 URL"
                }
                aria-label="图片上传图床"
                className="inline-flex items-center gap-1 rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
              >
                {picgoBatch !== null ? (
                  <>
                    <SpinnerIcon size={14} />
                    <span className="text-[11px] tabular-nums">
                      {picgoBatch.done}/{picgoBatch.total}
                    </span>
                  </>
                ) : (
                  <UploadIcon size={14} />
                )}
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runInlineFormat("code")}
                title={`行内代码${formatShortcutHint("format-code")}`}
                aria-label="行内代码"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <CodeIcon size={14} />
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={applyTableTemplate}
                title="插入表格"
                aria-label="插入表格"
                className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg"
              >
                <TableIcon size={14} />
              </button>

              <span className="mx-1 h-3.5 w-px bg-border" aria-hidden="true" />

              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => runInlineFormat("math")}
                title="插入行内公式 ($...$)"
                aria-label="插入行内公式"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
              >
                <span>$x$</span>
                <span className="font-sans">行内公式</span>
              </button>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={applyBlockFormulaSnippet}
                title="插入行间公式 ($$...$$)"
                aria-label="插入行间公式"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
              >
                <span>$$</span>
                <span className="font-sans">行间公式</span>
              </button>

              <span className="mx-1 h-3.5 w-px bg-border" aria-hidden="true" />

              <div className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setShowLinkPicker((prev) => !prev);
                  }}
                  title="插入笔记或资料引用"
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium transition-colors ${
                    showLinkPicker
                      ? "bg-accent-soft text-accent"
                      : "text-fg-secondary hover:bg-hover hover:text-fg"
                  }`}
                >
                  <LinkIcon size={13} />
                  <span>插入引用</span>
                </button>
                <LinkPickerPopover
                  isOpen={showLinkPicker}
                  notes={notes}
                  currentNoteId={note.id}
                  resources={resources}
                  onSelect={handleInsertNoteLink}
                  onSelectResource={handleInsertResourceLink}
                  onClose={() => setShowLinkPicker(false)}
                />
              </div>
            </div>
          ) : null}
        </div>

        <ScrollProgressBar
          progress={scrollState.progress}
          scrollable={scrollState.scrollable}
          onSeek={handleSeekScroll}
          label="阅读进度"
        />

        {mathContext ? (
          <LatexHintBar
            context={mathContext}
            suggestions={latexSuggestions}
            activeIndex={latexHintIndex}
            showCompletions={showLatexCompletions}
            onActiveIndexChange={setLatexHintIndex}
            onSelectItem={acceptLatexHint}
            onDismissCompletions={() => setLatexCompletionsDismissed(true)}
          />
        ) : null}

        {/* 编辑与预览区域（D7：两态互斥渲染，无分栏） */}
        <div ref={editorPaneRef} className="relative flex min-h-0 flex-1">
          {fileDragOver ? (
            <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-lg border-2 border-dashed border-accent bg-accent-soft/50">
              <span className="rounded-md bg-card px-4 py-2 text-sm font-medium text-accent shadow-sm">
                松开以存入资料库并插入引用
              </span>
            </div>
          ) : null}
          {showEditorPane ? (
            <div className="flex min-h-0 flex-1 flex-col">
              {/* 与预览一致的正文排版及 spellcheck=false
                  由 cmEditorTheme 与 CmEditor 提供；占位文案经 placeholder 扩展注入 */}
              <div className="flex min-h-0 w-full flex-1 flex-col">
                <CmEditor
                  value={content}
                  onChange={setContent}
                  onSelectionChange={handleSelectionChange}
                  onNavigateNote={onNavigateNote}
                  onNavigateResource={onNavigateResource}
                  notesById={notesById}
                  resourcesById={resourcesById}
                  handleRef={editorHandleRef}
                  formatShortcuts={shortcuts}
                  onPasteImage={(file) => {
                    void handlePastedImage(file, file.type);
                    return true;
                  }}
                  onWikiTrigger={handleWikiTrigger}
                  extensions={editorExtensions}
                />
              </div>
            </div>
          ) : null}

          {/* [[ / 【【 触发的引用弹窗：fixed 定位跟随光标，候选按最近修改排序 */}
          {wikiTrigger !== null ? (
            <div
              className="fixed z-40"
              style={{ left: wikiTrigger.caret.left, top: wikiTrigger.caret.top + 6 }}
            >
              <LinkPickerPopover
                isOpen
                notes={wikiSortedNotes}
                currentNoteId={note.id}
                resources={wikiSortedResources}
                onSelect={handleInsertNoteLink}
                onSelectResource={handleInsertResourceLink}
                onClose={() => setWikiTrigger(null)}
              />
            </div>
          ) : null}

          {showPreviewPane ? (
            <div
              ref={previewRef}
              onScroll={() => updateScrollState(previewRef.current)}
              className="scrollable min-h-0 flex-1 overflow-y-auto py-5"
              style={{ scrollbarGutter: "stable" }}
            >
              <div className="mx-auto w-full px-3 lg:px-6" style={{ maxWidth: contentWidth }}>
                <MarkdownPreview
                  content={content}
                  notesById={notesById}
                  onNavigateNote={onNavigateNote}
                  resourcesById={resourcesById}
                  onNavigateResource={onNavigateResource}
                  onUploadResourceImage={handleUploadSingleImage}
                />
              </div>
            </div>
          ) : null}
        </div>
        </div>

        {compactLayout ? (
          inspectorOpen ? <CompactDialog label="笔记信息" variant="card" onDismiss={() => onInspectorOpenChange(false)}>{inspector}</CompactDialog> : null
        ) : (
          <SlidingWorkspacePanel panel="inspector" open={inspectorOpen} floating={inspectorPlacement === "floating"}>{inspector}</SlidingWorkspacePanel>
        )}
      </div>

      <StatusBar
        autoSaveEnabled={autoSaveEnabled}
        status={status}
        saveVersion={note.saveVersion}
        isDirty={isDirty}
        charCount={stats.chars}
        lineCount={stats.lines}
      />

      <ConfirmDialog
        isOpen={showDeleteDialog}
        title="删除这条笔记？"
        description={`「${note.title}」将移入回收站，引用会暂时失效。30 天内可在设置的「数据保护」中恢复。`}
        isLoading={deleteMutation.isPending}
        onClose={() => setShowDeleteDialog(false)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setShowDeleteDialog(false),
          },
          {
            label: "确认删除",
            variant: "danger",
            onClick: handleConfirmDelete,
          },
        ]}
      />

      <FootnoteDialog isOpen={footnoteDraft !== null} onCancel={cancelFootnote} onSave={saveFootnote} />

      {/* 存为模板：名称/标签预填当前态，类型只读（创建后不可更改），正文取编辑器当前正文 */}
      <SaveTemplateDialog
        isOpen={showSaveTemplate}
        source={saveTemplateSource}
        lockKind
        onClose={() => setShowSaveTemplate(false)}
      />
    </div>
  );
}
