// 画布视图（design.md §5.1）：单容器 translate+scale 的无限画布。
// 交互：空白左键拖拽 = 平移；Ctrl+左键拖拽 = 框选（世界坐标矩形相交命中）；
// 卡片 / 组上拖拽 = 移动（多选整体动，组框带动成员）；滚轮以指针为中心缩放（10%–300%）；
// 「回到内容」按全部项包围盒适配视口。拖拽期间 rAF 节流驱动本地副本，pointerup 结算
// 组成员关系（几何判定在这里完成，hook 只存值）。
//
// 白板手绘层（任务 12-01-canvas-whiteboard design.md §5.1）：工具四模式
// select / pen / eraser / text 由 useStrokes 持有；非 select 模式下
// 空格按住拖拽或中键拖拽 = 平移、Esc 退回 select、卡片不响应拖拽（绘制优先，
// 事件穿透到背景起笔）。笔画 SVG 层渲染于卡片层之下（PRD D7 表面注记语义），
// 按颜色 + 线宽分组合并 path；text 型用 SVG <text>，编辑态才挂 textarea。

import { useEffect, useMemo, useRef, useState } from "react";
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import {
  useCanvas,
  useNoteCards,
  useStrokes,
  TEXT_FONT_SIZE,
  type CanvasMembershipEntry,
} from "../hooks";
import {
  buildShapePoints,
  CANVAS_GROUP_SIZE,
  CANVAS_NOTE_SIZE,
  findFreeSpot,
  fitItemsInViewport,
  normalizeRect,
  pointInRect,
  pointToPolylineDistance,
  rectsIntersect,
  screenToWorld,
  simplifyPoints,
  zoomAtPointer,
  type Point,
  type Rect,
  type ShapeKind,
  type Size,
  type Viewport,
  type WorldPoint,
} from "../lib/canvasMath";
import { STATUS_LABELS } from "../lib/constants";
import { loadCanvasViewport, saveCanvasViewport } from "../lib/canvasViewportStorage";
import type { CanvasItem, CanvasStroke, NoteGridItem, NoteStatus } from "../lib/types";
import { CanvasGroupBox } from "./CanvasGroupBox";
import { CanvasNoteCard } from "./CanvasNoteCard";
import { CanvasToolbar } from "./CanvasToolbar";
import { ArchiveIcon, DraftIcon } from "./Icons";
import { TagInput } from "./TagInput";
import { matchesShortcut } from "../hooks/useShortcuts";

interface CanvasViewProps {
  /** 当前画布 id（多画布：读写均绑定该画布，切换由 App 传不同 prop 驱动重载） */
  canvasId: string;
  /** 画布名（工具条标题与空态/错误文案使用；列表未就绪时回退「画布」） */
  canvasName: string | null;
  canvasTags: string[];
  canvasStatus: NoteStatus;
  onUpdateCanvasMeta: (patch: { tags?: string[]; status?: NoteStatus }) => void;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  onBackToList?: () => void;
  onOpenNote: (id: string) => void;
}

type CursorMode = "default" | "pan" | "box" | "items" | "stroke" | "shape" | "erase" | "text";

type Interaction =
  | { mode: "pan"; lastClient: Point }
  | {
      mode: "box";
      startClient: Point;
      startWorld: Point;
      currentWorld: Point;
      additive: boolean;
      baseSelection: Set<string>;
    }
  | {
      mode: "items";
      /** 直接拖动的选中项（成员结算只对这些 note 型项做） */
      directIds: string[];
      /** 随组框一起动的成员（不参与成员结算） */
      implicitIds: string[];
      startClient: Point;
      startWorld: Point;
      lastWorld: Point;
      startPositions: Map<string, Point>;
      began: boolean;
    }
  | {
      mode: "stroke";
      /** 采样的世界坐标点列（pointerup 后抽稀成笔） */
      points: Point[];
      /** 上次采点的屏幕坐标（≥ 2px 才记点） */
      lastClient: Point;
      color: string;
      width: number;
    }
  | {
      mode: "shape";
      shapeKind: ShapeKind;
      startClient: Point;
      startWorld: Point;
      currentWorld: Point;
      constrain: boolean;
      color: string;
      width: number;
    }
  | { mode: "erase" }
  | { mode: "textPlace"; startClient: Point };

/** 拖动位移超过该阈值（屏幕像素）才置顶并开始移动，避免把点击当成拖拽 */
const DRAG_THRESHOLD_PX = 4;

/** 画笔采点最小间距（屏幕像素，design.md §5.1） */
const STROKE_SAMPLE_PX = 2;

/** 松手抽稀阈值（世界单位，design.md §5.1：RDP ε=1.2） */
const STROKE_SIMPLIFY_EPSILON = 1.2;

/** 橡皮命中基础半径（屏幕像素，随缩放换算世界单位） */
const ERASER_HIT_PX = 8;

/** text 型降级渲染的最小缩放（k < 0.3 跳过文字渲染，design.md §5.3） */
const TEXT_MIN_RENDER_SCALE = 0.3;

/** 文字输入框宽度（世界坐标单位） */
const TEXT_EDITOR_WIDTH = 240;

const INITIAL_VIEWPORT: Viewport = { x: 240, y: 160, scale: 1 };

function itemRect(item: CanvasItem): Rect {
  return { x: item.x, y: item.y, width: item.width, height: item.height };
}

/** 文字编辑草稿（世界坐标定位；strokeId = null 表示新建，否则为再编辑） */
interface TextDraft {
  strokeId: string | null;
  world: Point;
  value: string;
  color: string;
  fontSize: number;
}

/** 绘制中的实时笔画（临时渲染态，松手成笔后清空） */
interface LiveStroke {
  color: string;
  width: number;
  points: Point[];
}

/** 笔画点列 → SVG path d（M/L 指令；首点重复一次 L，配合 round cap 使单点渲染为圆点） */
function strokePathD(points: WorldPoint[]): string {
  const first = points[0];
  if (!first) {
    return "";
  }
  let d = `M${first[0]} ${first[1]} L${first[0]} ${first[1]}`;
  for (const point of points.slice(1)) {
    d += ` L${point[0]} ${point[1]}`;
  }
  return d;
}

/** 无限画布工作视图。 */
export function CanvasView({
  canvasId,
  canvasName,
  canvasTags,
  canvasStatus,
  onUpdateCanvasMeta,
  isFocusMode,
  onToggleFocusMode,
  onBackToList,
  onOpenNote,
}: CanvasViewProps): JSX.Element {
  const [tagDraft, setTagDraft] = useState("");
  const canvas = useCanvas(canvasId);
  // 白板笔画状态中枢（工具模式 / 撤销栈 / 防抖保存，守卫与 useCanvas 同款）
  const board = useStrokes(canvasId);
  const { tool, setTool, undo: undoStrokes, redo: redoStrokes } = board;
  // 「从库中添加」候选：卡片列表（含标签，支持标题/标签搜索），与网格视图同源
  const cardsQuery = useNoteCards();
  const {
    items,
    selectedIds,
    isLoading,
    isSaving,
    saveError,
    loadError,
    getItems,
    setSelection,
    clearSelection,
    bringToFront,
    moveItems,
    endDrag,
    settleMembership,
    setGroupTitle,
    setGroupColor,
    createNoteItem,
    createGroup,
    deleteItems,
  } = canvas;

  const viewportElRef = useRef<HTMLDivElement>(null);
  const interactionRef = useRef<Interaction | null>(null);
  const frameRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<(() => void) | null>(null);
  const didInitialFitRef = useRef(false);
  const lastViewportSizeRef = useRef<Size | null>(null);
  /** 空格按住状态（白板模式下按住拖拽 = 平移） */
  const spaceHeldRef = useRef(false);
  /** 最新工具模式（window 级键盘监听内读取，避免闭包旧态） */
  const toolRef = useRef(tool);

  const [viewport, setViewport] = useState<Viewport>(INITIAL_VIEWPORT);
  const viewportRef = useRef<Viewport>(INITIAL_VIEWPORT);
  const [boxRect, setBoxRect] = useState<Rect | null>(null);
  const [cursorMode, setCursorMode] = useState<CursorMode>("default");
  /** 橡皮悬停命中的笔画 id（高亮提示，PRD R2） */
  const [hoverStrokeId, setHoverStrokeId] = useState<string | null>(null);
  /** 绘制中的实时笔画 */
  const [liveStroke, setLiveStroke] = useState<LiveStroke | null>(null);
  /** 行内文字编辑草稿 */
  const [textDraft, setTextDraft] = useState<TextDraft | null>(null);
  const textDraftRef = useRef<TextDraft | null>(null);

  useEffect(() => {
    viewportRef.current = viewport;
  }, [viewport]);

  // ---------------------------------------------------------------------------
  // 恢复上次视口；首次进入时才适配全部内容。
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (didInitialFitRef.current || isLoading) {
      return;
    }
    const size = getViewportSize();
    if (!size) {
      return;
    }
    didInitialFitRef.current = true;
    lastViewportSizeRef.current = size;
    let restored: Viewport | null = null;
    try {
      restored = loadCanvasViewport(window.localStorage, canvasId, size);
    } catch {
      // 存储不可用时沿用首次进入的适配行为。
    }
    const initial = restored ?? fitItemsInViewport(items.map(itemRect), size);
    viewportRef.current = initial;
    setViewport(initial);
  }, [canvasId, isLoading, items]);

  // 平移和缩放期间防抖写入；切换页面或退出应用时立即保存最后视角。
  useEffect(() => {
    if (!didInitialFitRef.current) return;
    const timer = window.setTimeout(() => {
      const size = getViewportSize() ?? lastViewportSizeRef.current;
      if (!size) return;
      lastViewportSizeRef.current = size;
      try { saveCanvasViewport(window.localStorage, canvasId, viewportRef.current, size); } catch { /* 存储不可用 */ }
    }, 250);
    return () => window.clearTimeout(timer);
  }, [canvasId, viewport]);

  useEffect(() => {
    const el = viewportElRef.current;
    const observer = typeof ResizeObserver === "undefined" || !el ? null : new ResizeObserver(() => {
      const size = getViewportSize();
      if (size) lastViewportSizeRef.current = size;
    });
    if (el) observer?.observe(el);
    const flush = () => {
      if (!didInitialFitRef.current) return;
      const size = getViewportSize() ?? lastViewportSizeRef.current;
      if (!size) return;
      try { saveCanvasViewport(window.localStorage, canvasId, viewportRef.current, size); } catch { /* 存储不可用 */ }
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      observer?.disconnect();
      flush();
    };
  }, [canvasId]);

  useEffect(() => {
    toolRef.current = tool;
  }, [tool]);

  // 切离橡皮模式时清除悬停高亮
  useEffect(() => {
    if (tool !== "eraser") {
      setHoverStrokeId(null);
    }
  }, [tool]);

  const groups = useMemo(
    () => items.filter((item) => item.itemType === "group"),
    [items],
  );
  const noteCards = useMemo(
    () => items.filter((item) => item.itemType === "note"),
    [items],
  );
  // 失效项：仅 note 型（组型 noteExists 恒为 false，不可计入「清理失效项」，
  // 否则组框会被误删——后端 get_items 对组返回 note_exists=false）
  const staleItems = useMemo(
    () => items.filter((item) => item.itemType === "note" && !item.noteExists),
    [items],
  );

  /** 已在画布上的笔记 id（「从库中添加」候选排除，供工具条使用） */
  const onCanvasNoteIds = useMemo(
    () =>
      new Set(
        items
          .map((item) => item.noteId)
          .filter((id): id is string => id !== null),
      ),
    [items],
  );

  // ---------------------------------------------------------------------------
  // 笔画渲染数据：path 型按「颜色 + 线宽」分组合并 d 指令（design.md §5.3，
  // 线宽属于 path 属性，同色不同宽需分组，故键为 color|width）；text 型单列
  // ---------------------------------------------------------------------------
  const strokeGroups = useMemo(() => {
    const map = new Map<string, { color: string; width: number; paths: string[] }>();
    for (const stroke of board.strokes) {
      if (stroke.kind !== "path" || !stroke.points || stroke.points.length === 0) {
        continue;
      }
      const key = `${stroke.color}|${stroke.width}`;
      let entry = map.get(key);
      if (!entry) {
        entry = { color: stroke.color, width: stroke.width, paths: [] };
        map.set(key, entry);
      }
      entry.paths.push(strokePathD(stroke.points));
    }
    return [...map.entries()].map(([key, value]) => ({ key, ...value }));
  }, [board.strokes]);

  const textStrokes = useMemo(
    () =>
      board.strokes.filter(
        (stroke) => stroke.kind === "text" && (stroke.text ?? "") !== "",
      ),
    [board.strokes],
  );

  const hoverStroke =
    hoverStrokeId !== null
      ? board.strokes.find((stroke) => stroke.id === hoverStrokeId) ?? null
      : null;

  const relativeClient = (event: { clientX: number; clientY: number }): Point | null => {
    const el = viewportElRef.current;
    if (!el) {
      return null;
    }
    const rect = el.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const getViewportSize = (): Size | null => {
    const el = viewportElRef.current;
    if (!el) {
      return null;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0
      ? { width: rect.width, height: rect.height }
      : null;
  };

  // ---------------------------------------------------------------------------
  // 滚轮缩放：原生非 passive 监听（React onWheel 为 passive，无法 preventDefault）；
  // 所有模式下滚轮缩放保留（design.md §5.1）
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const el = viewportElRef.current;
    if (!el) {
      return;
    }
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const pointer = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      setViewport((vp) =>
        zoomAtPointer(vp, pointer, vp.scale * Math.exp(-event.deltaY * 0.002)),
      );
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, []);

  // ---------------------------------------------------------------------------
  // 空格按住跟踪（白板模式平移修饰键）：输入框 / 按钮聚焦时不抢占
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const isFreeTarget = (target: EventTarget | null): boolean => {
      const el = target as HTMLElement | null;
      if (!el || el === document.body) {
        return true;
      }
      return !(
        el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "BUTTON" ||
        el.isContentEditable
      );
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.code !== "Space" || event.repeat) {
        return;
      }
      if (!isFreeTarget(event.target)) {
        return;
      }
      spaceHeldRef.current = true;
      if (toolRef.current !== "select") {
        event.preventDefault();
      }
    };
    const handleKeyUp = (event: globalThis.KeyboardEvent) => {
      if (event.code === "Space") {
        spaceHeldRef.current = false;
      }
    };
    // 窗口失焦时复位（避免按住空格切窗后状态卡住）
    const handleBlur = () => {
      spaceHeldRef.current = false;
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  // ---------------------------------------------------------------------------
  // Esc：退回 select 模式 / 清空选中（输入框聚焦时不抢）
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (toolRef.current !== "select") {
        setTool("select");
      }
      clearSelection();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [clearSelection, setTool]);

  // ---------------------------------------------------------------------------
  // 撤销 / 重做快捷键（PRD D6：Ctrl+Z / Ctrl+Y，Ctrl+Shift+Z 亦作重做）。
  // 仅白板模式激活时消费（select 模式不劫持），输入框聚焦时不抢。
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (toolRef.current === "select") {
        return;
      }
      if (matchesShortcut(event, "canvas-undo")) {
        event.preventDefault();
        undoStrokes();
      } else if (matchesShortcut(event, "canvas-redo")) {
        event.preventDefault();
        redoStrokes();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [undoStrokes, redoStrokes]);

  // ---------------------------------------------------------------------------
  // 白板命中检测（橡皮擦除 / 文字双击编辑共用）
  // ---------------------------------------------------------------------------
  const findStrokeHit = (world: Point): CanvasStroke | null => {
    const scale = viewportRef.current.scale;
    // 逆序遍历（z 高的先命中；本地新增笔画排在数组末尾即更高 z）
    const all = board.getStrokes();
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const stroke = all[i];
      if (!stroke) {
        continue;
      }
      if (stroke.kind === "path" && stroke.points && stroke.points.length > 0) {
        const threshold = Math.max(ERASER_HIT_PX / scale, stroke.width);
        if (
          pointToPolylineDistance([world.x, world.y], stroke.points) <= threshold
        ) {
          return stroke;
        }
      } else if (stroke.kind === "text" && (stroke.text ?? "") !== "") {
        // 文字节点按包围盒命中（含少量外扩；v1 无选中语义，擦除是唯一删除文字途径）
        const pad = 4 / scale;
        if (
          pointInRect(world, {
            x: stroke.x - pad,
            y: stroke.y - pad,
            width: stroke.w + pad * 2,
            height: stroke.h + pad * 2,
          })
        ) {
          return stroke;
        }
      }
    }
    return null;
  };

  /** 橡皮擦除指针下的笔画（命中即整笔删除并入撤销栈；一次事件可能压中多笔） */
  const eraseAtWorld = (world: Point): void => {
    // 循环命中删除：deleteStroke 同步更新本地副本，下一轮 findStrokeHit 不会复返回同笔；
    // erased 集合兜底防死循环
    const erased = new Set<string>();
    for (;;) {
      const hit = findStrokeHit(world);
      if (!hit || erased.has(hit.id)) {
        break;
      }
      erased.add(hit.id);
      board.deleteStroke(hit.id);
    }
  };

  // ---------------------------------------------------------------------------
  // 文字草稿：ref 镜像保证 blur / Enter 回调读到同步最新值
  // ---------------------------------------------------------------------------
  const openTextDraft = (draft: TextDraft): void => {
    textDraftRef.current = draft;
    setTextDraft(draft);
  };

  const closeTextDraft = (): void => {
    textDraftRef.current = null;
    setTextDraft(null);
  };

  const commitTextDraft = (): void => {
    const draft = textDraftRef.current;
    if (!draft) {
      return;
    }
    closeTextDraft();
    const text = draft.value.trim();
    // 空内容 = 取消（不产生笔画）
    if (text === "") {
      return;
    }
    if (draft.strokeId) {
      board.updateTextStroke(draft.strokeId, text);
    } else {
      board.addTextStroke(
        draft.world.x,
        draft.world.y,
        text,
        draft.color,
        draft.fontSize,
      );
    }
  };

  const updateTextDraftValue = (value: string): void => {
    const current = textDraftRef.current;
    if (!current) {
      return;
    }
    const next = { ...current, value };
    textDraftRef.current = next;
    setTextDraft(next);
  };

  // ---------------------------------------------------------------------------
  // 指针交互状态机
  // ---------------------------------------------------------------------------
  const applyMove = (
    interaction: Interaction,
    client: Point,
    shiftKey: boolean,
  ): void => {
    if (interaction.mode === "pan") {
      const dx = client.x - interaction.lastClient.x;
      const dy = client.y - interaction.lastClient.y;
      interaction.lastClient = client;
      setViewport((vp) => ({ ...vp, x: vp.x + dx, y: vp.y + dy }));
      return;
    }
    if (interaction.mode === "box") {
      interaction.currentWorld = screenToWorld(client, viewportRef.current);
      setBoxRect(normalizeRect(interaction.startClient, client));
      return;
    }
    if (interaction.mode === "stroke") {
      // 画笔采点：距上点 ≥ 2px（屏幕）才记（design.md §5.1）
      const dx = client.x - interaction.lastClient.x;
      const dy = client.y - interaction.lastClient.y;
      if (dx * dx + dy * dy < STROKE_SAMPLE_PX * STROKE_SAMPLE_PX) {
        return;
      }
      interaction.lastClient = client;
      interaction.points.push(screenToWorld(client, viewportRef.current));
      setLiveStroke({
        color: interaction.color,
        width: interaction.width,
        points: [...interaction.points],
      });
      return;
    }
    if (interaction.mode === "shape") {
      interaction.currentWorld = screenToWorld(client, viewportRef.current);
      interaction.constrain = shiftKey;
      const shapePts = buildShapePoints(
        interaction.shapeKind,
        interaction.startWorld,
        interaction.currentWorld,
        { constrain: shiftKey },
      );
      setLiveStroke(
        shapePts.length > 0
          ? {
              color: interaction.color,
              width: interaction.width,
              points: shapePts.map(([x, y]) => ({ x, y })),
            }
          : null,
      );
      return;
    }
    if (interaction.mode === "erase") {
      eraseAtWorld(screenToWorld(client, viewportRef.current));
      return;
    }
    // textPlace：无 move 行为（pointerup 按位移判定是否落点）
    if (interaction.mode === "textPlace") {
      return;
    }
    // items：世界坐标增量驱动本地副本
    const world = screenToWorld(client, viewportRef.current);
    interaction.lastWorld = world;
    if (!interaction.began) {
      const movedPx = Math.hypot(
        client.x - interaction.startClient.x,
        client.y - interaction.startClient.y,
      );
      if (movedPx < DRAG_THRESHOLD_PX) {
        return;
      }
      interaction.began = true;
      bringToFront([...interaction.directIds, ...interaction.implicitIds]);
    }
    const dx = world.x - interaction.startWorld.x;
    const dy = world.y - interaction.startWorld.y;
    const entries: { id: string; x: number; y: number }[] = [];
    for (const id of [...interaction.directIds, ...interaction.implicitIds]) {
      const base = interaction.startPositions.get(id);
      if (base) {
        entries.push({ id, x: base.x + dx, y: base.y + dy });
      }
    }
    moveItems(entries);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const interaction = interactionRef.current;
    if (!interaction) {
      // 橡皮模式悬停命中高亮（PRD R2；无按下时不删除）
      if (tool === "eraser") {
        const client = relativeClient(event);
        if (client) {
          const hit = findStrokeHit(screenToWorld(client, viewportRef.current));
          setHoverStrokeId(hit?.id ?? null);
        }
      }
      return;
    }
    if (interaction.mode === "erase") {
      // 擦除进行中清除悬停高亮
      if (hoverStrokeId !== null) {
        setHoverStrokeId(null);
      }
    }
    const client = relativeClient(event);
    if (!client) {
      return;
    }
    const shiftKey = event.shiftKey;
    // rAF 节流：一帧最多应用一次
    pendingMoveRef.current = () => applyMove(interaction, client, shiftKey);
    if (frameRef.current === null) {
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = null;
        const apply = pendingMoveRef.current;
        pendingMoveRef.current = null;
        apply?.();
      });
    }
  };

  /** 结束交互：应用未决 move、复位指针捕获与光标，返回交互描述 */
  const finishInteraction = (): Interaction | null => {
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    const interaction = interactionRef.current;
    interactionRef.current = null;
    const apply = pendingMoveRef.current;
    pendingMoveRef.current = null;
    apply?.();
    setCursorMode("default");
    return interaction;
  };

  const beginPan = (client: Point): void => {
    interactionRef.current = { mode: "pan", lastClient: client };
    setCursorMode("pan");
  };

  const capturePointer = (pointerId: number): void => {
    try {
      viewportElRef.current?.setPointerCapture(pointerId);
    } catch {
      // 指针捕获失败不阻塞交互
    }
  };

  const handleBackgroundPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    const client = relativeClient(event);
    if (!client) {
      return;
    }

    // 中键拖拽平移：仅白板模式（select 模式保持既有行为不变，design.md §5.1）
    if (event.button === 1) {
      if (tool === "select") {
        return;
      }
      event.preventDefault();
      capturePointer(event.pointerId);
      beginPan(client);
      return;
    }
    if (event.button !== 0) {
      return;
    }

    // ---- 白板模式路由（design.md §5.1 状态机）----
    if (tool !== "select") {
      // 空格按住 = 平移
      if (spaceHeldRef.current) {
        capturePointer(event.pointerId);
        beginPan(client);
        return;
      }
      capturePointer(event.pointerId);
      if (tool === "pen") {
        // 卡片上方也起笔（绘制优先，PRD R2）
        const world = screenToWorld(client, viewportRef.current);
        interactionRef.current = {
          mode: "stroke",
          points: [world],
          lastClient: client,
          color: board.penColor,
          width: board.penWidthValue,
        };
        setLiveStroke({
          color: board.penColor,
          width: board.penWidthValue,
          points: [world],
        });
        setCursorMode("stroke");
        return;
      }
      if (tool === "shape") {
        const world = screenToWorld(client, viewportRef.current);
        interactionRef.current = {
          mode: "shape",
          shapeKind: board.shapeKind,
          startClient: client,
          startWorld: world,
          currentWorld: world,
          constrain: event.shiftKey,
          color: board.penColor,
          width: board.penWidthValue,
        };
        setLiveStroke(null);
        setCursorMode("shape");
        return;
      }
      if (tool === "eraser") {
        setHoverStrokeId(null);
        interactionRef.current = { mode: "erase" };
        setCursorMode("erase");
        // 按下即命中删除（点击删单笔，拖过删多笔）
        eraseAtWorld(screenToWorld(client, viewportRef.current));
        return;
      }
      // text：记录点击起点，pointerup 未拖动即落点创建
      interactionRef.current = { mode: "textPlace", startClient: client };
      setCursorMode("text");
      return;
    }

    // ---- select 模式：既有行为不变 ----
    capturePointer(event.pointerId);
    if (event.ctrlKey || event.metaKey) {
      const world = screenToWorld(client, viewportRef.current);
      interactionRef.current = {
        mode: "box",
        startClient: client,
        startWorld: world,
        currentWorld: world,
        additive: event.shiftKey,
        baseSelection: selectedIds,
      };
      setBoxRect(normalizeRect(client, client));
      setCursorMode("box");
    } else {
      beginPan(client);
      if (selectedIds.size > 0) {
        clearSelection();
      }
    }
  };

  const handleItemPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
    item: CanvasItem,
  ): void => {
    // 白板模式下卡片不响应拖拽：不拦截事件，穿透到背景起笔（PRD R2 绘制优先）
    if (tool !== "select") {
      return;
    }
    if (event.button !== 0) {
      return;
    }
    event.stopPropagation();
    capturePointer(event.pointerId);
    const client = relativeClient(event);
    if (!client) {
      return;
    }

    // 选择逻辑：shift/ctrl 点选追加，普通点击单选或保持多选
    const additive = event.shiftKey || event.ctrlKey || event.metaKey;
    let directIds: string[];
    if (additive) {
      const next = new Set(selectedIds);
      if (next.has(item.id)) {
        next.delete(item.id);
      } else {
        next.add(item.id);
      }
      setSelection([...next]);
      directIds = [...next];
    } else if (selectedIds.has(item.id)) {
      directIds = [...selectedIds];
    } else {
      setSelection([item.id]);
      directIds = [item.id];
    }

    // 拖组框带动全部成员（成员相对位置保持）；组不可嵌套，成员结算只看 note 型
    const directSet = new Set(directIds);
    const implicitIds: string[] = [];
    const allItems = getItems();
    for (const group of allItems) {
      if (group.itemType === "group" && directSet.has(group.id)) {
        for (const member of allItems) {
          if (member.parentGroupId === group.id && !directSet.has(member.id)) {
            implicitIds.push(member.id);
          }
        }
      }
    }

    const allIds = [...directIds, ...implicitIds];
    const startPositions = new Map<string, Point>();
    for (const entry of allItems) {
      if (allIds.includes(entry.id)) {
        startPositions.set(entry.id, { x: entry.x, y: entry.y });
      }
    }
    const world = screenToWorld(client, viewportRef.current);
    interactionRef.current = {
      mode: "items",
      directIds,
      implicitIds,
      startClient: client,
      startWorld: world,
      lastWorld: world,
      startPositions,
      began: false,
    };
    setCursorMode("items");
  };

  const releaseCapture = (event: ReactPointerEvent<HTMLDivElement>): void => {
    try {
      viewportElRef.current?.releasePointerCapture(event.pointerId);
    } catch {
      // 捕获可能已自动释放
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const interaction = finishInteraction();
    releaseCapture(event);
    if (!interaction) {
      return;
    }

    if (interaction.mode === "box") {
      const worldRect = normalizeRect(interaction.startWorld, interaction.currentWorld);
      const hitIds = getItems()
        .filter((item) => rectsIntersect(worldRect, itemRect(item)))
        .map((item) => item.id);
      const finalSelection = interaction.additive
        ? [...new Set([...interaction.baseSelection, ...hitIds])]
        : hitIds;
      setSelection(finalSelection);
      setBoxRect(null);
      return;
    }

    if (interaction.mode === "items" && interaction.began) {
      // 成员几何结算：直接拖动的 note 型项按中心点落入的组（z 最高者）结算进/出
      const delta = {
        x: interaction.lastWorld.x - interaction.startWorld.x,
        y: interaction.lastWorld.y - interaction.startWorld.y,
      };
      const itemsNow = getItems();
      const entries: CanvasMembershipEntry[] = [];
      for (const id of interaction.directIds) {
        const item = itemsNow.find((candidate) => candidate.id === id);
        if (!item || item.itemType !== "note") {
          continue;
        }
        const base = interaction.startPositions.get(id);
        if (!base) {
          continue;
        }
        const center: Point = {
          x: base.x + delta.x + item.width / 2,
          y: base.y + delta.y + item.height / 2,
        };
        let target: CanvasItem | null = null;
        for (const group of itemsNow) {
          if (group.itemType === "group" && pointInRect(center, itemRect(group))) {
            if (!target || group.z > target.z) {
              target = group;
            }
          }
        }
        const targetId = target?.id ?? null;
        if ((item.parentGroupId ?? null) !== targetId) {
          entries.push({ id, parentGroupId: targetId });
        }
      }
      settleMembership(entries);
      endDrag();
      return;
    }

    if (interaction.mode === "stroke") {
      // 松手成笔：抽稀（ε=1.2 世界单位）后交 hook 定 id / 包围盒 / z 并入撤销栈
      setLiveStroke(null);
      if (interaction.points.length === 0) {
        return;
      }
      const tuples: WorldPoint[] = interaction.points.map((p) => [p.x, p.y]);
      const simplified = simplifyPoints(tuples, STROKE_SIMPLIFY_EPSILON);
      if (simplified.length === 0) {
        return;
      }
      board.addPathStroke(simplified, interaction.color, interaction.width);
      return;
    }

    if (interaction.mode === "shape") {
      setLiveStroke(null);
      const client = relativeClient(event);
      if (client) {
        const movedPx = Math.hypot(
          client.x - interaction.startClient.x,
          client.y - interaction.startClient.y,
        );
        if (movedPx < DRAG_THRESHOLD_PX) {
          return;
        }
      }
      const endWorld = client
        ? screenToWorld(client, viewportRef.current)
        : interaction.currentWorld;
      const points = buildShapePoints(
        interaction.shapeKind,
        interaction.startWorld,
        endWorld,
        { constrain: event.shiftKey },
      );
      if (points.length >= 2) {
        board.addPathStroke(points, interaction.color, interaction.width);
      }
      return;
    }

    if (interaction.mode === "textPlace") {
      const client = relativeClient(event);
      if (!client) {
        return;
      }
      const movedPx = Math.hypot(
        client.x - interaction.startClient.x,
        client.y - interaction.startClient.y,
      );
      if (movedPx >= DRAG_THRESHOLD_PX) {
        return;
      }
      const world = screenToWorld(client, viewportRef.current);
      openTextDraft({
        strokeId: null,
        world,
        value: "",
        color: board.penColor,
        fontSize: TEXT_FONT_SIZE,
      });
    }
    // erase：无需收尾（悬停高亮随下次 move 恢复）
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const interaction = finishInteraction();
    releaseCapture(event);
    if (interaction?.mode === "items" && interaction.began) {
      endDrag();
    }
    if (interaction?.mode === "box") {
      setBoxRect(null);
    }
    if (interaction?.mode === "stroke" || interaction?.mode === "shape") {
      setLiveStroke(null);
    }
  };

  // ---------------------------------------------------------------------------
  // 双击空白（select 模式）：命中文字节点 → 再编辑（PRD R2「双击已有点可改」）
  // ---------------------------------------------------------------------------
  const handleBackgroundDoubleClick = (
    event: ReactMouseEvent<HTMLDivElement>,
  ): void => {
    if (toolRef.current !== "select") {
      return;
    }
    const client = relativeClient(event);
    if (!client) {
      return;
    }
    const world = screenToWorld(client, viewportRef.current);
    const all = board.getStrokes();
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const stroke = all[i];
      if (!stroke || stroke.kind !== "text" || (stroke.text ?? "") === "") {
        continue;
      }
      const pad = 4;
      if (
        pointInRect(world, {
          x: stroke.x - pad,
          y: stroke.y - pad,
          width: stroke.w + pad * 2,
          height: stroke.h + pad * 2,
        })
      ) {
        openTextDraft({
          strokeId: stroke.id,
          world: { x: stroke.x, y: stroke.y },
          value: stroke.text ?? "",
          color: stroke.color,
          fontSize: stroke.width,
        });
        return;
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 工具条动作
  // ---------------------------------------------------------------------------
  const handleFit = (): void => {
    const size = getViewportSize();
    if (!size) {
      return;
    }
    setViewport(fitItemsInViewport(getItems().map(itemRect), size));
  };

  const handleCreateGroup = (): void => {
    const size = getViewportSize();
    if (!size) {
      return;
    }
    const centerWorld = screenToWorld(
      { x: size.width / 2, y: size.height / 2 },
      viewportRef.current,
    );
    const spot = findFreeSpot(getItems().map(itemRect), CANVAS_GROUP_SIZE, centerWorld);
    void createGroup(spot.x, spot.y, CANVAS_GROUP_SIZE.width, CANVAS_GROUP_SIZE.height);
  };

  const handleUngroup = (groupId: string): void => {
    const members = getItems().filter((item) => item.parentGroupId === groupId);
    settleMembership(
      members.map((member) => ({ id: member.id, parentGroupId: null })),
    );
  };

  const handleDeleteGroup = (groupId: string): void => {
    void deleteItems([groupId]);
  };

  const handleRemoveCard = (item: CanvasItem): void => {
    void deleteItems([item.id]);
  };

  const handleOpenNote = (item: CanvasItem): void => {
    if (item.noteExists && item.noteId) {
      onOpenNote(item.noteId);
    }
  };

  /** 卡片双击打开编辑器：仅 select 模式（白板模式下双击是画点，不打断书写） */
  const handleOpenFromCard = (item: CanvasItem): void => {
    if (toolRef.current === "select") {
      handleOpenNote(item);
    }
  };

  const handleCleanupStale = (): void => {
    void deleteItems(staleItems.map((item) => item.id));
  };

  const handleAddFromLibrary = async (note: NoteGridItem): Promise<void> => {
    const size = getViewportSize();
    if (!size) {
      return;
    }
    const centerWorld = screenToWorld(
      { x: size.width / 2, y: size.height / 2 },
      viewportRef.current,
    );
    const spot = findFreeSpot(getItems().map(itemRect), CANVAS_NOTE_SIZE, centerWorld);
    try {
      await createNoteItem(note.id, spot.x, spot.y);
    } catch {
      // 创建失败保持弹层打开（由工具条控制），用户可重试
      return;
    }
  };

  const cursorClass =
    cursorMode === "box" ||
    cursorMode === "stroke" ||
    cursorMode === "shape" ||
    cursorMode === "erase"
      ? "cursor-crosshair"
      : cursorMode === "items" || cursorMode === "pan"
        ? "cursor-grabbing"
        : cursorMode === "text" || tool === "text"
          ? "cursor-text"
          : tool === "select"
            ? "cursor-grab"
            : "cursor-crosshair";

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-canvas select-none">
      <CanvasToolbar
        canvasName={canvasName}
        isFocusMode={isFocusMode}
        onToggleFocusMode={onToggleFocusMode}
        onBackToList={onBackToList}
        itemCount={items.length}
        isSaving={isSaving || board.isSaving}
        saveError={saveError}
        strokesSaveError={board.saveError}
        loadErrorMessage={loadError ? loadError.message : null}
        scale={viewport.scale}
        staleCount={staleItems.length}
        onFit={handleFit}
        onCreateGroup={handleCreateGroup}
        onCleanupStale={handleCleanupStale}
        libraryNotes={cardsQuery.data ?? []}
        onCanvasNoteIds={onCanvasNoteIds}
        onAddFromLibrary={handleAddFromLibrary}
        tool={tool}
        onToolChange={board.setTool}
        shapeKind={board.shapeKind}
        onShapeKindChange={board.setShapeKind}
        penColor={board.penColor}
        onPenColorChange={board.setPenColor}
        penWidthLevel={board.penWidthLevel}
        onPenWidthChange={board.setPenWidthLevel}
        canUndo={board.canUndo}
        canRedo={board.canRedo}
        onUndo={board.undo}
        onRedo={board.redo}
      />

      {/* 元数据栏：状态切换 + 公用标签编辑器 */}
      <div className="select-text flex flex-wrap items-center gap-3 border-b border-border-subtle bg-list/40 px-4 py-1.5">
        <button
          type="button"
          onClick={() =>
            onUpdateCanvasMeta({
              status: canvasStatus === "archived" ? "draft" : "archived",
            })
          }
          title={canvasStatus === "archived" ? "已归档，点击转为草稿" : "草稿，点击设为已归档"}
          aria-label={canvasStatus === "archived" ? "转为草稿" : "设为已归档"}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors ${
            canvasStatus === "archived"
              ? "border-border bg-subtle text-fg-secondary hover:bg-hover hover:text-fg"
              : "border-border-subtle bg-elevated text-fg-muted hover:border-accent/40 hover:text-accent"
          }`}
        >
          {canvasStatus === "archived" ? <ArchiveIcon size={12} /> : <DraftIcon size={12} />}
          <span>{STATUS_LABELS[canvasStatus]}</span>
        </button>
        <div className="min-w-[200px] flex-1">
          <TagInput
            tags={canvasTags}
            onTagsChange={(nextTags) => onUpdateCanvasMeta({ tags: nextTags })}
            draft={tagDraft}
            onDraftChange={setTagDraft}
          />
        </div>
      </div>

      {/* 视口：单容器 translate + scale */}
      <div
        ref={viewportElRef}
        onPointerDown={handleBackgroundPointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onDoubleClick={handleBackgroundDoubleClick}
        onContextMenu={(event) => event.preventDefault()}
        className={`relative min-h-0 flex-1 overflow-hidden bg-canvas ${cursorClass}`}
      >
        <div
          className="absolute left-0 top-0 h-0 w-0"
          style={{
            transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
            transformOrigin: "0 0",
          }}
        >
          {/* 笔画层：渲染于卡片层之下（PRD D7 表面注记语义；pointer-events-none，
              橡皮 / 双击命中用几何计算而非 DOM 事件） */}
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute left-0 top-0 overflow-visible"
            width={1}
            height={1}
          >
            {strokeGroups.map((group) => (
              <path
                key={group.key}
                d={group.paths.join(" ")}
                fill="none"
                stroke={group.color}
                strokeWidth={group.width}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ))}
            {/* 橡皮悬停命中高亮（加宽半透明描一遍） */}
            {hoverStroke?.points && hoverStroke.points.length > 0 ? (
              <path
                d={strokePathD(hoverStroke.points)}
                fill="none"
                stroke={hoverStroke.color}
                strokeOpacity={0.4}
                strokeWidth={hoverStroke.width + 6 / viewport.scale}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : null}
            {/* 绘制中的实时笔画 */}
            {liveStroke && liveStroke.points.length > 0 ? (
              <path
                d={strokePathD(
                  liveStroke.points.map((p): WorldPoint => [p.x, p.y]),
                )}
                fill="none"
                stroke={liveStroke.color}
                strokeWidth={liveStroke.width}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : null}
            {/* 文字型笔画（k < 0.3 时跳过渲染，design.md §5.3） */}
            {viewport.scale >= TEXT_MIN_RENDER_SCALE
              ? textStrokes.map((stroke) => (
                  <text
                    key={stroke.id}
                    x={stroke.x}
                    y={stroke.y + stroke.width}
                    fill={stroke.color}
                    fontSize={stroke.width}
                  >
                    {(stroke.text ?? "").split("\n").map((line, index) => (
                      <tspan
                        key={index}
                        x={stroke.x}
                        dy={index === 0 ? 0 : stroke.width * 1.4}
                      >
                        {line}
                      </tspan>
                    ))}
                  </text>
                ))
              : null}
          </svg>

          {/* 组框在下层（拖组框带动成员），卡片在上层保证可点 */}
          {groups.map((group) => (
            <CanvasGroupBox
              key={group.id}
              item={group}
              selected={selectedIds.has(group.id)}
              onPointerDown={handleItemPointerDown}
              onTitleCommit={setGroupTitle}
              onColorChange={setGroupColor}
              onUngroup={handleUngroup}
              onDelete={handleDeleteGroup}
            />
          ))}
          {noteCards.map((card) => (
            <CanvasNoteCard
              key={card.id}
              item={card}
              scale={viewport.scale}
              selected={selectedIds.has(card.id)}
              onPointerDown={handleItemPointerDown}
              onOpen={handleOpenFromCard}
              onRemove={handleRemoveCard}
            />
          ))}

          {/* 行内文字编辑器（世界坐标定位，字号 = width；Enter/失焦保存，Esc 取消） */}
          {textDraft ? (
            <textarea
              autoFocus
              value={textDraft.value}
              onChange={(event) => updateTextDraftValue(event.target.value)}
              onBlur={commitTextDraft}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitTextDraft();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  closeTextDraft();
                }
              }}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              aria-label="画布文字内容"
              spellCheck={false}
              rows={1}
              style={{
                left: textDraft.world.x,
                top: textDraft.world.y,
                width: TEXT_EDITOR_WIDTH,
                height: textDraft.fontSize * 1.6,
                fontSize: textDraft.fontSize,
                lineHeight: 1.4,
                color: textDraft.color,
                zIndex: 6000,
              }}
              className="absolute select-text resize-none overflow-hidden rounded-sm border border-accent bg-elevated/85 p-0 leading-snug text-fg focus:outline-none"
            />
          ) : null}
        </div>

        {/* 框选矩形（屏幕坐标覆盖层） */}
        {boxRect ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute rounded-sm border border-accent bg-accent/10"
            style={{
              left: boxRect.x,
              top: boxRect.y,
              width: boxRect.width,
              height: boxRect.height,
            }}
          />
        ) : null}

        {/* 空态提示 */}
        {!isLoading && items.length === 0 ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="-mt-12 text-center">
              <p className="text-sm text-fg-secondary">
                「{canvasName ?? "画布"}」还是空的
              </p>
              <p className="mt-1.5 text-xs text-fg-muted">
                从上方「从库中添加」放入笔记，或在网格视图右键卡片选择「添加到画布」
              </p>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
