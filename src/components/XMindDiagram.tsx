import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  layoutXMind,
  type XMindDirection,
  type XMindNodeBox,
} from "../lib/xmindLayout";
import {
  DIAGRAM_STYLE_OPTIONS,
  isDiagramStyle,
  paletteForBranch,
  softTierFill,
  softTierText,
  SOFT_EDGE_COLOR,
  type DiagramStyle,
} from "../lib/diagramStyles";
import type { OutlineNode, NoteSummary } from "../lib/types";
import { parseInline } from "../lib/markdown";
import { MarkdownPreview } from "./MarkdownPreview";
import { FitIcon, PlusIcon } from "./Icons";

interface XMindDiagramProps {
  nodes: OutlineNode[];
  /** 当前选中节点的正文行号（null = 未选中） */
  selectedLineIndex?: number | null;
  /** 单击节点方块选中；单击空白画布取消（传 null） */
  onNodeSelect?: (lineIndex: number | null) => void;
  /** 拖拽放置：把 dragged 整棵子树挂为 target 的子级（合法性由调用方校验） */
  onNodeReparent?: (draggedLineIndex: number, targetLineIndex: number) => void;
  /** 拖拽候选目标合法性校验（仅合法目标高亮，非法目标放置不动作） */
  isValidDropTarget?: (draggedLineIndex: number, targetLineIndex: number) => boolean;
  /** 容器键盘操作（Enter/Tab/Delete/Alt+↑↓），仅容器自身聚焦时触发 */
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  /** 就地编辑提交：行号 + 整理后的文本（空文本由组件内部视为取消，不会回调） */
  onCommitEdit?: (lineIndex: number, text: string) => void;
  /** 外部丢弃信号（如切换文档）：值变化时未提交的就地编辑直接放弃、不写回 */
  discardEditSignal?: number;
  /** 命令式入口：让指定行节点进入就地编辑（新建节点自动编辑，占位文本可全选） */
  beginEditRef?: {
    current:
      | ((lineIndex: number, initialText: string, selectAll: boolean) => void)
      | null;
  };
}

const EMPTY_NOTES = new Map<string, NoteSummary>();
const ignoreNavigation = () => {};

/** Render rich node content through the same safe Markdown renderer used by notes. */
function DiagramMarkdown({ text, fontSize, root, color, onHeight }: {
  text: string; fontSize: number; root: boolean; color?: string; onHeight: (height: number) => void;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => onHeight(element.offsetHeight);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [onHeight, text]);
  return <div ref={ref} className={`diagram-node-markdown${root ? " diagram-node-markdown-root" : ""}`} style={{ fontSize, color }}>
    <MarkdownPreview content={text} notesById={EMPTY_NOTES} onNavigateNote={ignoreNavigation} />
  </div>;
}

function containsRichMarkdown(text: string): boolean {
  return parseInline(text).some((part) => part.type !== "text");
}

const STYLE_STORAGE_KEY = "qynote.flowchart.diagramStyle";

function readDiagramStyle(): DiagramStyle {
  try {
    const value = window.localStorage.getItem(STYLE_STORAGE_KEY);
    return isDiagramStyle(value) ? value : "soft";
  } catch {
    return "soft";
  }
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 2.5;

/** 节点拖拽启动阈值（像素）：超过才算拖拽重挂父级，否则视为单击选中 */
const DRAG_START_THRESHOLD_PX = 4;

function clampScale(s: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

/** 收集 rootId 节点整棵子树的 id 集合（含自身），拖拽时用于排除合法落点 */
function collectSubtreeIds(roots: OutlineNode[], rootId: string): Set<string> {
  const result = new Set<string>();
  const collectAll = (node: OutlineNode): void => {
    result.add(node.id);
    for (const child of node.children) {
      collectAll(child);
    }
  };
  const walk = (list: OutlineNode[]): boolean => {
    for (const item of list) {
      if (item.id === rootId) {
        collectAll(item);
        return true;
      }
      if (walk(item.children)) {
        return true;
      }
    }
    return false;
  };
  walk(roots);
  return result;
}

/** 收集 lineIndex 节点上处于折叠态的祖先 id（就地编辑前自动展开用）；节点不存在返回空 */
function collectCollapsedAncestorIds(
  roots: OutlineNode[],
  collapsedIds: ReadonlySet<string>,
  lineIndex: number,
): string[] {
  const found: string[] = [];
  const walk = (list: OutlineNode[], trail: string[]): boolean => {
    for (const node of list) {
      if (node.lineIndex === lineIndex) {
        for (const ancestorId of trail) {
          if (collapsedIds.has(ancestorId)) {
            found.push(ancestorId);
          }
        }
        return true;
      }
      if (walk(node.children, [...trail, node.id])) {
        return true;
      }
    }
    return false;
  };
  walk(roots, []);
  return found;
}

/**
 * XMind 风格方块流程图组件：
 * - 中心主题方块 + 一级多色分支方块 + 多级带色条子卡片 + 平滑贝塞尔曲线；
 * - 支持分支折叠/展开、向右逻辑图 / 向下结构图切换、拖拽平移与围绕指针滚轮缩放；
 * - 单击方块选中、双击方块在该节点框内就地编辑文本（含行号精准回写 Markdown 原文）；
 * - 拖拽方块到另一方块上重挂父级（目标高亮，落空不动作）；键盘操作由容器回调上抛。
 */
export function XMindDiagram({
  nodes,
  selectedLineIndex = null,
  onNodeSelect,
  onNodeReparent,
  isValidDropTarget,
  onKeyDown,
  onCommitEdit,
  discardEditSignal,
  beginEditRef,
}: XMindDiagramProps): JSX.Element {
  const uid = useId().replace(/:/g, "");
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const [direction, setDirection] = useState<XMindDirection>("LR");
  const [diagramStyle, setDiagramStyle] = useState<DiagramStyle>(readDiagramStyle);

  const changeDiagramStyle = (style: DiagramStyle) => {
    setDiagramStyle(style);
    try {
      window.localStorage.setItem(STYLE_STORAGE_KEY, style);
    } catch {
      // 受限环境中仍可在当前会话切换样式。
    }
  };
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [viewport, setViewport] = useState<{ x: number; y: number; scale: number }>({
    x: 24,
    y: 24,
    scale: 1,
  });
  const [panning, setPanning] = useState(false);

  const viewportStateRef = useRef(viewport);
  viewportStateRef.current = viewport;
  const panOriginRef = useRef<{
    clientX: number;
    clientY: number;
    startX: number;
    startY: number;
  } | null>(null);
  const autoFittedRef = useRef(false);

  // 节点拖拽重挂父级状态：按下记录候选，超过阈值进入拖拽，实时命中目标方块
  const nodeDragRef = useRef<{
    node: XMindNodeBox;
    startX: number;
    startY: number;
    subtreeIds: Set<string>;
  } | null>(null);
  const nodeDraggingRef = useRef(false);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const dropCandidateRef = useRef<{
    id: string;
    lineIndex: number;
    valid: boolean;
  } | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  // -------------------------------------------------------------------------
  // 节点就地编辑（双击方块 / 新建节点自动进入）：编辑框直接叠加在目标方块上，
  // 位置 = 布局坐标 × 当前 scale + 平移偏移，派生自视口渲染 state，平移缩放自动跟随。
  // -------------------------------------------------------------------------
  const [edit, setEdit] = useState<{ lineIndex: number; selectAll: boolean } | null>(
    null,
  );
  const [editDraft, setEditDraft] = useState("");
  const editInputRef = useRef<HTMLInputElement | null>(null);
  /** 本次编辑会话是否已聚焦过输入框（输入框随布局延迟挂载时只聚焦一次） */
  const editFocusedRef = useRef(false);
  /** 程序性收起编辑器期间置位，吞掉 focus 回画布引发的 blur 自动提交 */
  const editSettlingRef = useRef(false);

  const [richHeights, setRichHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const richSizes = useMemo(() => {
    const result = new Map<string, number>();
    const visit = (items: OutlineNode[]) => {
      for (const item of items) {
        if (containsRichMarkdown(item.text)) result.set(item.id, richHeights.get(item.id) ?? 60);
        visit(item.children);
      }
    };
    visit(nodes);
    return result;
  }, [nodes, richHeights]);
  const updateRichHeight = useCallback((id: string, height: number) => {
    const rounded = Math.ceil(height);
    setRichHeights((previous) => {
      if (previous.get(id) === rounded) return previous;
      const next = new Map(previous);
      next.set(id, rounded);
      return next;
    });
  }, []);
  const layout = useMemo(
    () => layoutXMind(nodes, { direction, collapsedIds, richSizes }),
    [nodes, direction, collapsedIds, richSizes],
  );

  /** 编辑目标当前的布局方块（行不存在或被折叠隐藏时为 null） */
  const editBox =
    edit !== null
      ? (layout.nodes.find((node) => node.lineIndex === edit.lineIndex) ?? null)
      : null;

  /** 收起就地编辑器：commit = Enter/失焦提交（空文本视为取消），cancel = Escape 丢弃不写回 */
  const closeEditor = useCallback(
    (mode: "commit" | "cancel", refocus = true) => {
      const target = edit;
      if (target === null) {
        return;
      }
      editSettlingRef.current = true;
      editFocusedRef.current = false;
      setEdit(null);
      // 焦点回画布容器：Enter/Tab 可继续对选中节点建档（连续建档体验）
      if (refocus) viewportRef.current?.focus({ preventScroll: true });
      editSettlingRef.current = false;
      if (mode === "commit") {
        const text = editDraft.trim();
        if (text !== "") {
          onCommitEdit?.(target.lineIndex, text);
        }
      }
    },
    [edit, editDraft, onCommitEdit],
  );

  /** 进入就地编辑：草稿初始化 + 目标行记录（selectAll 用于新建节点占位全选） */
  const beginEdit = useCallback(
    (lineIndex: number, initialText: string, selectAll: boolean) => {
      editFocusedRef.current = false;
      setEditDraft(initialText);
      setEdit({ lineIndex, selectAll });
    },
    [],
  );

  // 新建节点自动编辑的命令式入口（FlowchartView 插入节点后按行号调用）
  useEffect(() => {
    if (!beginEditRef) {
      return;
    }
    beginEditRef.current = beginEdit;
    return () => {
      beginEditRef.current = null;
    };
  }, [beginEditRef, beginEdit]);

  // 外部丢弃信号（切换文档等行号整体失效场景）：未提交的编辑直接放弃，不写回
  useEffect(() => {
    setEdit(null);
  }, [discardEditSignal]);

  // 编辑目标不在布局中：先自动展开被折叠的祖先使其可见；节点已不存在则丢弃编辑
  useEffect(() => {
    if (edit === null || editBox !== null) {
      return;
    }
    const hiddenAncestorIds = collectCollapsedAncestorIds(
      nodes,
      collapsedIds,
      edit.lineIndex,
    );
    if (hiddenAncestorIds.length > 0) {
      setCollapsedIds((prev) => {
        const next = new Set(prev);
        for (const id of hiddenAncestorIds) {
          next.delete(id);
        }
        return next;
      });
      return;
    }
    setEdit(null);
  }, [edit, editBox, nodes, collapsedIds]);

  // 编辑框挂载后聚焦；新建节点占位文本全选，输入即覆盖
  useLayoutEffect(() => {
    if (edit === null) {
      editFocusedRef.current = false;
      return;
    }
    if (editFocusedRef.current) {
      return;
    }
    const input = editInputRef.current;
    if (input === null) {
      return; // 目标方块尚未随布局出现，等下一次渲染再聚焦
    }
    editFocusedRef.current = true;
    input.focus();
    if (edit.selectAll) {
      input.select();
    }
  }, [edit, editBox]);

  // 节点变动后清理已不存在的折叠 id
  useEffect(() => {
    const validIds = new Set<string>();
    const walk = (list: OutlineNode[]) => {
      for (const item of list) {
        validIds.add(item.id);
        walk(item.children);
      }
    };
    walk(nodes);
    setCollapsedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [nodes]);

  const fitView = useCallback(() => {
    const el = viewportRef.current;
    if (!el || layout.width <= 0 || layout.height <= 0) {
      return;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return;
    }
    const scaleX = (rect.width - 48) / layout.width;
    const scaleY = (rect.height - 64) / layout.height;
    const nextScale = clampScale(Math.min(1, scaleX, scaleY));
    const offsetX = Math.max(20, (rect.width - layout.width * nextScale) / 2);
    const offsetY = Math.max(20, (rect.height - layout.height * nextScale) / 2);
    setViewport({ x: offsetX, y: offsetY, scale: nextScale });
  }, [layout.width, layout.height]);

  // 首次有内容时或切换布局方向后自动居中适配
  useEffect(() => {
    if (layout.nodes.length === 0) {
      autoFittedRef.current = false;
      return;
    }
    if (!autoFittedRef.current) {
      autoFittedRef.current = true;
      const raf = window.requestAnimationFrame(() => fitView());
      return () => window.cancelAnimationFrame(raf);
    }
  }, [layout.nodes.length, fitView]);

  // 围绕指针滚轮缩放（非 passive，防止外层触发默认滚动）
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) {
      return;
    }
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      const cur = viewportStateRef.current;
      const factor = Math.exp(-event.deltaY * 0.0018);
      const nextScale = clampScale(cur.scale * factor);
      if (nextScale === cur.scale) {
        return;
      }
      const worldX = (px - cur.x) / cur.scale;
      const worldY = (py - cur.y) / cur.scale;
      setViewport({
        scale: nextScale,
        x: px - worldX * nextScale,
        y: py - worldY * nextScale,
      });
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, []);

  /** 依据布局数据做节点方块命中测试（自后向前 = 顶层优先），跳过被拖子树 */
  const pickDropTarget = useCallback(
    (worldX: number, worldY: number, drag: NonNullable<typeof nodeDragRef.current>): XMindNodeBox | null => {
      for (let i = layout.nodes.length - 1; i >= 0; i -= 1) {
        const node = layout.nodes[i];
        if (!node || node.id === drag.node.id || drag.subtreeIds.has(node.id)) {
          continue;
        }
        if (
          worldX >= node.x &&
          worldX <= node.x + node.width &&
          worldY >= node.y &&
          worldY <= node.y + node.height
        ) {
          return node;
        }
      }
      return null;
    },
    [layout.nodes],
  );

  const clearNodeDrag = () => {
    nodeDragRef.current = null;
    nodeDraggingRef.current = false;
    dropCandidateRef.current = null;
    setDraggingNodeId(null);
    setDropTargetId(null);
  };

  const handleNodePointerDown = (
    node: XMindNodeBox,
    event: ReactPointerEvent<SVGGElement>,
  ) => {
    if (event.button !== 0) {
      // 非左键放行给画布平移；左键 = 选中 + 潜在拖拽
      return;
    }
    event.stopPropagation();
    // 不 setPointerCapture：保留 dblclick / collapse 徽标的原生事件目标
    viewportRef.current?.focus({ preventScroll: true });
    if (node.lineIndex !== undefined) {
      onNodeSelect?.(node.lineIndex);
    }
    nodeDragRef.current = {
      node,
      startX: event.clientX,
      startY: event.clientY,
      subtreeIds: collectSubtreeIds(nodes, node.id),
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (nodeDragRef.current) {
      clearNodeDrag();
    }
    if (event.button !== 0 && event.button !== 1) {
      return;
    }
    // 空白画布按下 = 取消选中并进入平移；顺带聚焦画布（部分浏览器不聚焦 div）
    onNodeSelect?.(null);
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    panOriginRef.current = {
      clientX: event.clientX,
      clientY: event.clientY,
      startX: viewport.x,
      startY: viewport.y,
    };
    setPanning(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = nodeDragRef.current;
    if (drag) {
      if (!nodeDraggingRef.current) {
        const dist = Math.hypot(
          event.clientX - drag.startX,
          event.clientY - drag.startY,
        );
        if (dist < DRAG_START_THRESHOLD_PX) {
          return;
        }
        nodeDraggingRef.current = true;
        setDraggingNodeId(drag.node.id);
      }
      const el = viewportRef.current;
      if (!el) {
        return;
      }
      const rect = el.getBoundingClientRect();
      const cur = viewportStateRef.current;
      const worldX = (event.clientX - rect.left - cur.x) / cur.scale;
      const worldY = (event.clientY - rect.top - cur.y) / cur.scale;
      const candidate = pickDropTarget(worldX, worldY, drag);
      const candidateLine = candidate?.lineIndex;
      const prev = dropCandidateRef.current;
      if (!candidate || candidateLine === undefined) {
        if (prev) {
          dropCandidateRef.current = null;
          setDropTargetId(null);
        }
        return;
      }
      if (prev?.lineIndex === candidateLine) {
        return;
      }
      const valid =
        drag.node.lineIndex !== undefined
          ? (isValidDropTarget?.(drag.node.lineIndex, candidateLine) ?? false)
          : false;
      dropCandidateRef.current = { id: candidate.id, lineIndex: candidateLine, valid };
      setDropTargetId(valid ? candidate.id : null);
      return;
    }

    const origin = panOriginRef.current;
    if (!origin) {
      return;
    }
    const dx = event.clientX - origin.clientX;
    const dy = event.clientY - origin.clientY;
    setViewport((prev) => ({
      ...prev,
      x: origin.startX + dx,
      y: origin.startY + dy,
    }));
  };

  const finishNodeDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = nodeDragRef.current;
    if (!drag) {
      return;
    }
    const candidate = dropCandidateRef.current;
    const wasDragging = nodeDraggingRef.current;
    clearNodeDrag();
    if (wasDragging && candidate?.valid && drag.node.lineIndex !== undefined) {
      onNodeReparent?.(drag.node.lineIndex, candidate.lineIndex);
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (nodeDragRef.current) {
      finishNodeDrag(event);
      return;
    }
    if (!panOriginRef.current) {
      return;
    }
    panOriginRef.current = null;
    setPanning(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  // 节点拖拽（无指针捕获）移出画布即视为落到非法目标，中止拖拽
  const handlePointerLeave = () => {
    if (nodeDragRef.current) {
      clearNodeDrag();
    }
  };

  const toggleCollapse = (id: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const hasCollapsed = collapsedIds.size > 0;

  const handleToggleAllBranches = () => {
    if (hasCollapsed) {
      setCollapsedIds(new Set());
      return;
    }
    const branchTargets = new Set<string>();
    for (const root of nodes) {
      for (const child of root.children) {
        if (child.children.length > 0) {
          branchTargets.add(child.id);
        }
      }
    }
    if (branchTargets.size === 0) {
      for (const root of nodes) {
        if (root.children.length > 0) {
          branchTargets.add(root.id);
        }
      }
    }
    setCollapsedIds(branchTargets);
  };

  const zoomAroundCenter = (factor: number) => {
    const el = viewportRef.current;
    if (!el) {
      return;
    }
    const rect = el.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    setViewport((cur) => {
      const nextScale = clampScale(cur.scale * factor);
      const wx = (cx - cur.x) / cur.scale;
      const wy = (cy - cur.y) / cur.scale;
      return {
        scale: nextScale,
        x: cx - wx * nextScale,
        y: cy - wy * nextScale,
      };
    });
  };

  const selectedNodeId =
    layout.nodes.find(
      (node) =>
        node.lineIndex !== undefined && node.lineIndex === selectedLineIndex,
    )?.id ?? null;
  const isNodeDragging = draggingNodeId !== null;

  return (
    <div
      ref={viewportRef}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onPointerLeave={handlePointerLeave}
      onKeyDown={onKeyDown}
      aria-label="XMind 方块图画布（单击选中节点后可用 Enter / Tab / Delete / Alt+方向键编辑结构）"
      className={`relative h-full w-full overflow-hidden bg-canvas select-none focus:outline-none ${
        panning || isNodeDragging ? "cursor-grabbing" : "cursor-grab"
      }`}
      style={{
        backgroundImage:
          "radial-gradient(circle, hsl(var(--color-border)) 0.85px, transparent 0.85px)",
        backgroundSize: "18px 18px",
      }}
    >
      {/* 顶部操作提示 */}
      <div className="pointer-events-none absolute left-4 top-3 z-10 flex flex-col gap-0.5 rounded-md border border-border-subtle bg-elevated/85 px-2.5 py-1.5 text-[11px] leading-4 text-fg-muted backdrop-blur-xs">
        <span>单击选中 · 双击改文本 · 拖拽方块到另一方块上挂为子级 · 拖拽画布平移 / 滚轮缩放</span>
        <span>
          快捷键（先选中）：<kbd>Enter</kbd> 同级 · <kbd>Tab</kbd> 子级 ·{" "}
          <kbd>Delete</kbd> 删除（子级上提）· <kbd>Alt+↑↓</kbd> 同级移动
        </span>
      </div>

      {/* 变换承载层 */}
      <div
        style={{
          transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`,
          transformOrigin: "0 0",
          width: layout.width,
          height: layout.height,
        }}
        className="relative will-change-transform"
      >
        <svg
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="img"
          aria-label={`XMind 方块流程图 (${direction === "LR" ? "向右逻辑图" : "向下结构图"})`}
          className="block max-w-none overflow-visible"
        >
          <defs>
            <filter id={`shadow-${uid}`} x="-10%" y="-15%" width="120%" height="140%">
              <feDropShadow
                dx="0"
                dy="2"
                stdDeviation="3"
                floodColor="rgba(15, 23, 42, 0.14)"
              />
            </filter>
            {layout.nodes
              .filter((node) => node.depth >= 2)
              .map((node) => (
                <clipPath key={`clip-${node.id}`} id={`clip-${uid}-${node.id}`}>
                  <rect
                    x={node.x}
                    y={node.y}
                    width={node.width}
                    height={node.height}
                    rx={node.radius}
                    ry={node.radius}
                  />
                </clipPath>
              ))}
          </defs>

          {/* 贝塞尔曲线连接线 */}
          {layout.edges.map((edge) => {
            const palette = paletteForBranch(diagramStyle, edge.branchIndex);
            return (
              <path
                key={edge.id}
                d={edge.path}
                fill="none"
                stroke={diagramStyle === "soft" ? SOFT_EDGE_COLOR : diagramStyle === "outline" ? "hsl(var(--color-border))" : palette.edge}
                strokeWidth={diagramStyle === "soft" ? 1.8 : diagramStyle === "bubble" ? 2.6 : edge.depth === 1 ? 2.2 : 1.6}
                strokeLinecap="round"
              />
            );
          })}

          {/* 方块节点 */}
          {layout.nodes.map((node) => {
            const palette = paletteForBranch(diagramStyle, node.branchIndex);
            const isRoot = node.depth === 0;
            const isPrimary = node.depth === 1;
            const radius = diagramStyle === "bubble" ? node.height / 2 : diagramStyle === "outline" || diagramStyle === "ink" ? 3 : node.radius;
            const textColor = diagramStyle === "soft"
              ? softTierText(node.depth)
              : isRoot
                ? "hsl(var(--color-accent-fg))"
                : "hsl(var(--color-fg))";
            const totalTextHeight = node.lines.length * node.lineHeight;
            const firstBaselineY =
              node.y +
              (node.height - totalTextHeight) / 2 +
              node.fontSize * 0.88;
            const centerX = node.x + node.width / 2;

            const badgeCx =
              direction === "LR" ? node.x + node.width : node.x + node.width / 2;
            const badgeCy =
              direction === "LR" ? node.y + node.height / 2 : node.y + node.height;
            const badgeLabel = node.collapsed
              ? `+${node.hiddenDescendantCount}`
              : "−";
            const badgeWidth = node.collapsed
              ? Math.max(22, badgeLabel.length * 7 + 10)
              : 16;
            // soft 圆形雪佛龙按钮的朝向：LR 展开向左 / 折叠向右；TB 展开向上 / 折叠向下
            const softChevronD =
              direction === "LR"
                ? node.collapsed
                  ? `M ${badgeCx - 2} ${badgeCy - 3.2} L ${badgeCx + 2} ${badgeCy} L ${badgeCx - 2} ${badgeCy + 3.2}`
                  : `M ${badgeCx + 2} ${badgeCy - 3.2} L ${badgeCx - 2} ${badgeCy} L ${badgeCx + 2} ${badgeCy + 3.2}`
                : node.collapsed
                  ? `M ${badgeCx - 3.2} ${badgeCy - 2} L ${badgeCx} ${badgeCy + 2} L ${badgeCx + 3.2} ${badgeCy - 2}`
                  : `M ${badgeCx - 3.2} ${badgeCy + 2} L ${badgeCx} ${badgeCy - 2} L ${badgeCx + 3.2} ${badgeCy + 2}`;

            const isSelected = selectedNodeId === node.id;
            const isDropTarget = dropTargetId === node.id;
            const isDragging = draggingNodeId === node.id;

            return (
              <g
                key={node.id}
                onPointerDown={(event) => handleNodePointerDown(node, event)}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  if (node.lineIndex !== undefined) {
                    beginEdit(node.lineIndex, node.rawText, false);
                  }
                }}
                opacity={isDragging ? 0.55 : 1}
                className="cursor-pointer"
              >
                <rect x={node.x} y={node.y} width={node.width} height={node.height} fill="transparent" />
                {diagramStyle === "soft" ? (
                  <rect
                    x={node.x}
                    y={node.y}
                    width={node.width}
                    height={node.height}
                    rx={node.radius}
                    ry={node.radius}
                    fill={softTierFill(node.depth)}
                  />
                ) : (diagramStyle === "outline" || diagramStyle === "ink") && !isRoot ? (
                  <rect
                    x={node.x}
                    y={node.y}
                    width={node.width}
                    height={node.height}
                    rx={radius}
                    fill="hsl(var(--color-bg-elevated))"
                    stroke="hsl(var(--color-border))"
                    strokeWidth={1.25}
                  />
                ) : diagramStyle === "underline" && !isRoot ? (
                  <path d={`M ${node.x} ${node.y + node.height - 2} H ${node.x + node.width}`} fill="none" stroke={palette.stroke} strokeWidth={2} />
                ) : diagramStyle === "bubble" && !isRoot ? (
                  <g>
                    <rect
                      x={node.x}
                      y={node.y}
                      width={node.width}
                      height={node.height}
                      rx={radius}
                      fill="hsl(var(--color-bg-elevated))"
                      stroke={palette.stroke}
                      strokeWidth={1.4}
                    />
                    <rect
                      x={node.x}
                      y={node.y}
                      width={node.width}
                      height={node.height}
                      rx={radius}
                      fill={palette.softFill}
                      pointerEvents="none"
                    />
                  </g>
                ) : isRoot ? (
                  <rect
                    x={node.x}
                    y={node.y}
                    width={node.width}
                    height={node.height}
                    rx={radius}
                    ry={radius}
                    fill="hsl(var(--color-accent))"
                    filter={`url(#shadow-${uid})`}
                  />
                ) : isPrimary ? (
                  <rect
                    x={node.x}
                    y={node.y}
                    width={node.width}
                    height={node.height}
                    rx={node.radius}
                    ry={node.radius}
                    fill="hsl(var(--color-bg-elevated))"
                    stroke={palette.stroke}
                    strokeWidth={1.8}
                    filter={`url(#shadow-${uid})`}
                  />
                ) : (
                  <g>
                    <rect
                      x={node.x}
                      y={node.y}
                      width={node.width}
                      height={node.height}
                      rx={node.radius}
                      ry={node.radius}
                      fill="hsl(var(--color-bg-elevated))"
                      stroke="hsl(var(--color-border))"
                      strokeWidth={1.25}
                    />
                    <rect
                      x={node.x}
                      y={node.y}
                      width={4}
                      height={node.height}
                      fill={palette.stroke}
                      clipPath={`url(#clip-${uid}-${node.id})`}
                    />
                  </g>
                )}

                {isPrimary && !["bubble", "outline", "ink", "underline", "soft"].includes(diagramStyle) ? (
                  <rect
                    x={node.x}
                    y={node.y}
                    width={node.width}
                    height={node.height}
                    rx={node.radius}
                    ry={node.radius}
                    fill={palette.softFill}
                    pointerEvents="none"
                  />
                ) : null}

                {/* 拖拽合法落点：虚线描边 + 主题色浅填充 */}
                {isDropTarget ? (
                  <rect
                    x={node.x - 3}
                    y={node.y - 3}
                    width={node.width + 6}
                    height={node.height + 6}
                    rx={radius + 3}
                    ry={radius + 3}
                    fill="hsl(var(--color-accent) / 0.12)"
                    stroke="hsl(var(--color-accent))"
                    strokeWidth={2}
                    strokeDasharray="5 4"
                    pointerEvents="none"
                  />
                ) : null}

                {/* 选中态：主题色描边 + 浅填充 */}
                {isSelected ? (
                  <g pointerEvents="none">
                    <rect
                      x={node.x - 3}
                      y={node.y - 3}
                      width={node.width + 6}
                      height={node.height + 6}
                      rx={radius + 3}
                      ry={radius + 3}
                      fill="hsl(var(--color-accent) / 0.08)"
                      stroke="hsl(var(--color-accent))"
                      strokeWidth={1.6}
                    />
                  </g>
                ) : null}

                {richSizes.has(node.id) ? (
                  <foreignObject x={node.x + 12} y={node.y + 10} width={node.width - 24} height={Math.max(1, node.height - 20)} pointerEvents="none" visibility={edit?.lineIndex === node.lineIndex ? "hidden" : "visible"}>
                    <DiagramMarkdown text={node.rawText} fontSize={node.fontSize} root={isRoot} color={diagramStyle === "soft" ? softTierText(node.depth) : undefined} onHeight={(height) => updateRichHeight(node.id, height)} />
                  </foreignObject>
                ) : (
                <text
                  x={centerX}
                  textAnchor="middle"
                  fill={textColor}
                  fontSize={node.fontSize}
                  fontWeight={isRoot ? 600 : isPrimary ? 600 : 500}
                  pointerEvents="none"
                  visibility={edit?.lineIndex === node.lineIndex ? "hidden" : "visible"}
                >
                  {node.lines.map((line, idx) => (
                    <tspan
                      key={idx}
                      x={centerX}
                      y={firstBaselineY + idx * node.lineHeight}
                    >
                      {line}
                    </tspan>
                  ))}
                </text>
                )}

                {/* 折叠 / 展开分支徽标 */}
                {node.hasChildren ? (
                  <g
                    role="button"
                    tabIndex={0}
                    aria-label={
                      node.collapsed
                        ? `展开「${node.text}」分支`
                        : `折叠「${node.text}」分支`
                    }
                    onPointerDown={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        event.stopPropagation();
                        toggleCollapse(node.id);
                      }
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleCollapse(node.id);
                    }}
                    className="cursor-pointer"
                  >
                    {diagramStyle === "soft" ? (
                      <>
                        <title>{node.collapsed ? `隐藏 ${node.hiddenDescendantCount} 个后代节点` : "折叠分支"}</title>
                        <circle
                          cx={badgeCx}
                          cy={badgeCy}
                          r={9.5}
                          fill="hsl(var(--color-bg-elevated))"
                          stroke="hsl(var(--color-border))"
                          strokeWidth={1}
                          filter={`url(#shadow-${uid})`}
                        />
                        <path
                          d={softChevronD}
                          fill="none"
                          stroke="hsl(var(--color-fg-secondary))"
                          strokeWidth={1.6}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          pointerEvents="none"
                        />
                      </>
                    ) : (
                      <>
                        <rect
                          x={badgeCx - badgeWidth / 2}
                          y={badgeCy - 8}
                          width={badgeWidth}
                          height={16}
                          rx={8}
                          fill={
                            node.collapsed
                              ? palette.stroke
                              : "hsl(var(--color-bg-elevated))"
                          }
                          stroke={palette.stroke}
                          strokeWidth={1.25}
                        />
                        <text
                          x={badgeCx}
                          y={badgeCy + 3.5}
                          textAnchor="middle"
                          fill={node.collapsed ? "#ffffff" : palette.stroke}
                          fontSize={10}
                          fontWeight={600}
                          pointerEvents="none"
                        >
                          {badgeLabel}
                        </text>
                      </>
                    )}
                  </g>
                ) : null}
              </g>
            );
          })}
        </svg>
        {edit !== null && editBox !== null ? (
          <input
            ref={editInputRef}
            value={editDraft}
            onChange={(event) => setEditDraft(event.target.value)}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                event.preventDefault();
                closeEditor("commit");
              } else if (event.key === "Escape") {
                event.preventDefault();
                closeEditor("cancel");
              }
            }}
            onBlur={() => {
              if (!editSettlingRef.current) closeEditor("commit", false);
            }}
            aria-label="编辑节点文本"
            className="absolute box-border cursor-text border-0 bg-transparent px-2 text-center outline-none"
            style={{
              left: editBox.x,
              top: editBox.y,
              width: editBox.width,
              height: editBox.height,
              fontSize: editBox.fontSize,
              fontWeight: editBox.depth <= 1 ? 600 : 500,
              color: diagramStyle === "soft"
                ? softTierText(editBox.depth)
                : editBox.depth === 0
                  ? "hsl(var(--color-accent-fg))"
                  : "hsl(var(--color-fg))",
            }}
          />
        ) : null}
      </div>

      {/* 右下角悬浮控制条 */}
      <div
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        className="absolute bottom-4 right-4 z-10 flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-elevated/95 p-1.5 shadow-md backdrop-blur-sm"
      >
        <label className="inline-flex items-center gap-1 text-[11px] text-fg-secondary">
          <span>样式</span>
          <select
            aria-label="流程图样式"
            value={diagramStyle}
            onChange={(event) => changeDiagramStyle(event.target.value as DiagramStyle)}
            className="rounded-md border border-border bg-canvas px-1.5 py-1 text-[11px] text-fg focus:outline-none focus:ring-1 focus:ring-accent"
          >
            {DIAGRAM_STYLE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <div
          role="group"
          aria-label="导图方向"
          className="inline-flex rounded-md border border-border bg-subtle p-0.5"
        >
          <button
            type="button"
            onClick={() => {
              autoFittedRef.current = false;
              setDirection("LR");
            }}
            className={`rounded px-2 py-0.5 text-[11px] transition-colors ${
              direction === "LR"
                ? "bg-elevated font-medium text-fg shadow-xs"
                : "text-fg-muted hover:text-fg"
            }`}
          >
            向右逻辑图
          </button>
          <button
            type="button"
            onClick={() => {
              autoFittedRef.current = false;
              setDirection("TB");
            }}
            className={`rounded px-2 py-0.5 text-[11px] transition-colors ${
              direction === "TB"
                ? "bg-elevated font-medium text-fg shadow-xs"
                : "text-fg-muted hover:text-fg"
            }`}
          >
            向下结构图
          </button>
        </div>

        <button
          type="button"
          onClick={handleToggleAllBranches}
          className="rounded-md border border-border bg-canvas px-2 py-1 text-[11px] text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
        >
          {hasCollapsed ? "全部展开" : "折叠分支"}
        </button>

        <div className="inline-flex items-center rounded-md border border-border bg-canvas">
          <button
            type="button"
            onClick={() => zoomAroundCenter(1 / 1.18)}
            title="缩小"
            aria-label="缩小流程图"
            className="px-2 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => {
              const el = viewportRef.current;
              if (!el || layout.width <= 0) {
                setViewport({ x: 24, y: 24, scale: 1 });
                return;
              }
              const rect = el.getBoundingClientRect();
              setViewport({
                scale: 1,
                x: Math.max(20, (rect.width - layout.width) / 2),
                y: Math.max(20, (rect.height - layout.height) / 2),
              });
            }}
            title="重置为 100%"
            aria-label="重置缩放为 100%"
            className="border-x border-border-subtle px-2 py-1 text-[11px] tabular-nums text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            {Math.round(viewport.scale * 100)}%
          </button>
          <button
            type="button"
            onClick={() => zoomAroundCenter(1.18)}
            title="放大"
            aria-label="放大流程图"
            className="px-1.5 py-1 text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <PlusIcon size={12} />
          </button>
        </div>

        <button
          type="button"
          onClick={fitView}
          title="居中并适应视口"
          aria-label="适应视图"
          className="inline-flex items-center gap-1 rounded-md border border-border bg-canvas px-2 py-1 text-[11px] text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
        >
          <FitIcon size={13} />
          <span>适应</span>
        </button>
      </div>
    </div>
  );
}
