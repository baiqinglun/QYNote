import { SlidingWorkspacePanel } from "./SlidingWorkspacePanel";
import { createPortal } from "react-dom";
import { CompactDialog } from "./CompactDialog";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useId,
  useState,
  type CSSProperties,
} from "react";
import { useDeleteNote, useSaveNote, useScrollProgress, useTags, useTagStyle } from "../hooks";
import { api } from "../lib/api";
import { KIND_LABELS, RESOURCE_CATEGORY_LABELS, STATUS_LABELS } from "../lib/constants";
import {
  areStringArraysEqual,
  formatFullLocalTime,
  normalizeTags,
  parseTags,
} from "../lib/format";
import {
  coerceCellValue,
  createEmptyRow,
  createTableId,
  getColumnTypeLabel,
  getDefaultColumnWidth,
  isSafeExternalUrl,
  parseResourceRelationId,
  parseTableDocument,
  pickNextOptionColor,
  serializeTableDocument,
  TABLE_COLUMN_TYPE_OPTIONS,
  toResourceRelationId,
  type TableCellValue,
  type TableColumn,
  type TableColumnType,
  type TableDocument,
  type TableRow,
  type TableSelectOption,
} from "../lib/tableDoc";
import { getTagPillAppearance, TAG_COLOR_OPTIONS } from "../lib/tagStyle";
import type { NoteKind, NoteStatus, NoteSummary, ResourceItem } from "../lib/types";
import { AppError } from "../lib/types";
import { importExcel } from "../lib/excelImport";
import { ConfirmDialog } from "./ConfirmDialog";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  ArrowUpDownIcon,
  CalendarIcon,
  CardIcon,
  CheckIcon,
  CheckSquareIcon,
  ChevronDownIcon,
  CopyIcon,
  DocumentIcon,
  DraftIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  FileIcon,
  HashIcon,
  HistoryIcon,
  ImageIcon,
  LinkIcon,
  ListIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PlusIcon,
  SearchIcon,
  SpinnerIcon,
  TableIcon,
  TagIcon,
  TrashIcon,
  TypeIcon,
  XIcon,
} from "./Icons";
import type { NoteEditorProps } from "./NoteEditor";
import { getPendingRestore, useAutoSave, useAutoSaveEnabled } from "../hooks/useAutoSave";
import { matchesShortcut } from "../hooks/useShortcuts";
import { NoteInspectorPanel } from "./NoteInspectorPanel";
import { SaveTemplateDialog } from "./SaveTemplateDialog";
import { ScrollProgressBar } from "./ScrollProgressBar";
import { StatusBar } from "./StatusBar";
import { TableFilters } from "./TableFilters";
import { TableRowDialog } from "./TableRowDialog";
import { matchesTableFilter } from "../lib/tableFilters";
import type { TableFilterRule, TableSavedFilter } from "../lib/tableDoc";

interface AnchorBox {
  left: number;
  top: number;
  bottom: number;
  right: number;
}

/** Measure the input's value using its rendered font instead of its element scroll width. */
function inputTextIsClipped(input: HTMLInputElement): boolean {
  if (!input.value) return false;
  const style = window.getComputedStyle(input);
  const mirror = document.createElement("span");
  mirror.textContent = input.value;
  Object.assign(mirror.style, {
    position: "fixed", visibility: "hidden", whiteSpace: "pre", font: style.font,
    letterSpacing: style.letterSpacing, textTransform: style.textTransform,
  });
  document.body.appendChild(mirror);
  const textWidth = mirror.getBoundingClientRect().width;
  mirror.remove();
  return textWidth > input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
}

type ActivePopover =
  | { kind: "column"; columnId: string; anchor: AnchorBox }
  | { kind: "addColumn"; anchor: AnchorBox }
  | { kind: "columns"; anchor: AnchorBox }
  | { kind: "cell"; rowId: string; columnId: string; anchor: AnchorBox }
  | {
      kind: "contextMenu";
      rowId: string | null;
      columnId: string | null;
      anchor: AnchorBox;
    }
  | null;

interface SortConfig {
  columnId: string;
  direction: "asc" | "desc";
}

function getColumnIcon(type: TableColumnType, size = 13): JSX.Element {
  switch (type) {
    case "text":
      return <TypeIcon size={size} className="shrink-0 text-fg-muted" />;
    case "number":
      return <HashIcon size={size} className="shrink-0 text-fg-muted" />;
    case "select":
      return <ChevronDownIcon size={size} className="shrink-0 text-fg-muted" />;
    case "multiSelect":
      return <ListIcon size={size} className="shrink-0 text-fg-muted" />;
    case "tags":
      return <TagIcon size={size} className="shrink-0 text-fg-muted" />;
    case "checkbox":
      return <CheckSquareIcon size={size} className="shrink-0 text-fg-muted" />;
    case "date":
      return <CalendarIcon size={size} className="shrink-0 text-fg-muted" />;
    case "url":
      return <ExternalLinkIcon size={size} className="shrink-0 text-fg-muted" />;
    case "relation":
      return <LinkIcon size={size} className="shrink-0 text-fg-muted" />;
  }
}

function getNoteKindIcon(kind: NoteKind, size = 12): JSX.Element {
  switch (kind) {
    case "card":
      return <CardIcon size={size} className="shrink-0 text-card" />;
    case "long":
      return <DocumentIcon size={size} className="shrink-0 text-long" />;
    case "table":
      return <TableIcon size={size} className="shrink-0 text-table" />;
  }
}

function readAnchorBox(el: HTMLElement): AnchorBox {
  const rect = el.getBoundingClientRect();
  return {
    left: rect.left,
    top: rect.top,
    bottom: rect.bottom,
    right: rect.right,
  };
}

function readPointAnchor(clientX: number, clientY: number): AnchorBox {
  return {
    left: clientX,
    top: clientY,
    right: clientX,
    bottom: clientY,
  };
}

function computePopoverPosition(
  anchor: AnchorBox,
  width: number,
  maxHeight: number,
): CSSProperties {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const left = Math.max(12, Math.min(anchor.left, vw - width - 12));
  const preferBelow = anchor.bottom + 6 + maxHeight <= vh - 12;
  const top = preferBelow
    ? anchor.bottom + 6
    : Math.max(12, anchor.top - maxHeight - 6);
  return {
    position: "fixed",
    left,
    top,
    width,
    maxHeight,
    zIndex: 60,
  };
}

/** 类 Notion 结构化表格编辑器：支持多列类型、选项配色、关联现有笔记及正反链索引。 */
export function TableEditor({
  note,
  notes,
  notesById,
  resources,
  resourcesById,
  status,
  onStatus,
  changeSummary,
  onChangeSummaryChange,
  compactLayout,
  inspectorOpen,
  onInspectorOpenChange,
  inspectorPlacement,
  onInspectorPlacementChange,
  inspectorTab,
  onInspectorTabChange,
  isFocusMode,
  onToggleFocusMode,
  onNavigateNote,
  onNavigateResource,
  onBackToOverview,
  onDirtyChange,
  saveHandleRef,
  onDeleted,
}: NoteEditorProps): JSX.Element {
  const autoSaveEnabled = useAutoSaveEnabled();
  // 恢复会话只读取一次：若从本地草稿恢复，首屏即为草稿内容且视为未保存。
  const restored = getPendingRestore(note.id);
  const [title, setTitle] = useState(restored?.title ?? note.title);
  const [noteStatus, setNoteStatus] = useState<NoteStatus>(restored?.status ?? note.status);
  const [tags, setTags] = useState<string[]>(restored?.tags ?? note.tags);
  const [properties, setProperties] = useState(restored?.properties ?? note.properties ?? []);
  const [tagDraft, setTagDraft] = useState("");
  const [doc, setDoc] = useState<TableDocument>(() => parseTableDocument(restored?.content ?? note.content));
  const [savingMode, setSavingMode] = useState<"plain" | "version" | null>(null);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [showSaveTemplate, setShowSaveTemplate] = useState(false);
  const [editingRowId, setEditingRowId] = useState<string | null>(null);
  const [cellTooltip, setCellTooltip] = useState<{ text: string; left: number; top?: number; bottom?: number } | null>(null);
  const tooltipTimerRef = useRef<number | null>(null);
  const tooltipCloseRef = useRef<number | null>(null);
  const hideCellTooltip = useCallback(() => {
    if (tooltipTimerRef.current !== null) window.clearTimeout(tooltipTimerRef.current);
    if (tooltipCloseRef.current !== null) window.clearTimeout(tooltipCloseRef.current);
    tooltipTimerRef.current = null;
    tooltipCloseRef.current = null;
    setCellTooltip(null);
  }, []);
  useEffect(() => () => {
    if (tooltipTimerRef.current !== null) window.clearTimeout(tooltipTimerRef.current);
    if (tooltipCloseRef.current !== null) window.clearTimeout(tooltipCloseRef.current);
  }, []);
  const showCellTooltip = (input: HTMLInputElement) => {
    hideCellTooltip();
    if (!inputTextIsClipped(input)) return;
    tooltipTimerRef.current = window.setTimeout(() => {
      if (!input.isConnected || !inputTextIsClipped(input)) return;
      const rect = input.getBoundingClientRect();
      const width = Math.min(420, window.innerWidth - 24);
      setCellTooltip({
        text: input.value,
        left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
        ...(window.innerHeight - rect.bottom >= 160
          ? { top: rect.bottom }
          : { bottom: window.innerHeight - rect.top }),
      });
      tooltipTimerRef.current = null;
    }, 500);
  };
  const leaveCellTooltip = () => {
    if (tooltipTimerRef.current !== null) window.clearTimeout(tooltipTimerRef.current);
    tooltipTimerRef.current = null;
    tooltipCloseRef.current = window.setTimeout(hideCellTooltip, 150);
  };
  const [pendingExcel, setPendingExcel] = useState<{ noteId: string; name: string; doc: TableDocument } | null>(null);
  const [importingExcel, setImportingExcel] = useState(false);
  const excelInputRef = useRef<HTMLInputElement>(null);
  const activeNoteIdRef = useRef(note.id);
  activeNoteIdRef.current = note.id;

  const handleExcelFile = async (file: File) => {
    const noteId = note.id;
    setImportingExcel(true);
    try {
      const imported = await importExcel(await file.arrayBuffer());
      if (activeNoteIdRef.current === noteId) setPendingExcel({ noteId, name: file.name, doc: imported });
    } catch (error) {
      if (activeNoteIdRef.current === noteId) {
        onStatus({ level: "error", text: `Excel 导入失败：${error instanceof Error ? error.message : "无法读取文件"}` });
      }
    } finally {
      setImportingExcel(false);
    }
  };

  const saveTemplateSource = useMemo(
    () =>
      showSaveTemplate
        ? {
            name: title,
            kind: "table" as const,
            tags,
            content: serializeTableDocument(doc),
          }
        : null,
    [showSaveTemplate, title, tags, doc],
  );

  const [rowFilter, setRowFilter] = useState("");
  const [activeFilterRules, setActiveFilterRules] = useState<TableFilterRule[]>([]);
  const applyFilterRules = useCallback((rules: TableFilterRule[]) => setActiveFilterRules(rules), []);
  const saveTableFilter = useCallback((filter: TableSavedFilter) => setDoc((prev) => ({
    ...prev,
    filters: (prev.filters ?? []).some((item) => item.id === filter.id)
      ? (prev.filters ?? []).map((item) => item.id === filter.id ? filter : item)
      : [...(prev.filters ?? []), filter],
  })), []);
  const deleteTableFilter = useCallback((id: string) => setDoc((prev) => ({ ...prev, filters: (prev.filters ?? []).filter((item) => item.id !== id) })), []);
  const [debouncedRowFilter, setDebouncedRowFilter] = useState("");
  const [isFilterComposing, setIsFilterComposing] = useState(false);
  useEffect(() => {
    if (rowFilter.trim() === "") {
      setDebouncedRowFilter("");
      return;
    }
    if (isFilterComposing) return;
    const timer = window.setTimeout(() => setDebouncedRowFilter(rowFilter), 300);
    return () => window.clearTimeout(timer);
  }, [rowFilter, isFilterComposing]);
  const [sortConfig, setSortConfig] = useState<SortConfig | null>(null);
  const [popover, setPopover] = useState<ActivePopover>(null);
  const [cellSearch, setCellSearch] = useState("");
  const [relationScope, setRelationScope] = useState<"all" | "notes" | "resources">("all");
  const [newOptionDraft, setNewOptionDraft] = useState("");
  const [newColName, setNewColName] = useState("");
  const [newColType, setNewColType] = useState<TableColumnType>("text");
  const [resizingColId, setResizingColId] = useState<string | null>(null);
  const [draggingColId, setDraggingColId] = useState<string | null>(null);
  const [colDropTarget, setColDropTarget] = useState<{
    columnId: string;
    side: "left" | "right";
  } | null>(null);

  const tableScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = tableScrollRef.current;
    if (!element) return;
    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || element.scrollWidth <= element.clientWidth) return;
      event.preventDefault();
      const delta = event.deltaY || event.deltaX;
      const multiplier = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientWidth : 1;
      element.scrollLeft += delta * multiplier;
    };
    element.addEventListener("wheel", handleWheel, { passive: false });
    return () => element.removeEventListener("wheel", handleWheel);
  }, []);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [contextPosition, setContextPosition] = useState<{ anchor: AnchorBox; top: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    if (popover?.kind !== "contextMenu" || popover.rowId === null) return;
    const element = popoverRef.current;
    if (!element) return;
    const position = () => {
      const maxHeight = Math.max(0, Math.min(420, window.innerHeight - 24));
      const height = Math.min(element.scrollHeight + element.offsetHeight - element.clientHeight, maxHeight);
      const rowCenter = (popover.anchor.top + popover.anchor.bottom) / 2;
      setContextPosition({ anchor: popover.anchor, top: Math.max(12, Math.min(rowCenter - height / 2, window.innerHeight - height - 12)), maxHeight });
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [popover]);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const saveMutation = useSaveNote();

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);
  const deleteMutation = useDeleteNote();
  const tagsQuery = useTags();
  const { prefs: tagStylePrefs, getTagPillProps } = useTagStyle();

  const sharedTags = useMemo(() => {
    const merged: string[] = [];
    const seen = new Set<string>();
    const pushTag = (raw: string) => {
      const clean = raw.trim().replace(/^#+/, "").trim();
      if (clean !== "" && !seen.has(clean)) {
        seen.add(clean);
        merged.push(clean);
      }
    };
    for (const tag of tagsQuery.data ?? []) {
      pushTag(tag);
    }
    for (const tag of normalizeTags([...tags, ...parseTags(tagDraft)])) {
      pushTag(tag);
    }
    for (const col of doc.columns) {
      if (col.type !== "tags") {
        continue;
      }
      for (const row of doc.rows) {
        const val = row.cells[col.id];
        if (Array.isArray(val)) {
          for (const entry of val) {
            if (typeof entry === "string") {
              pushTag(entry);
            }
          }
        }
      }
    }
    return merged;
  }, [tagsQuery.data, tags, tagDraft, doc.columns, doc.rows]);

  const normalizedInitialContent = useMemo(
    () => serializeTableDocument(parseTableDocument(note.content)),
    [note.content],
  );
  const serializedDoc = useMemo(() => serializeTableDocument(doc), [doc]);

  const mergedTags = useMemo(
    () => normalizeTags([...tags, ...parseTags(tagDraft)]),
    [tags, tagDraft],
  );

  const isDirty = useMemo(() => {
    return (
      title !== note.title ||
      noteStatus !== note.status ||
      serializedDoc !== normalizedInitialContent ||
      !areStringArraysEqual(mergedTags, note.tags) ||
      JSON.stringify(properties) !== JSON.stringify(note.properties ?? [])
    );
  }, [title, noteStatus, serializedDoc, normalizedInitialContent, mergedTags, properties, note]);

  const baseRevision = useRef(note.revision);
  const previousNoteRef = useRef(note);
  useEffect(() => {
    const previous = previousNoteRef.current;
    previousNoteRef.current = note;
    if (previous === note) return;
    const wasClean = title === previous.title && noteStatus === previous.status &&
      serializedDoc === serializeTableDocument(parseTableDocument(previous.content)) &&
      areStringArraysEqual(mergedTags, previous.tags) &&
      JSON.stringify(properties) === JSON.stringify(previous.properties ?? []);
    if (wasClean || !isDirty) {
      baseRevision.current = note.revision;
      setTitle(note.title);
      setNoteStatus(note.status);
      setDoc(parseTableDocument(note.content));
      setTags(note.tags);
      setProperties(note.properties ?? []);
    }
  }, [note, title, noteStatus, serializedDoc, mergedTags, properties]);

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    if (!popover) {
      setRelationScope("all");
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        popoverRef.current &&
        !popoverRef.current.contains(target)
      ) {
        setPopover(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPopover(null);
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [popover]);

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
          kind: "table",
          status: noteStatus,
          content: serializedDoc,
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
            text: `版本冲突：库中已更新到 v${error.currentVersion ?? "?"}。当前表格草稿已保留，请复制内容后查看最新版本。`,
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
      saveMutation,
      title,
      tags,
      tagDraft,
      properties,
      note.id,
      note.saveVersion,
      noteStatus,
      serializedDoc,
      changeSummary,
      onChangeSummaryChange,
      onStatus,
    ],
  );

  const handleRestoreVersion = useCallback(async (version: number) => {
    const snapshot = await api.getNoteSnapshot(note.id, version);
    setTitle(snapshot.title);
    setTags(snapshot.tags);
    setProperties(snapshot.properties ?? []);
    setDoc(parseTableDocument(snapshot.content));
    setTagDraft("");
    onStatus({ level: "ok", text: `已载入 v${version} 的内容，保存后写入当前表格` });
  }, [note.id, onStatus]);

  const handleSave = useAutoSave(note, isDirty, {
    title, status: noteStatus, content: serializedDoc, tags: mergedTags, properties,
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

  const getOptionPill = useCallback(
    (option: TableSelectOption, labelText?: string) => {
      return getTagPillAppearance(labelText ?? option.label, {
        colorMode: "single",
        singleColor: option.color,
        intensity: tagStylePrefs.intensity,
      });
    },
    [tagStylePrefs.intensity],
  );

  const updateCell = useCallback(
    (rowId: string, columnId: string, value: TableCellValue) => {
      setDoc((prev) => ({
        ...prev,
        rows: prev.rows.map((row) =>
          row.id === rowId
            ? { ...row, cells: { ...row.cells, [columnId]: value } }
            : row,
        ),
      }));
    },
    [],
  );

  const handleAddRow = () => {
    const newRow = createEmptyRow(doc.columns);
    setDoc((prev) => ({
      ...prev,
      rows: [...prev.rows, newRow],
    }));
  };

  const handleDeleteRow = (rowId: string) => {
    setDoc((prev) => ({
      ...prev,
      rows: prev.rows.filter((r) => r.id !== rowId),
    }));
    setPopover(null);
  };

  const handleInsertRowRelative = (
    targetRowId: string,
    position: "above" | "below",
  ) => {
    setDoc((prev) => {
      const idx = prev.rows.findIndex((r) => r.id === targetRowId);
      const newRow = createEmptyRow(prev.columns);
      if (idx < 0) {
        return { ...prev, rows: [...prev.rows, newRow] };
      }
      const insertIdx = position === "above" ? idx : idx + 1;
      const nextRows = [...prev.rows];
      nextRows.splice(insertIdx, 0, newRow);
      return { ...prev, rows: nextRows };
    });
    setPopover(null);
  };

  const handleDuplicateRow = (targetRowId: string) => {
    setDoc((prev) => {
      const idx = prev.rows.findIndex((r) => r.id === targetRowId);
      if (idx < 0) {
        return prev;
      }
      const source = prev.rows[idx];
      if (!source) {
        return prev;
      }
      const clonedCells: Record<string, TableCellValue> = {};
      for (const [key, val] of Object.entries(source.cells)) {
        clonedCells[key] = Array.isArray(val) ? [...val] : val;
      }
      const copyRow: TableRow = {
        id: createTableId("row"),
        cells: clonedCells,
      };
      const nextRows = [...prev.rows];
      nextRows.splice(idx + 1, 0, copyRow);
      return { ...prev, rows: nextRows };
    });
    setPopover(null);
  };

  const handleMoveRow = (rowId: string, direction: -1 | 1) => {
    setDoc((prev) => {
      const idx = prev.rows.findIndex((r) => r.id === rowId);
      const targetIdx = idx + direction;
      if (idx < 0 || targetIdx < 0 || targetIdx >= prev.rows.length) {
        return prev;
      }
      const nextRows = [...prev.rows];
      const current = nextRows[idx];
      const swap = nextRows[targetIdx];
      if (!current || !swap) {
        return prev;
      }
      nextRows[idx] = swap;
      nextRows[targetIdx] = current;
      return { ...prev, rows: nextRows };
    });
    setPopover(null);
  };

  const handleInsertColumnRelative = (
    targetColId: string,
    position: "left" | "right",
  ) => {
    const id = createTableId("col");
    const newCol: TableColumn = {
      id,
      name: "新列",
      type: "text",
      width: getDefaultColumnWidth("text"),
    };
    setDoc((prev) => {
      const idx = prev.columns.findIndex((c) => c.id === targetColId);
      const insertIdx =
        idx < 0 ? prev.columns.length : position === "left" ? idx : idx + 1;
      const nextCols = [...prev.columns];
      nextCols.splice(insertIdx, 0, newCol);
      return {
        ...prev,
        columns: nextCols,
        rows: prev.rows.map((row) => ({
          ...row,
          cells: { ...row.cells, [id]: "" },
        })),
      };
    });
    setPopover(null);
  };

  const handleAddColumn = () => {
    const trimmed = newColName.trim() || getColumnTypeLabel(newColType);
    const id = createTableId("col");
    const defaultOptions: TableSelectOption[] | undefined =
      newColType === "select" ? [] : newColType === "multiSelect"
        ? [
            { id: createTableId("opt"), label: "选项 1", color: "sky" },
            { id: createTableId("opt"), label: "选项 2", color: "emerald" },
          ]
        : undefined;
    const column: TableColumn = {
      id,
      name: trimmed,
      type: newColType,
      width: getDefaultColumnWidth(newColType),
      options: defaultOptions,
    };
    const defaultCell: TableCellValue =
      newColType === "checkbox"
        ? false
        : newColType === "multiSelect" || newColType === "relation"
          ? []
          : newColType === "number"
            ? null
            : "";

    setDoc((prev) => ({
      ...prev,
      columns: [...prev.columns, column],
      rows: prev.rows.map((row) => ({
        ...row,
        cells: { ...row.cells, [id]: defaultCell },
      })),
    }));
    setNewColName("");
    setNewColType("text");
    setPopover(null);
  };

  const handleRenameColumn = (columnId: string, name: string) => {
    setDoc((prev) => ({
      ...prev,
      columns: prev.columns.map((col) =>
        col.id === columnId ? { ...col, name } : col,
      ),
    }));
  };

  const handleChangeColumnType = (columnId: string, nextType: TableColumnType) => {
    setDoc((prev) => ({
      ...prev,
      columns: prev.columns.map((col) => {
        if (col.id !== columnId) {
          return col;
        }
        const nextOptions: TableSelectOption[] | undefined =
          nextType === "select" || nextType === "multiSelect"
            ? col.options && col.options.length > 0
              ? col.options
              : nextType === "select" ? [] : [
                  { id: createTableId("opt"), label: "选项 1", color: "sky" },
                  { id: createTableId("opt"), label: "选项 2", color: "emerald" },
                ]
            : undefined;
        return {
          ...col,
          type: nextType,
          width: getDefaultColumnWidth(nextType),
          options: nextOptions,
        };
      }),
      rows: prev.rows.map((row) => {
        const col = prev.columns.find((c) => c.id === columnId);
        const options = col?.options ?? [];
        const coerced = coerceCellValue(row.cells[columnId], nextType, options);
        return {
          ...row,
          cells: { ...row.cells, [columnId]: coerced },
        };
      }),
    }));
    if (sortConfig?.columnId === columnId) {
      setSortConfig(null);
    }
  };

  const handleMoveColumn = (
    columnId: string,
    direction: -1 | 1,
    closePopover = true,
  ) => {
    setDoc((prev) => {
      const idx = prev.columns.findIndex((c) => c.id === columnId);
      const targetIdx = idx + direction;
      if (idx < 0 || targetIdx < 0 || targetIdx >= prev.columns.length) {
        return prev;
      }
      const nextCols = [...prev.columns];
      const current = nextCols[idx];
      const swap = nextCols[targetIdx];
      if (!current || !swap) {
        return prev;
      }
      nextCols[idx] = swap;
      nextCols[targetIdx] = current;
      return { ...prev, columns: nextCols };
    });
    if (closePopover) {
      setPopover(null);
    }
  };

  const handleDeleteColumn = (columnId: string) => {
    if (doc.columns.length <= 1) {
      return;
    }
    setDoc((prev) => {
      const remaining = prev.columns.filter((c) => c.id !== columnId);
      const normalizedCols =
        remaining.length > 0 && remaining.every((c) => c.hidden) && remaining[0]
          ? [{ ...remaining[0], hidden: undefined }, ...remaining.slice(1)]
          : remaining;
      return {
        ...prev,
        columns: normalizedCols,
        rows: prev.rows.map((row) => {
          const nextCells = { ...row.cells };
          delete nextCells[columnId];
          return { ...row, cells: nextCells };
        }),
      };
    });
    if (sortConfig?.columnId === columnId) {
      setSortConfig(null);
    }
    setPopover(null);
  };

  const handleToggleColumnHidden = (columnId: string) => {
    setDoc((prev) => {
      const target = prev.columns.find((c) => c.id === columnId);
      if (!target) {
        return prev;
      }
      const visibleCount = prev.columns.filter((c) => !c.hidden).length;
      if (!target.hidden && visibleCount <= 1) {
        return prev;
      }
      return {
        ...prev,
        columns: prev.columns.map((c) =>
          c.id === columnId ? { ...c, hidden: c.hidden ? undefined : true } : c,
        ),
      };
    });
  };

  const handleShowAllColumns = () => {
    setDoc((prev) => ({
      ...prev,
      columns: prev.columns.map((c) =>
        c.hidden ? { ...c, hidden: undefined } : c,
      ),
    }));
  };

  const handleResetColumnWidth = (columnId: string) => {
    setDoc((prev) => ({
      ...prev,
      columns: prev.columns.map((c) =>
        c.id === columnId ? { ...c, width: getDefaultColumnWidth(c.type) } : c,
      ),
    }));
  };

  const handleReorderColumn = (
    sourceColId: string,
    targetColId: string,
    side: "left" | "right",
  ) => {
    if (sourceColId === targetColId) {
      return;
    }
    setDoc((prev) => {
      const fromIdx = prev.columns.findIndex((c) => c.id === sourceColId);
      if (fromIdx < 0) {
        return prev;
      }
      const moving = prev.columns[fromIdx];
      if (!moving) {
        return prev;
      }
      const without = prev.columns.filter((c) => c.id !== sourceColId);
      const targetIdx = without.findIndex((c) => c.id === targetColId);
      if (targetIdx < 0) {
        return prev;
      }
      const insertIdx = side === "left" ? targetIdx : targetIdx + 1;
      without.splice(insertIdx, 0, moving);
      return { ...prev, columns: without };
    });
  };

  const startColumnResize = (
    event: React.PointerEvent<HTMLDivElement>,
    col: TableColumn,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    resizeCleanupRef.current?.();

    const startX = event.clientX;
    const startWidth = col.width ?? getDefaultColumnWidth(col.type);
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    setResizingColId(col.id);

    const onPointerMove = (moveEvent: PointerEvent) => {
      const nextWidth = Math.min(
        640,
        Math.max(72, Math.round(startWidth + (moveEvent.clientX - startX))),
      );
      setDoc((prev) => ({
        ...prev,
        columns: prev.columns.map((c) =>
          c.id === col.id ? { ...c, width: nextWidth } : c,
        ),
      }));
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      setResizingColId(null);
      resizeCleanupRef.current = null;
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  const handleAddOption = (
    columnId: string,
    rawLabel: string,
    assignToRowId?: string,
  ) => {
    const label = rawLabel.trim();
    if (label === "") {
      return;
    }
    const col = doc.columns.find((c) => c.id === columnId);
    if (!col) {
      return;
    }
    const existing = col.options ?? [];
    const duplicate = existing.find((o) => o.label === label);
    const option =
      duplicate ??
      ({
        id: createTableId("opt"),
        label,
        color: pickNextOptionColor(existing.length),
      } satisfies TableSelectOption);

    setDoc((prev) => ({
      ...prev,
      columns: prev.columns.map((c) => {
        if (c.id !== columnId || duplicate) {
          return c;
        }
        return { ...c, options: [...(c.options ?? []), option] };
      }),
      rows: assignToRowId
        ? prev.rows.map((row) => {
            if (row.id !== assignToRowId) {
              return row;
            }
            if (col.type === "select") {
              return { ...row, cells: { ...row.cells, [columnId]: option.id } };
            }
            const cur = Array.isArray(row.cells[columnId])
              ? (row.cells[columnId] as string[])
              : [];
            if (cur.includes(option.id)) {
              return row;
            }
            return {
              ...row,
              cells: { ...row.cells, [columnId]: [...cur, option.id] },
            };
          })
        : prev.rows,
    }));
  };

  const handleDeleteOption = (columnId: string, optionId: string) => {
    setDoc((prev) => ({
      ...prev,
      columns: prev.columns.map((c) =>
        c.id === columnId
          ? { ...c, options: (c.options ?? []).filter((o) => o.id !== optionId) }
          : c,
      ),
      rows: prev.rows.map((row) => {
        const val = row.cells[columnId];
        if (val === optionId) {
          return { ...row, cells: { ...row.cells, [columnId]: "" } };
        }
        if (Array.isArray(val) && val.includes(optionId)) {
          return {
            ...row,
            cells: {
              ...row.cells,
              [columnId]: val.filter((id) => id !== optionId),
            },
          };
        }
        return row;
      }),
    }));
  };

  const handleUpdateOptionColor = (
    columnId: string,
    optionId: string,
    color: TableSelectOption["color"],
  ) => {
    setDoc((prev) => ({
      ...prev,
      columns: prev.columns.map((c) =>
        c.id === columnId
          ? {
              ...c,
              options: (c.options ?? []).map((o) =>
                o.id === optionId ? { ...o, color } : o,
              ),
            }
          : c,
      ),
    }));
  };

  const handleRenameOption = (columnId: string, optionId: string, label: string) => {
    setDoc((prev) => ({
      ...prev,
      columns: prev.columns.map((col) => col.id === columnId ? {
        ...col,
        options: (col.options ?? []).map((opt) => opt.id === optionId ? { ...opt, label } : opt),
      } : col),
    }));
  };

  const getCellSearchText = useCallback(
    (row: TableRow, col: TableColumn): string => {
      const value = row.cells[col.id];
      if (value === undefined || value === null) {
        return "";
      }
      if (col.type === "checkbox") {
        return value === true ? "是 true 已完成" : "";
      }
      if (col.type === "select" && typeof value === "string") {
        return col.options?.find((o) => o.id === value)?.label ?? value;
      }
      if (col.type === "multiSelect" && Array.isArray(value)) {
        return value
          .map((id) => col.options?.find((o) => o.id === id)?.label ?? id)
          .join(" ");
      }
      if (col.type === "tags" && Array.isArray(value)) {
        return value.join(" ");
      }
      if (col.type === "relation" && Array.isArray(value)) {
        return value
          .map((id) => {
            const resId = parseResourceRelationId(id);
            if (resId !== null) {
              return resourcesById.get(resId)?.name ?? "";
            }
            return notesById.get(id)?.title ?? "";
          })
          .filter(Boolean)
          .join(" ");
      }
      return String(value);
    },
    [notesById, resourcesById],
  );

  const displayedRows = useMemo(() => {
    const keyword = (rowFilter.trim() === "" ? "" : debouncedRowFilter).trim().toLowerCase();
    const filtered = doc.rows.filter((row) =>
      matchesTableFilter(row, doc.columns, activeFilterRules, getCellSearchText) &&
      (keyword === "" || doc.columns.some((col) => getCellSearchText(row, col).toLowerCase().includes(keyword))),
    );

    if (!sortConfig) {
      return filtered;
    }
    const sortCol = doc.columns.find((c) => c.id === sortConfig.columnId);
    if (!sortCol) {
      return filtered;
    }
    const factor = sortConfig.direction === "asc" ? 1 : -1;
    const sorted = [...filtered];
    sorted.sort((a, b) => {
      const va = a.cells[sortCol.id];
      const vb = b.cells[sortCol.id];
      if (sortCol.type === "number") {
        const na = typeof va === "number" ? va : Number.NEGATIVE_INFINITY;
        const nb = typeof vb === "number" ? vb : Number.NEGATIVE_INFINITY;
        return (na - nb) * factor;
      }
      if (sortCol.type === "checkbox") {
        const ba = va === true ? 1 : 0;
        const bb = vb === true ? 1 : 0;
        return (ba - bb) * factor;
      }
      const sa = getCellSearchText(a, sortCol);
      const sb = getCellSearchText(b, sortCol);
      return sa.localeCompare(sb, "zh-Hans-CN") * factor;
    });
    return sorted;
  }, [doc.rows, doc.columns, activeFilterRules, debouncedRowFilter, rowFilter.trim() === "", sortConfig, getCellSearchText]);

  const canReorderRows = rowFilter.trim() === "" && activeFilterRules.length === 0 && sortConfig === null;

  const tableScroll = useScrollProgress(
    tableScrollRef,
    `${displayedRows.length}:${doc.columns.length}:${inspectorOpen}`,
  );

  const linkableNotes = useMemo(() => {
    const keyword = cellSearch.trim().toLowerCase();
    return notes
      .filter((candidate) => candidate.id !== note.id)
      .filter((candidate) =>
        keyword === "" ? true : candidate.title.toLowerCase().includes(keyword),
      );
  }, [notes, note.id, cellSearch]);

  const linkableResources = useMemo(() => {
    const keyword = cellSearch.trim().toLowerCase();
    return resources.filter((res) => {
      if (keyword === "") {
        return true;
      }
      return (
        res.name.toLowerCase().includes(keyword) ||
        res.extension.toLowerCase().includes(keyword) ||
        res.description.toLowerCase().includes(keyword) ||
        res.tags.some((tag) => tag.toLowerCase().includes(keyword))
      );
    });
  }, [resources, cellSearch]);

  const activeColumn =
    popover?.kind === "column"
      ? doc.columns.find((c) => c.id === popover.columnId) ?? null
      : null;
  const activeCellColumn =
    popover?.kind === "cell"
      ? doc.columns.find((c) => c.id === popover.columnId) ?? null
      : null;
  const activeCellRow =
    popover?.kind === "cell"
      ? doc.rows.find((r) => r.id === popover.rowId) ?? null
      : null;

  const contextRowId = popover?.kind === "contextMenu" ? popover.rowId : null;
  const contextColumnId = popover?.kind === "contextMenu" ? popover.columnId : null;
  const contextRowIndex =
    contextRowId !== null ? doc.rows.findIndex((r) => r.id === contextRowId) : -1;
  const contextColumn =
    contextColumnId !== null
      ? doc.columns.find((c) => c.id === contextColumnId) ?? null
      : null;
  const contextColIndex =
    contextColumnId !== null
      ? doc.columns.findIndex((c) => c.id === contextColumnId)
      : -1;

  const openContextMenu = (
    event: React.MouseEvent<HTMLElement>,
    rowId: string | null,
    columnId: string | null,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const rowRect = rowId !== null ? event.currentTarget.closest("tr")?.getBoundingClientRect() : undefined;
    const anchor = readPointAnchor(event.clientX, event.clientY);
    setPopover({
      kind: "contextMenu",
      rowId,
      columnId,
      anchor: rowRect ? { ...anchor, top: rowRect.top, bottom: rowRect.bottom } : anchor,
    });
  };

  const openCellPopover = (
    event: React.MouseEvent<HTMLElement>,
    rowId: string,
    columnId: string,
  ) => {
    setCellSearch("");
    setNewOptionDraft("");
    setPopover({
      kind: "cell",
      rowId,
      columnId,
      anchor: readAnchorBox(event.currentTarget),
    });
  };

  const archiveAction = (
    <button
      type="button"
      onClick={() =>
        setNoteStatus((prev) => (prev === "draft" ? "archived" : "draft"))
      }
      title="点击切换草稿 / 已归档"
      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors ${
        noteStatus === "archived"
          ? "border-border bg-subtle text-fg-secondary"
          : "border-warning/30 bg-warning-soft text-warning"
      }`}
    >
      {noteStatus === "archived" ? (
        <ArchiveIcon size={12} />
      ) : (
        <DraftIcon size={12} />
      )}
      <span>{STATUS_LABELS[noteStatus]}</span>
    </button>
  );

  const inspectorId = useId();
  const inspectorToggleRef = useRef<HTMLButtonElement>(null);
  const inspector = (
    <NoteInspectorPanel
      id={inspectorId}
      desktop={compactLayout ? undefined : {
        label: "表格信息",
        placement: inspectorPlacement,
        onPlacementChange: onInspectorPlacementChange,
        onClose: () => {
          inspectorToggleRef.current?.focus();
          onInspectorOpenChange(false);
        },
      }}
      properties={properties} setProperties={setProperties} tags={tags} setTags={setTags} tagDraft={tagDraft} setTagDraft={setTagDraft}
      noteId={note.id}
      headings={[]}
      activeTab={inspectorTab}
      onTabChange={onInspectorTabChange}
      changeSummary={changeSummary}
      onChangeSummaryChange={onChangeSummaryChange}
      onJumpHeading={() => {}}
      onNavigateNote={(id) => {
        if (compactLayout) onInspectorOpenChange(false);
        onNavigateNote(id);
      }}
      onNavigateResource={(id) => {
        if (compactLayout) onInspectorOpenChange(false);
        onNavigateResource(id);
      }}
      onOpenLinkPicker={() => {}}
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
        }
      }}
    >
      {/* 顶栏 */}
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
            className="note-editor-back inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <ArrowLeftIcon size={14} />
            <span className="hidden sm:inline">网格</span>
          </button>

          <span className="h-4 w-px bg-border" aria-hidden="true" />

          <span className="inline-flex items-center gap-1 rounded-md border border-border bg-table-soft px-2 py-0.5 text-xs font-medium text-table">
            <TableIcon size={13} />
            <span>{KIND_LABELS.table}</span>
          </span>

          {archiveAction}
        </div>

        <div className="note-editor-actions ml-auto flex min-w-0 items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => void handleSave(false)}
            disabled={saveMutation.isPending}
            title="保存当前修改，不更替版本"
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
              isDirty
                ? "bg-accent text-accent-fg shadow-sm hover:opacity-90"
                : "border border-border bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
            }`}
          >
            {savingMode === "plain" ? (
              <SpinnerIcon size={13} />
            ) : isDirty ? (
              <span className="h-1.5 w-1.5 rounded-full bg-accent-fg" aria-hidden="true" />
            ) : null}
            <span>{savingMode === "plain" ? "保存中…" : "保存"}</span>
          </button>

          <div className="note-editor-extra flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleSave(true)}
              disabled={saveMutation.isPending}
              title="保存并更新版本，记录本次版本说明"
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:border-accent/40 hover:bg-accent-soft hover:text-accent disabled:opacity-50"
            >
              {savingMode === "version" ? (
                <SpinnerIcon size={13} />
              ) : (
                <HistoryIcon size={13} />
              )}
              <span>{savingMode === "version" ? "存新版中…" : "存新版"}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowSaveTemplate(true)}
              title="存为模板"
              aria-label="存为模板"
              className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <CopyIcon size={15} />
            </button>

            <button
              type="button"
              onClick={() => setShowDeleteDialog(true)}
              disabled={deleteMutation.isPending}
              title="删除表格"
              aria-label="删除表格"
              className="rounded-md border border-transparent p-1.5 text-fg-muted transition-colors hover:border-danger/30 hover:bg-danger-soft hover:text-danger disabled:opacity-50"
            >
              <TrashIcon size={15} />
            </button>
          </div>
        </div>
        <button
          ref={inspectorToggleRef}
          type="button"
          onClick={() => onInspectorOpenChange(!inspectorOpen)}
          title={inspectorOpen ? "收起右侧信息面板" : "展开右侧信息面板（链接 / 说明）"}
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

      {/* 主体与右侧信息面板 */}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* 文档头部与标签 */}
          <div className="shrink-0 border-b border-border-subtle px-6 pt-5 pb-3">
            <input
              type="text"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="输入表格标题…"
              aria-label="表格标题"
              className="w-full bg-transparent text-2xl font-bold tracking-tight text-fg placeholder:text-fg-muted/60 focus:outline-none"
            />

            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-fg-muted">
              <div className="flex flex-wrap items-center gap-3">
                <span>v{note.saveVersion}</span>
                <span>
                  {doc.columns.filter((c) => !c.hidden).length < doc.columns.length
                    ? `${doc.columns.filter((c) => !c.hidden).length}/${doc.columns.length} 列`
                    : `${doc.columns.length} 列`}
                </span>
                <span>{doc.rows.length} 行</span>
                <span>创建于 {formatFullLocalTime(note.createdAt)}</span>
                <span>更新于 {formatFullLocalTime(note.updatedAt)}</span>
              </div>
            </div>

            {/* 表格工具条 */}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative w-56">
                  <SearchIcon
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted"
                  />
                  <input
                    type="text"
                    value={rowFilter}
                    onChange={(event) => setRowFilter(event.target.value)}
                    onCompositionStart={() => setIsFilterComposing(true)}
                    onCompositionEnd={() => setIsFilterComposing(false)}
                    placeholder="筛选表格行…"
                    aria-label="筛选表格行"
                    className="w-full rounded-md border border-border bg-subtle/60 py-1 pl-8 pr-7 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:bg-elevated focus:outline-none"
                  />
                  {rowFilter !== "" ? (
                    <button
                      type="button"
                      onClick={() => setRowFilter("")}
                      aria-label="清空行筛选"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-fg-muted hover:text-fg"
                    >
                      <XIcon size={12} />
                    </button>
                  ) : null}
                </div>

                {sortConfig ? (
                  <button
                    type="button"
                    onClick={() => setSortConfig(null)}
                    className="inline-flex items-center gap-1 rounded-md border border-accent/40 bg-accent-soft px-2 py-1 text-[11px] font-medium text-accent"
                  >
                    <ArrowUpDownIcon size={12} />
                    <span>
                      按「
                      {doc.columns.find((c) => c.id === sortConfig.columnId)?.name ?? ""}」
                      {sortConfig.direction === "asc" ? "升序" : "降序"}
                    </span>
                    <XIcon size={11} />
                  </button>
                ) : null}
              </div>

              <div className="flex items-center gap-2">
                <input
                  ref={excelInputRef}
                  type="file"
                  accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  className="hidden"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = "";
                    if (file) void handleExcelFile(file);
                  }}
                />
                <button
                  type="button"
                  disabled={importingExcel}
                  onClick={() => excelInputRef.current?.click()}
                  title="导入 Excel（.xlsx）"
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
                >
                  <FileIcon size={12} />
                  <span>{importingExcel ? "读取中…" : "导入 Excel"}</span>
                </button>
                {(() => {
                  const visibleColCount = doc.columns.filter((c) => !c.hidden).length;
                  const hasHidden = visibleColCount < doc.columns.length;
                  const isOpenColumns = popover?.kind === "columns";
                  return (
                    <button
                      type="button"
                      onClick={(event) =>
                        setPopover(
                          isOpenColumns
                            ? null
                            : {
                                kind: "columns",
                                anchor: readAnchorBox(event.currentTarget),
                              },
                        )
                      }
                      title="控制显示/隐藏列与调整列顺序"
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                        hasHidden || isOpenColumns
                          ? "border-accent/40 bg-accent-soft text-accent"
                          : "border-border bg-elevated text-fg-secondary hover:bg-hover hover:text-fg"
                      }`}
                    >
                      <EyeIcon size={12} />
                      <span>显示列</span>
                      <span className="tabular-nums opacity-75">
                        {visibleColCount}/{doc.columns.length}
                      </span>
                    </button>
                  );
                })()}
                <button
                  type="button"
                  onClick={(event) => {
                    setNewColName("");
                    setNewColType("text");
                    setPopover({
                      kind: "addColumn",
                      anchor: readAnchorBox(event.currentTarget),
                    });
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
                >
                  <PlusIcon size={12} />
                  <span>添加列</span>
                </button>
                <button
                  type="button"
                  onClick={handleAddRow}
                  className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90"
                >
                  <PlusIcon size={12} />
                  <span>新建行</span>
                </button>
              </div>
            </div>
            <TableFilters columns={doc.columns} filters={doc.filters ?? []} onSave={saveTableFilter} onDelete={deleteTableFilter} onApply={applyFilterRules} onChoose={() => setRowFilter("")} />
          </div>

          <ScrollProgressBar
            progress={tableScroll.progress}
            scrollable={tableScroll.scrollable}
            onSeek={tableScroll.seekTo}
            label="表格浏览进度"
          />

          {/* 类 Notion 数据网格区域 */}
          <div
            ref={tableScrollRef}
            onScroll={() => {
              hideCellTooltip();
              tableScroll.handleScroll();
              if (popover?.kind === "contextMenu") {
                setPopover(null);
              }
            }}
            className="scrollable min-h-0 flex-1 overflow-auto bg-canvas px-6 py-4"
            style={{ scrollbarGutter: "stable" }}
          >
            {(() => {
              const visibleColumns = doc.columns.filter((c) => !c.hidden);
              const totalTableWidth =
                52 +
                visibleColumns.reduce(
                  (sum, col) => sum + (col.width ?? getDefaultColumnWidth(col.type)),
                  0,
                ) +
                40;

              return (
                <div className="inline-block min-w-full align-top">
                  <table
                    style={{ width: totalTableWidth }}
                    className="table-fixed border-collapse text-xs"
                  >
                    <colgroup>
                      <col style={{ width: 52 }} />
                      {visibleColumns.map((col) => (
                        <col
                          key={col.id}
                          style={{ width: col.width ?? getDefaultColumnWidth(col.type) }}
                        />
                      ))}
                      <col style={{ width: 40 }} />
                    </colgroup>
                    <thead className="sticky top-0 z-10 bg-list shadow-[0_1px_0_0_hsl(var(--color-border))]">
                      <tr>
                        <th className="border border-border px-2 py-2 text-center font-medium text-fg-muted">
                          #
                        </th>
                        {visibleColumns.map((col) => {
                          const isSorted = sortConfig?.columnId === col.id;
                          const isOpenMenu =
                            popover?.kind === "column" && popover.columnId === col.id;
                          const isDragging = draggingColId === col.id;
                          const dropSide =
                            colDropTarget?.columnId === col.id ? colDropTarget.side : null;
                          return (
                            <th
                              key={col.id}
                              draggable={resizingColId === null}
                              onDragStart={(event) => {
                                const target = event.target;
                                if (
                                  target instanceof HTMLElement &&
                                  target.closest('[data-resize-handle="true"]')
                                ) {
                                  event.preventDefault();
                                  return;
                                }
                                setDraggingColId(col.id);
                                event.dataTransfer.effectAllowed = "move";
                                event.dataTransfer.setData("text/plain", col.id);
                              }}
                              onDragOver={(event) => {
                                if (!draggingColId || draggingColId === col.id) {
                                  return;
                                }
                                event.preventDefault();
                                event.dataTransfer.dropEffect = "move";
                                const rect = event.currentTarget.getBoundingClientRect();
                                const side =
                                  event.clientX - rect.left < rect.width / 2
                                    ? "left"
                                    : "right";
                                if (
                                  colDropTarget?.columnId !== col.id ||
                                  colDropTarget.side !== side
                                ) {
                                  setColDropTarget({ columnId: col.id, side });
                                }
                              }}
                              onDrop={(event) => {
                                event.preventDefault();
                                if (draggingColId && draggingColId !== col.id) {
                                  const rect =
                                    event.currentTarget.getBoundingClientRect();
                                  const side =
                                    event.clientX - rect.left < rect.width / 2
                                      ? "left"
                                      : "right";
                                  handleReorderColumn(draggingColId, col.id, side);
                                }
                                setDraggingColId(null);
                                setColDropTarget(null);
                              }}
                              onDragEnd={() => {
                                setDraggingColId(null);
                                setColDropTarget(null);
                              }}
                              onContextMenu={(event) =>
                                openContextMenu(event, null, col.id)
                              }
                              className={`relative border border-border p-0 text-left font-medium text-fg-secondary transition-opacity ${
                                isDragging ? "opacity-45" : ""
                              }`}
                            >
                              {dropSide === "left" ? (
                                <div
                                  aria-hidden="true"
                                  className="pointer-events-none absolute inset-y-0 left-0 z-30 w-0.5 bg-accent"
                                />
                              ) : null}
                              {dropSide === "right" ? (
                                <div
                                  aria-hidden="true"
                                  className="pointer-events-none absolute inset-y-0 right-0 z-30 w-0.5 bg-accent"
                                />
                              ) : null}
                              <button
                                type="button"
                                onClick={(event) =>
                                  setPopover({
                                    kind: "column",
                                    columnId: col.id,
                                    anchor: readAnchorBox(event.currentTarget),
                                  })
                                }
                                title={`${col.name}（点击编辑，拖动可移动列顺序）`}
                                className={`flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left transition-colors ${
                                  isOpenMenu
                                    ? "bg-accent-soft text-accent"
                                    : "hover:bg-hover/80 hover:text-fg"
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  {getColumnIcon(col.type)}
                                  <span className="truncate font-semibold">{col.name}</span>
                                </span>
                                {isSorted ? (
                                  <span className="shrink-0 text-[10px] font-semibold text-accent">
                                    {sortConfig.direction === "asc" ? "↑" : "↓"}
                                  </span>
                                ) : null}
                              </button>
                              <div
                                data-resize-handle="true"
                                role="separator"
                                aria-orientation="vertical"
                                aria-label={`调整列 ${col.name} 宽度`}
                                title="拖动调整列宽（双击恢复默认宽度）"
                                onPointerDown={(event) => startColumnResize(event, col)}
                                onDoubleClick={(event) => {
                                  event.stopPropagation();
                                  handleResetColumnWidth(col.id);
                                }}
                                onClick={(event) => event.stopPropagation()}
                                className="group/resize absolute inset-y-0 right-0 z-20 w-1.5 cursor-col-resize select-none"
                              >
                                <span
                                  className={`mx-auto block h-full w-0.5 transition-colors ${
                                    resizingColId === col.id
                                      ? "bg-accent"
                                      : "bg-transparent group-hover/resize:bg-accent/70"
                                  }`}
                                />
                              </div>
                            </th>
                          );
                        })}
                        <th className="border border-border p-0 text-center">
                          <button
                            type="button"
                            onClick={(event) => {
                              setNewColName("");
                              setNewColType("text");
                              setPopover({
                                kind: "addColumn",
                                anchor: readAnchorBox(event.currentTarget),
                              });
                            }}
                            title="添加新列"
                            aria-label="添加新列"
                            className="flex h-8 w-full items-center justify-center text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                          >
                            <PlusIcon size={14} />
                          </button>
                        </th>
                      </tr>
                    </thead>

                    <tbody>
                      {displayedRows.length === 0 ? (
                        <tr>
                          <td
                            colSpan={visibleColumns.length + 2}
                            className="border border-border py-10 text-center text-xs text-fg-muted"
                          >
                            {doc.rows.length === 0
                              ? "表格暂无数据行，点击下方「新建行」开始录入"
                              : "当前筛选条件下没有匹配的数据行"}
                          </td>
                        </tr>
                      ) : (
                        displayedRows.map((row, rowIndex) => {
                          const isRowMenuOpen =
                            popover?.kind === "contextMenu" && popover.rowId === row.id;
                          return (
                            <tr
                              key={row.id}
                              onContextMenu={(event) => openContextMenu(event, row.id, null)}
                              className="transition-colors hover:bg-list/70"
                            >
                              {/* 行号（右键打开行菜单） */}
                              <td
                                onContextMenu={(event) => openContextMenu(event, row.id, null)}
                                title="右键打开行操作菜单"
                                className={`cursor-context-menu select-none border border-border px-2 py-2 text-center text-[11px] tabular-nums transition-colors ${
                                  isRowMenuOpen
                                    ? "bg-accent-soft font-semibold text-accent"
                                    : "bg-list/40 text-fg-muted hover:bg-hover/60 hover:text-fg"
                                }`}
                              >
                                {rowIndex + 1}
                              </td>

                              {/* 数据单元格 */}
                              {visibleColumns.map((col) => {
                                const cellVal = row.cells[col.id];
                                return (
                                  <td
                                    key={col.id}
                                    onContextMenu={(event) =>
                                      openContextMenu(event, row.id, col.id)
                                    }
                                    className="overflow-hidden border border-border p-0 align-middle"
                                  >
                              {col.type === "text" ? (
                                <input
                                  type="text"
                                  value={typeof cellVal === "string" ? cellVal : ""}
                                  onMouseEnter={(event) => showCellTooltip(event.currentTarget)}
                                  onMouseLeave={leaveCellTooltip}
                                  onFocus={hideCellTooltip}
                                  onChange={(event) => {
                                    hideCellTooltip();
                                    updateCell(row.id, col.id, event.target.value);
                                  }}
                                  placeholder="输入内容…"
                                  className="w-full bg-transparent px-2.5 py-2 text-xs text-fg placeholder:text-fg-muted/45 focus:bg-accent-soft/20 focus:outline-none"
                                />
                              ) : col.type === "number" ? (
                                <input
                                  type="number"
                                  step="any"
                                  value={typeof cellVal === "number" ? String(cellVal) : ""}
                                  onChange={(event) => {
                                    const raw = event.target.value;
                                    if (raw === "") {
                                      updateCell(row.id, col.id, null);
                                    } else {
                                      const parsed = Number(raw);
                                      if (Number.isFinite(parsed)) {
                                        updateCell(row.id, col.id, parsed);
                                      }
                                    }
                                  }}
                                  placeholder="0"
                                  className="w-full bg-transparent px-2.5 py-2 text-right font-mono text-xs tabular-nums text-fg placeholder:text-fg-muted/45 focus:bg-accent-soft/20 focus:outline-none"
                                />
                              ) : col.type === "checkbox" ? (
                                <div className="flex items-center justify-center py-2">
                                  <input
                                    type="checkbox"
                                    checked={cellVal === true}
                                    onChange={(event) =>
                                      updateCell(row.id, col.id, event.target.checked)
                                    }
                                    aria-label={`${col.name} 第 ${rowIndex + 1} 行`}
                                    className="h-4 w-4 cursor-pointer rounded border-border accent-accent"
                                  />
                                </div>
                              ) : col.type === "date" ? (
                                <input
                                  type="date"
                                  value={typeof cellVal === "string" ? cellVal : ""}
                                  onChange={(event) =>
                                    updateCell(row.id, col.id, event.target.value)
                                  }
                                  className="w-full bg-transparent px-2 py-1.5 text-xs tabular-nums text-fg focus:bg-accent-soft/20 focus:outline-none"
                                />
                              ) : col.type === "url" ? (
                                <div className="flex items-center gap-1 px-2 py-1">
                                  <input
                                    type="text"
                                    value={typeof cellVal === "string" ? cellVal : ""}
                                    onMouseEnter={(event) => showCellTooltip(event.currentTarget)}
                                    onMouseLeave={leaveCellTooltip}
                                    onFocus={hideCellTooltip}
                                    onChange={(event) => {
                                      hideCellTooltip();
                                      updateCell(row.id, col.id, event.target.value);
                                    }}
                                    placeholder="https://…"
                                    className="min-w-0 flex-1 bg-transparent py-1 text-xs text-fg placeholder:text-fg-muted/45 focus:outline-none"
                                  />
                                  {typeof cellVal === "string" &&
                                  isSafeExternalUrl(cellVal) ? (
                                    <a
                                      href={cellVal.trim()}
                                      target="_blank"
                                      rel="noreferrer noopener"
                                      title={`打开 ${cellVal.trim()}`}
                                      aria-label="打开网址"
                                      className="shrink-0 rounded p-1 text-accent hover:bg-accent-soft"
                                    >
                                      <ExternalLinkIcon size={12} />
                                    </a>
                                  ) : null}
                                </div>
                              ) : col.type === "select" ? (
                                <button
                                  type="button"
                                  onClick={(event) =>
                                    openCellPopover(event, row.id, col.id)
                                  }
                                  className="flex min-h-[34px] w-full items-center gap-1 px-2.5 py-1.5 text-left transition-colors hover:bg-hover/60"
                                >
                                  {(() => {
                                    const optId =
                                      typeof cellVal === "string" ? cellVal : "";
                                    const opt = col.options?.find((o) => o.id === optId);
                                    if (!opt) {
                                      return (
                                        <span className="text-[11px] text-fg-muted/50">
                                          选择…
                                        </span>
                                      );
                                    }
                                    const pill = getOptionPill(opt);
                                    return (
                                      <span
                                        style={pill.style}
                                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${pill.className}`}
                                      >
                                        {opt.label}
                                      </span>
                                    );
                                  })()}
                                </button>
                              ) : col.type === "multiSelect" ? (
                                <button
                                  type="button"
                                  onClick={(event) =>
                                    openCellPopover(event, row.id, col.id)
                                  }
                                  className="flex min-h-[34px] w-full flex-wrap items-center gap-1 px-2 py-1.5 text-left transition-colors hover:bg-hover/60"
                                >
                                  {(() => {
                                    const ids = Array.isArray(cellVal) ? cellVal : [];
                                    const matched = ids
                                      .map((id) => col.options?.find((o) => o.id === id))
                                      .filter(
                                        (opt): opt is TableSelectOption => opt !== undefined,
                                      );
                                    if (matched.length === 0) {
                                      return (
                                        <span className="text-[11px] text-fg-muted/50">
                                          选择…
                                        </span>
                                      );
                                    }
                                    return matched.map((opt) => {
                                      const pill = getOptionPill(opt);
                                      return (
                                        <span
                                          key={opt.id}
                                          style={pill.style}
                                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${pill.className}`}
                                        >
                                          {opt.label}
                                        </span>
                                      );
                                    });
                                  })()}
                                </button>
                              ) : col.type === "tags" ? (
                                <button
                                  type="button"
                                  onClick={(event) =>
                                    openCellPopover(event, row.id, col.id)
                                  }
                                  className="flex min-h-[34px] w-full flex-wrap items-center gap-1 px-2 py-1.5 text-left transition-colors hover:bg-hover/60"
                                >
                                  {(() => {
                                    const rowTags = Array.isArray(cellVal)
                                      ? cellVal.filter(
                                          (t): t is string =>
                                            typeof t === "string" && t.trim() !== "",
                                        )
                                      : [];
                                    if (rowTags.length === 0) {
                                      return (
                                        <span className="text-[11px] text-fg-muted/50">
                                          选择标签…
                                        </span>
                                      );
                                    }
                                    return rowTags.map((tag) => {
                                      const pill = getTagPillProps(tag);
                                      return (
                                        <span
                                          key={tag}
                                          style={pill.style}
                                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${pill.className}`}
                                        >
                                          #{tag}
                                        </span>
                                      );
                                    });
                                  })()}
                                </button>
                              ) : (
                                /* relation: 关联现有笔记或资料库文件 */
                                <div className="flex min-h-[34px] flex-wrap items-center gap-1 px-2 py-1">
                                  {(() => {
                                    const linkedIds = Array.isArray(cellVal) ? cellVal : [];
                                    return (
                                      <>
                                        {linkedIds.map((targetId) => {
                                          const resourceId = parseResourceRelationId(targetId);
                                          if (resourceId !== null) {
                                            const resource = resourcesById.get(resourceId);
                                            return resource ? (
                                              <button
                                                key={targetId}
                                                type="button"
                                                onClick={() => onNavigateResource(resource.id)}
                                                title={`在资料库查看「${resource.name}」`}
                                                className="inline-flex max-w-[160px] items-center gap-1 rounded border border-border bg-elevated px-1.5 py-0.5 text-[11px] font-medium text-fg transition-colors hover:border-accent/50 hover:text-accent"
                                              >
                                                {resource.category === "image" ? (
                                                  <ImageIcon size={11} className="shrink-0 text-card" />
                                                ) : (
                                                  <FileIcon size={11} className="shrink-0 text-accent" />
                                                )}
                                                <span className="truncate">
                                                  {resource.name}
                                                </span>
                                              </button>
                                            ) : (
                                              <span
                                                key={targetId}
                                                className="inline-flex items-center rounded border border-dashed border-danger/40 bg-danger-soft/50 px-1.5 py-0.5 text-[10px] text-danger"
                                              >
                                                资料已删除 ({resourceId.slice(0, 6)})
                                              </span>
                                            );
                                          }
                                          const target = notesById.get(targetId);
                                          return target ? (
                                            <button
                                              key={targetId}
                                              type="button"
                                              onClick={() => onNavigateNote(target.id)}
                                              title={`跳转到「${target.title}」`}
                                              className="inline-flex max-w-[160px] items-center gap-1 rounded border border-border bg-elevated px-1.5 py-0.5 text-[11px] font-medium text-fg transition-colors hover:border-accent/50 hover:text-accent"
                                            >
                                              {getNoteKindIcon(target.kind, 11)}
                                              <span className="truncate">
                                                {target.title}
                                              </span>
                                            </button>
                                          ) : (
                                            <span
                                              key={targetId}
                                              className="inline-flex items-center rounded border border-dashed border-danger/40 bg-danger-soft/50 px-1.5 py-0.5 text-[10px] text-danger"
                                            >
                                              已删除 ({targetId.slice(0, 6)})
                                            </span>
                                          );
                                        })}
                                        <button
                                          type="button"
                                          onClick={(event) =>
                                            openCellPopover(event, row.id, col.id)
                                          }
                                          title="关联笔记或资料库文件"
                                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                                        >
                                          <PlusIcon size={11} />
                                          {linkedIds.length === 0 ? (
                                            <span>关联引用</span>
                                          ) : null}
                                        </button>
                                      </>
                                    );
                                  })()}
                                </div>
                              )}
                            </td>
                          );
                        })}
                        <td className="border border-border bg-list/20" />
                      </tr>
                    );
                  })
                )}

                  {/* 底部快捷添加行 */}
                  <tr>
                    <td colSpan={visibleColumns.length + 2} className="border border-border p-0">
                      <button
                        type="button"
                        onClick={handleAddRow}
                        className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs text-fg-muted transition-colors hover:bg-list hover:text-fg"
                      >
                        <PlusIcon size={13} />
                        <span>新建行</span>
                      </button>
                    </td>
                  </tr>
                </tbody>

                {/* 汇总脚注 */}
                {displayedRows.length > 0 ? (
                  <tfoot className="bg-list/60 text-[11px] text-fg-muted">
                    <tr>
                      <td className="border border-border px-2 py-1.5 text-center tabular-nums">
                        共 {displayedRows.length} 行
                      </td>
                      {visibleColumns.map((col) => {
                        if (col.type === "number") {
                          const sum = displayedRows.reduce((acc, row) => {
                            const val = row.cells[col.id];
                            return typeof val === "number" ? acc + val : acc;
                          }, 0);
                          return (
                            <td
                              key={col.id}
                              className="border border-border px-2.5 py-1.5 text-right font-mono tabular-nums"
                            >
                              合计 {Number.isInteger(sum) ? sum : sum.toFixed(2)}
                            </td>
                          );
                        }
                        if (col.type === "checkbox") {
                          const checkedCount = displayedRows.filter(
                            (r) => r.cells[col.id] === true,
                          ).length;
                          return (
                            <td
                              key={col.id}
                              className="border border-border px-2 py-1.5 text-center tabular-nums"
                            >
                              {checkedCount}/{displayedRows.length}
                            </td>
                          );
                        }
                        if (col.type === "relation") {
                          const linkCount = displayedRows.reduce((acc, r) => {
                            const val = r.cells[col.id];
                            return acc + (Array.isArray(val) ? val.length : 0);
                          }, 0);
                          return (
                            <td
                              key={col.id}
                              className="border border-border px-2.5 py-1.5 tabular-nums"
                            >
                              {linkCount > 0 ? `已关联 ${linkCount} 条` : ""}
                            </td>
                          );
                        }
                        return <td key={col.id} className="border border-border px-2.5 py-1.5" />;
                      })}
                      <td className="border border-border" />
                    </tr>
                  </tfoot>
                ) : null}
              </table>
            </div>
            );
            })()}
          </div>
        </div>

        {compactLayout ? (
          inspectorOpen ? <CompactDialog label="表格信息" variant="card" onDismiss={() => onInspectorOpenChange(false)}>{inspector}</CompactDialog> : null
        ) : (
          <SlidingWorkspacePanel panel="inspector" open={inspectorOpen} floating={inspectorPlacement === "floating"}>{inspector}</SlidingWorkspacePanel>
        )}
      </div>

      {/* 浮动菜单 1：列设置 */}
      {popover?.kind === "column" && activeColumn ? (
        <div
          ref={popoverRef}
          style={computePopoverPosition(popover.anchor, 280, 440)}
          className="scrollable overflow-y-auto rounded-lg border border-border bg-elevated p-3 shadow-lg"
        >
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-fg-muted">
                列名称
              </label>
              <input
                type="text"
                value={activeColumn.name}
                onChange={(event) =>
                  handleRenameColumn(activeColumn.id, event.target.value)
                }
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-1 text-xs text-fg focus:border-accent focus:outline-none"
              />
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-medium text-fg-muted">字段类型</div>
              <div className="grid grid-cols-2 gap-1">
                {TABLE_COLUMN_TYPE_OPTIONS.map((opt) => {
                  const selected = activeColumn.type === opt.type;
                  return (
                    <button
                      key={opt.type}
                      type="button"
                      onClick={() => handleChangeColumnType(activeColumn.id, opt.type)}
                      className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors ${
                        selected
                          ? "border-accent bg-accent-soft font-medium text-accent"
                          : "border-transparent bg-subtle/60 text-fg-secondary hover:bg-hover hover:text-fg"
                      }`}
                    >
                      {getColumnIcon(opt.type, 12)}
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {activeColumn.type === "select" || activeColumn.type === "multiSelect" ? (
              <div className="space-y-1.5 border-t border-border-subtle pt-2.5">
                <div className="text-[11px] font-medium text-fg-muted">选项列表</div>
                <div className="space-y-1">
                  {(activeColumn.options ?? []).map((opt) => {
                    const pill = getOptionPill(opt);
                    return (
                      <div
                        key={opt.id}
                        className="flex items-center justify-between gap-1.5 rounded-md bg-subtle/40 px-1.5 py-1"
                      >
                        <input
                          key={`${opt.id}:${opt.label}`}
                          defaultValue={opt.label}
                          aria-label={`重命名选项 ${opt.label}`}
                          style={pill.style}
                          className={`min-w-0 flex-1 rounded-full border px-2 py-0.5 text-[11px] font-medium focus:outline-accent ${pill.className}`}
                          onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
                          onBlur={(event) => {
                            const label = event.currentTarget.value.trim();
                            if (!label || (activeColumn.options ?? []).some((other) => other.id !== opt.id && other.label === label)) {
                              event.currentTarget.value = opt.label;
                            } else if (label !== opt.label) handleRenameOption(activeColumn.id, opt.id, label);
                          }}
                        />
                        <div className="flex items-center gap-1">
                          <select
                            value={opt.color}
                            onChange={(event) => handleUpdateOptionColor(activeColumn.id, opt.id, event.target.value as TableSelectOption["color"])}
                            aria-label={`选项 ${opt.label} 的颜色`}
                            className="max-w-16 rounded border border-border bg-canvas px-1 py-0.5 text-[11px] text-fg"
                          >
                            {TAG_COLOR_OPTIONS.map((color) => <option key={color.key} value={color.key}>{color.label}</option>)}
                          </select>
                          <button
                            type="button"
                            onClick={() => handleDeleteOption(activeColumn.id, opt.id)}
                            aria-label={`删除选项 ${opt.label}`}
                            className="rounded p-0.5 text-fg-muted hover:text-danger"
                          >
                            <XIcon size={11} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="flex gap-1">
                  <input
                    type="text"
                    value={newOptionDraft}
                    onChange={(event) => setNewOptionDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleAddOption(activeColumn.id, newOptionDraft);
                        setNewOptionDraft("");
                      }
                    }}
                    placeholder="添加新选项…"
                    className="min-w-0 flex-1 rounded-md border border-border bg-canvas px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      handleAddOption(activeColumn.id, newOptionDraft);
                      setNewOptionDraft("");
                    }}
                    className="rounded-md bg-accent px-2 py-1 text-xs font-medium text-accent-fg"
                  >
                    添加
                  </button>
                </div>
              </div>
            ) : null}

            <div className="space-y-1.5 border-t border-border-subtle pt-2.5">
              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setSortConfig({ columnId: activeColumn.id, direction: "asc" });
                    setPopover(null);
                  }}
                  className="rounded-md border border-border bg-subtle/50 px-2 py-1 text-xs text-fg-secondary hover:bg-hover hover:text-fg"
                >
                  升序排序 ↑
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSortConfig({ columnId: activeColumn.id, direction: "desc" });
                    setPopover(null);
                  }}
                  className="rounded-md border border-border bg-subtle/50 px-2 py-1 text-xs text-fg-secondary hover:bg-hover hover:text-fg"
                >
                  降序排序 ↓
                </button>
              </div>
              {sortConfig?.columnId === activeColumn.id ? (
                <button
                  type="button"
                  onClick={() => {
                    setSortConfig(null);
                    setPopover(null);
                  }}
                  className="w-full rounded-md border border-border bg-subtle/40 px-2 py-1 text-xs text-fg-muted hover:bg-hover hover:text-fg"
                >
                  取消当前排序
                </button>
              ) : null}
              <p className="text-[10px] text-fg-muted">
                提示：右键表头、序号或单元格可执行插入、移动与删除
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {/* 浮动菜单 4：表格右键快捷菜单（插入 / 复制 / 移动 / 删除行或列） */}
      {popover?.kind === "contextMenu" ? (
        <div
          ref={popoverRef}
          role="menu"
          style={popover.rowId === null ? computePopoverPosition(popover.anchor, 212, 420) : {
            ...computePopoverPosition(popover.anchor, 212, 420),
            top: contextPosition?.anchor === popover.anchor ? contextPosition.top : 12,
            maxHeight: contextPosition?.anchor === popover.anchor ? contextPosition.maxHeight : Math.max(0, Math.min(420, window.innerHeight - 24)),
            visibility: contextPosition?.anchor === popover.anchor ? "visible" : "hidden",
          }}
          className="scrollable overflow-y-auto rounded-lg border border-border bg-elevated p-1.5 shadow-lg"
        >
          {contextRowId !== null ? (
            <div className="space-y-0.5">
              <div className="px-2 py-1 text-[10px] font-medium text-fg-muted">
                行操作（第 {contextRowIndex + 1} 行）
              </div>
              <button
                type="button"
                role="menuitem"
                onClick={() => { setEditingRowId(contextRowId); setPopover(null); }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                <TypeIcon size={12} className="text-fg-muted" />
                <span>编辑此行</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => handleInsertRowRelative(contextRowId, "above")}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                <PlusIcon size={12} className="text-fg-muted" />
                <span>在上方插入行</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => handleInsertRowRelative(contextRowId, "below")}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                <PlusIcon size={12} className="text-fg-muted" />
                <span>在下方插入行</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => handleDuplicateRow(contextRowId)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                <ListIcon size={12} className="text-fg-muted" />
                <span>复制当前行</span>
              </button>
              {canReorderRows ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={contextRowIndex <= 0}
                    onClick={() => handleMoveRow(contextRowId, -1)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover disabled:opacity-40"
                  >
                    <ChevronDownIcon size={12} className="rotate-180 text-fg-muted" />
                    <span>上移一行</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={
                      contextRowIndex < 0 || contextRowIndex >= doc.rows.length - 1
                    }
                    onClick={() => handleMoveRow(contextRowId, 1)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover disabled:opacity-40"
                  >
                    <ChevronDownIcon size={12} className="text-fg-muted" />
                    <span>下移一行</span>
                  </button>
                </>
              ) : null}
              <button
                type="button"
                role="menuitem"
                onClick={() => handleDeleteRow(contextRowId)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-danger transition-colors hover:bg-danger-soft"
              >
                <TrashIcon size={12} />
                <span>删除此行</span>
              </button>
            </div>
          ) : null}

          {contextRowId !== null && contextColumn ? (
            <div className="my-1 border-t border-border-subtle" />
          ) : null}

          {contextColumn ? (
            <div className="space-y-0.5">
              <div className="truncate px-2 py-1 text-[10px] font-medium text-fg-muted">
                列操作（{contextColumn.name}）
              </div>
              <button
                type="button"
                role="menuitem"
                onClick={() =>
                  setPopover({
                    kind: "column",
                    columnId: contextColumn.id,
                    anchor: popover.anchor,
                  })
                }
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                {getColumnIcon(contextColumn.type, 12)}
                <span>编辑列属性</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => handleInsertColumnRelative(contextColumn.id, "left")}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                <PlusIcon size={12} className="text-fg-muted" />
                <span>在左侧插入列</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => handleInsertColumnRelative(contextColumn.id, "right")}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                <PlusIcon size={12} className="text-fg-muted" />
                <span>在右侧插入列</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSortConfig({ columnId: contextColumn.id, direction: "asc" });
                  setPopover(null);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                <ArrowUpDownIcon size={12} className="text-fg-muted" />
                <span>按此列升序</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSortConfig({ columnId: contextColumn.id, direction: "desc" });
                  setPopover(null);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover"
              >
                <ArrowUpDownIcon size={12} className="text-fg-muted" />
                <span>按此列降序</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={contextColIndex <= 0}
                onClick={() => handleMoveColumn(contextColumn.id, -1)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover disabled:opacity-40"
              >
                <ArrowLeftIcon size={12} className="text-fg-muted" />
                <span>左移一列</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={
                  contextColIndex < 0 || contextColIndex >= doc.columns.length - 1
                }
                onClick={() => handleMoveColumn(contextColumn.id, 1)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover disabled:opacity-40"
              >
                <ArrowLeftIcon size={12} className="rotate-180 text-fg-muted" />
                <span>右移一列</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={doc.columns.filter((c) => !c.hidden).length <= 1}
                onClick={() => {
                  handleToggleColumnHidden(contextColumn.id);
                  setPopover(null);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-fg transition-colors hover:bg-hover disabled:opacity-40"
              >
                <EyeOffIcon size={12} className="text-fg-muted" />
                <span>隐藏此列</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={doc.columns.length <= 1}
                onClick={() => handleDeleteColumn(contextColumn.id)}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-danger transition-colors hover:bg-danger-soft disabled:opacity-40"
              >
                <TrashIcon size={12} />
                <span>删除此列</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 浮动菜单 2：添加新列 */}
      {popover?.kind === "addColumn" ? (
        <div
          ref={popoverRef}
          style={computePopoverPosition(popover.anchor, 260, 340)}
          className="rounded-lg border border-border bg-elevated p-3 shadow-lg"
        >
          <div className="space-y-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-fg-muted">
                新列名称
              </label>
              <input
                type="text"
                autoFocus
                value={newColName}
                onChange={(event) => setNewColName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    handleAddColumn();
                  }
                }}
                placeholder={getColumnTypeLabel(newColType)}
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-1 text-xs text-fg focus:border-accent focus:outline-none"
              />
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-medium text-fg-muted">选择字段类型</div>
              <div className="grid grid-cols-2 gap-1">
                {TABLE_COLUMN_TYPE_OPTIONS.map((opt) => {
                  const selected = newColType === opt.type;
                  return (
                    <button
                      key={opt.type}
                      type="button"
                      onClick={() => setNewColType(opt.type)}
                      className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors ${
                        selected
                          ? "border-accent bg-accent-soft font-medium text-accent"
                          : "border-transparent bg-subtle/60 text-fg-secondary hover:bg-hover hover:text-fg"
                      }`}
                    >
                      {getColumnIcon(opt.type, 12)}
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <button
              type="button"
              onClick={handleAddColumn}
              className="w-full rounded-md bg-accent py-1.5 text-xs font-medium text-accent-fg shadow-sm hover:opacity-90"
            >
              确认添加列
            </button>
          </div>
        </div>
      ) : null}

      {/* 浮动菜单 2.5：显示/隐藏列与调整列顺序 */}
      {popover?.kind === "columns" ? (
        <div
          ref={popoverRef}
          style={computePopoverPosition(popover.anchor, 272, 420)}
          className="flex flex-col overflow-hidden rounded-lg border border-border bg-elevated shadow-lg"
        >
          <div className="flex items-center justify-between border-b border-border-subtle px-3 py-2">
            <span className="text-xs font-semibold text-fg">
              显示列（{doc.columns.filter((c) => !c.hidden).length}/{doc.columns.length}）
            </span>
            {doc.columns.some((c) => c.hidden) ? (
              <button
                type="button"
                onClick={handleShowAllColumns}
                className="text-[11px] font-medium text-accent hover:underline"
              >
                全部显示
              </button>
            ) : null}
          </div>
          <div className="scrollable max-h-72 overflow-y-auto p-1.5">
            <ul className="space-y-0.5">
              {doc.columns.map((col, idx) => {
                const isHidden = Boolean(col.hidden);
                const visibleCount = doc.columns.filter((c) => !c.hidden).length;
                const disableHide = !isHidden && visibleCount <= 1;
                return (
                  <li
                    key={col.id}
                    className="flex items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-xs hover:bg-hover/70"
                  >
                    <span
                      className={`flex min-w-0 flex-1 items-center gap-1.5 ${
                        isHidden ? "text-fg-muted line-through" : "text-fg"
                      }`}
                    >
                      {getColumnIcon(col.type, 12)}
                      <span className="truncate font-medium">{col.name}</span>
                    </span>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => handleMoveColumn(col.id, -1, false)}
                        title="上移（在表格中左移）"
                        aria-label={`左移列 ${col.name}`}
                        className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-30"
                      >
                        <ChevronDownIcon size={11} className="rotate-180" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === doc.columns.length - 1}
                        onClick={() => handleMoveColumn(col.id, 1, false)}
                        title="下移（在表格中右移）"
                        aria-label={`右移列 ${col.name}`}
                        className="rounded p-1 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-30"
                      >
                        <ChevronDownIcon size={11} />
                      </button>
                      <button
                        type="button"
                        disabled={disableHide}
                        onClick={() => handleToggleColumnHidden(col.id)}
                        title={
                          disableHide
                            ? "至少保留一个可见列"
                            : isHidden
                              ? "显示此列"
                              : "隐藏此列"
                        }
                        aria-label={isHidden ? `显示列 ${col.name}` : `隐藏列 ${col.name}`}
                        className={`rounded p-1 transition-colors disabled:opacity-30 ${
                          isHidden
                            ? "text-fg-muted hover:bg-hover hover:text-fg"
                            : "text-accent hover:bg-accent-soft"
                        }`}
                      >
                        {isHidden ? <EyeOffIcon size={13} /> : <EyeIcon size={13} />}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
          <div className="border-t border-border-subtle bg-list/60 px-3 py-1.5 text-[10px] text-fg-muted">
            提示：也可直接拖拽表头换位，或拖动列右边界调整宽度
          </div>
        </div>
      ) : null}

      {/* 浮动菜单 3：单元格编辑器（单选 / 多选 / 关联笔记） */}
      {popover?.kind === "cell" && activeCellColumn && activeCellRow ? (
        <div
          ref={popoverRef}
          style={computePopoverPosition(popover.anchor, 270, 320)}
          className="flex flex-col overflow-hidden rounded-lg border border-border bg-elevated shadow-lg"
        >
          {activeCellColumn.type === "relation" ? (
            (() => {
              const currentIds = Array.isArray(activeCellRow.cells[activeCellColumn.id])
                ? (activeCellRow.cells[activeCellColumn.id] as string[])
                : [];
              const shownNotes = relationScope === "resources" ? [] : linkableNotes;
              const shownResources = relationScope === "notes" ? [] : linkableResources;
              const totalCandidates = shownNotes.length + shownResources.length;

              const toggleRelationId = (targetKey: string, isLinked: boolean) => {
                const nextIds = isLinked
                  ? currentIds.filter((id) => id !== targetKey)
                  : [...currentIds, targetKey];
                updateCell(activeCellRow.id, activeCellColumn.id, nextIds);
              };

              return (
                <>
                  <div className="flex items-center gap-1.5 border-b border-border-subtle px-2.5 py-2">
                    <SearchIcon size={13} className="shrink-0 text-fg-muted" />
                    <input
                      type="text"
                      autoFocus
                      value={cellSearch}
                      onChange={(event) => setCellSearch(event.target.value)}
                      placeholder="搜索笔记或资料名称/标签…"
                      className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-muted focus:outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-1 border-b border-border-subtle bg-list/50 px-2.5 py-1.5 text-[11px]">
                    {(
                      [
                        { value: "all", label: "全部" },
                        { value: "notes", label: "笔记" },
                        { value: "resources", label: "资料库" },
                      ] as const
                    ).map((tab) => (
                      <button
                        key={tab.value}
                        type="button"
                        onClick={() => setRelationScope(tab.value)}
                        className={`rounded px-2 py-0.5 font-medium transition-colors ${
                          relationScope === tab.value
                            ? "bg-elevated text-fg shadow-sm ring-1 ring-border"
                            : "text-fg-muted hover:bg-hover hover:text-fg"
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                  <div className="scrollable max-h-60 overflow-y-auto p-1.5">
                    {totalCandidates === 0 ? (
                      <p className="py-4 text-center text-xs text-fg-muted">
                        没有可关联的笔记或资料
                      </p>
                    ) : (
                      <ul className="space-y-0.5">
                        {shownNotes.map((candidate: NoteSummary) => {
                          const isLinked = currentIds.includes(candidate.id);
                          return (
                            <li key={candidate.id}>
                              <button
                                type="button"
                                onClick={() => toggleRelationId(candidate.id, isLinked)}
                                className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                                  isLinked
                                    ? "bg-accent-soft text-accent"
                                    : "text-fg hover:bg-hover"
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  {getNoteKindIcon(candidate.kind, 12)}
                                  <span className="truncate font-medium">
                                    {candidate.title}
                                  </span>
                                </span>
                                <span className="flex shrink-0 items-center gap-1 text-[10px] text-fg-muted">
                                  <span>{KIND_LABELS[candidate.kind]}</span>
                                  {isLinked ? <CheckIcon size={12} className="text-accent" /> : null}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                        {shownResources.map((res: ResourceItem) => {
                          const relKey = toResourceRelationId(res.id);
                          const isLinked = currentIds.includes(relKey);
                          return (
                            <li key={relKey}>
                              <button
                                type="button"
                                onClick={() => toggleRelationId(relKey, isLinked)}
                                className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
                                  isLinked
                                    ? "bg-accent-soft text-accent"
                                    : "text-fg hover:bg-hover"
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  {res.category === "image" ? (
                                    <ImageIcon size={12} className="shrink-0 text-card" />
                                  ) : (
                                    <FileIcon size={12} className="shrink-0 text-accent" />
                                  )}
                                  <span className="truncate font-medium">{res.name}</span>
                                </span>
                                <span className="flex shrink-0 items-center gap-1 text-[10px] text-fg-muted">
                                  <span>资料·{RESOURCE_CATEGORY_LABELS[res.category]}</span>
                                  {isLinked ? <CheckIcon size={12} className="text-accent" /> : null}
                                </span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                </>
              );
            })()
          ) : activeCellColumn.type === "tags" ? (
            (() => {
              const rawCell = activeCellRow.cells[activeCellColumn.id];
              const rowTags = Array.isArray(rawCell)
                ? rawCell.filter((t): t is string => typeof t === "string" && t.trim() !== "")
                : [];
              const draftClean = newOptionDraft.trim().replace(/^#+/, "").trim();
              const filteredShared = sharedTags.filter((tag) =>
                draftClean === ""
                  ? true
                  : tag.toLowerCase().includes(draftClean.toLowerCase()),
              );
              const canCreateNew =
                draftClean !== "" && !sharedTags.includes(draftClean);

              const toggleRowTag = (tag: string) => {
                const exists = rowTags.includes(tag);
                const next = exists
                  ? rowTags.filter((t) => t !== tag)
                  : [...rowTags, tag];
                updateCell(activeCellRow.id, activeCellColumn.id, next);
              };

              const createAndSelectTag = (raw: string) => {
                const clean = raw.trim().replace(/^#+/, "").trim();
                if (clean === "") {
                  return;
                }
                if (!rowTags.includes(clean)) {
                  updateCell(activeCellRow.id, activeCellColumn.id, [
                    ...rowTags,
                    clean,
                  ]);
                }
                setNewOptionDraft("");
              };

              return (
                <>
                  <div className="flex items-center gap-1.5 border-b border-border-subtle px-2.5 py-2">
                    <TagIcon size={13} className="shrink-0 text-fg-muted" />
                    <input
                      type="text"
                      autoFocus
                      value={newOptionDraft}
                      onChange={(event) => setNewOptionDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          if (draftClean !== "") {
                            createAndSelectTag(draftClean);
                          }
                        }
                      }}
                      placeholder="搜索公用标签或回车新建…"
                      className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-muted focus:outline-none"
                    />
                    {rowTags.length > 0 ? (
                      <button
                        type="button"
                        onClick={() =>
                          updateCell(activeCellRow.id, activeCellColumn.id, [])
                        }
                        className="text-[11px] text-fg-muted hover:text-danger"
                      >
                        清空
                      </button>
                    ) : null}
                  </div>

                  <div className="scrollable max-h-56 overflow-y-auto p-1.5">
                    {canCreateNew ? (
                      <button
                        type="button"
                        onClick={() => createAndSelectTag(draftClean)}
                        className="mb-1 flex w-full items-center gap-1.5 rounded-md border border-dashed border-accent/40 bg-accent-soft/50 px-2 py-1 text-left text-xs font-medium text-accent hover:bg-accent-soft"
                      >
                        <PlusIcon size={12} />
                        <span>创建并选用公用标签 #{draftClean}</span>
                      </button>
                    ) : null}
                    {filteredShared.length === 0 ? (
                      <p className="py-3 text-center text-xs text-fg-muted">
                        暂无公用标签，输入名称后按回车创建
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {filteredShared.map((tag) => {
                          const isSelected = rowTags.includes(tag);
                          const pill = getTagPillProps(tag, { interactive: true });
                          return (
                            <button
                              key={tag}
                              type="button"
                              onClick={() => toggleRowTag(tag)}
                              className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left hover:bg-hover"
                            >
                              <span
                                style={pill.style}
                                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${pill.className}`}
                              >
                                #{tag}
                              </span>
                              {isSelected ? (
                                <CheckIcon size={13} className="text-accent" />
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              );
            })()
          ) : (
            <>
              <div className="flex items-center gap-1.5 border-b border-border-subtle px-2.5 py-2">
                <input
                  type="text"
                  autoFocus
                  value={newOptionDraft}
                  onChange={(event) => setNewOptionDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      handleAddOption(
                        activeCellColumn.id,
                        newOptionDraft,
                        activeCellRow.id,
                      );
                      setNewOptionDraft("");
                      if (activeCellColumn.type === "select") {
                        setPopover(null);
                      }
                    }
                  }}
                  placeholder="搜索或回车新建选项…"
                  className="min-w-0 flex-1 bg-transparent text-xs text-fg placeholder:text-fg-muted focus:outline-none"
                />
                {activeCellColumn.type === "select" &&
                activeCellRow.cells[activeCellColumn.id] ? (
                  <button
                    type="button"
                    onClick={() => {
                      updateCell(activeCellRow.id, activeCellColumn.id, "");
                      setPopover(null);
                    }}
                    className="text-[11px] text-fg-muted hover:text-danger"
                  >
                    清空
                  </button>
                ) : null}
              </div>

              <div className="scrollable max-h-56 overflow-y-auto p-1.5">
                <div className="space-y-1">
                  {(activeCellColumn.options ?? [])
                    .filter((opt) =>
                      newOptionDraft.trim() === ""
                        ? true
                        : opt.label
                            .toLowerCase()
                            .includes(newOptionDraft.trim().toLowerCase()),
                    )
                    .map((opt) => {
                      const rawVal = activeCellRow.cells[activeCellColumn.id];
                      const isSelected =
                        activeCellColumn.type === "select"
                          ? rawVal === opt.id
                          : Array.isArray(rawVal) && rawVal.includes(opt.id);
                      const pill = getOptionPill(opt);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            if (activeCellColumn.type === "select") {
                              updateCell(
                                activeCellRow.id,
                                activeCellColumn.id,
                                isSelected ? "" : opt.id,
                              );
                              setPopover(null);
                            } else {
                              const arr = Array.isArray(rawVal) ? rawVal : [];
                              const nextArr = isSelected
                                ? arr.filter((id) => id !== opt.id)
                                : [...arr, opt.id];
                              updateCell(activeCellRow.id, activeCellColumn.id, nextArr);
                            }
                          }}
                          className="flex w-full items-center justify-between rounded-md px-2 py-1 text-left hover:bg-hover"
                        >
                          <span
                            style={pill.style}
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${pill.className}`}
                          >
                            {opt.label}
                          </span>
                          {isSelected ? (
                            <CheckIcon size={13} className="text-accent" />
                          ) : null}
                        </button>
                      );
                    })}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPopover({ kind: "column", columnId: activeCellColumn.id, anchor: popover.anchor })}
                className="w-full border-t border-border-subtle px-3 py-2 text-left text-xs text-fg-muted hover:bg-hover hover:text-fg"
              >
                管理选项（重命名、颜色）
              </button>
            </>
          )}
        </div>
      ) : null}

      {editingRowId !== null && (() => {
        const row = doc.rows.find((item) => item.id === editingRowId);
        return row ? <TableRowDialog key={row.id} row={row} columns={doc.columns} notes={notes} resources={resources} currentNoteId={note.id} onCancel={() => setEditingRowId(null)} onSave={(cells) => {
          setDoc((prev) => ({ ...prev, rows: prev.rows.map((item) => item.id === editingRowId ? { ...item, cells } : item) }));
          setEditingRowId(null);
        }} /> : null;
      })()}

      <StatusBar
        autoSaveEnabled={autoSaveEnabled}
        status={status}
        saveVersion={note.saveVersion}
        isDirty={isDirty}
        charCount={0}
        lineCount={0}
        metaLabel={`${
          doc.columns.some((c) => c.hidden)
            ? `${doc.columns.filter((c) => !c.hidden).length}/${doc.columns.length}`
            : doc.columns.length
        } 列 · ${doc.rows.length} 行`}
      />

      {cellTooltip ? createPortal(
        <div
          role="tooltip"
          onMouseEnter={() => {
            if (tooltipCloseRef.current !== null) window.clearTimeout(tooltipCloseRef.current);
            tooltipCloseRef.current = null;
          }}
          onMouseLeave={hideCellTooltip}
          className="fixed z-[100] max-h-[60vh] w-[min(420px,calc(100vw-24px))] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border bg-elevated px-3 py-2 text-xs leading-relaxed text-fg shadow-lg"
          style={{ left: cellTooltip.left, top: cellTooltip.top, bottom: cellTooltip.bottom }}
        >
          {cellTooltip.text}
        </div>,
        document.body,
      ) : null}

      <ConfirmDialog
        isOpen={pendingExcel !== null && pendingExcel.noteId === note.id}
        title="导入 Excel 表格？"
        description={`将使用「${pendingExcel?.name ?? ""}」的第一个工作表替换当前表格的所有列和行。首行作为列名，其余内容作为文本导入；格式和公式不会保留。`}
        onClose={() => setPendingExcel(null)}
        actions={[
          { label: "取消", variant: "ghost", onClick: () => setPendingExcel(null) },
          { label: "替换并导入", variant: "primary", onClick: () => {
            if (!pendingExcel || pendingExcel.noteId !== note.id) return;
            setDoc(pendingExcel.doc);
            setRowFilter("");
            setSortConfig(null);
            setPopover(null);
            setPendingExcel(null);
            onStatus({ level: "ok", text: "Excel 已导入，请按当前保存设置保存表格。" });
          } },
        ]}
      />

      <ConfirmDialog
        isOpen={showDeleteDialog}
        title="删除这张表格？"
        description={`「${note.title}」及表格内容将移入回收站，30 天内可在设置的「数据保护」中恢复。`}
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

      <SaveTemplateDialog
        isOpen={showSaveTemplate}
        source={saveTemplateSource}
        lockKind
        onClose={() => setShowSaveTemplate(false)}
        onSaved={(saved) =>
          onStatus({ level: "ok", text: `已存为模板「${saved.name}」` })
        }
      />
    </div>
  );
}
