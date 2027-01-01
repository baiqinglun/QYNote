// 白板笔画状态中枢（任务 12-01-canvas-whiteboard design.md §5.1，多画布守卫复刻 useCanvas）：
// - 按 canvasId 实例化：React Query 持有该画布 canvas_strokes_get 结果
//   （queryKey 含画布 id）；本地可变副本驱动绘制渲染；
// - 本地与最近一次持久化态做字段级 diff，防抖 800ms 批量 canvas_save_strokes
//   （笔画无独立 create 命令：本地新增且不在基准中的笔画直接产出全字段补丁）；
//   擦除走 canvas_delete_strokes：先记入待删集合，随保存循环先删后存（保证
//   「擦除后立即 Ctrl+Z 恢复」时恢复性 upsert 一定晚于 delete 执行）；
// - 跨画布守卫：保存批次显式绑定发起时的 canvasId，保存循环每轮与 await 之后都校验
//   当前 canvasId；切换画布时同步抓取未保存补丁与待删集合并异步落库到旧画布（flush 语义）；
// - 组件卸载 / section 切换时 flush 立即保存；
// - 工具模式（select/pen/eraser/text）与画笔颜色、粗细档位；
// - 会话内撤销栈（{undo, redo} 闭包对，上限 100 步），覆盖成笔 / 擦除 / 文字增删改；
//   仅内存，不跨会话（PRD D6）；切画布清空（栈操作绑定画布内容）。

import { useCallback, useEffect, useRef, useState } from "react";
import {
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import { strokeBBox, type ShapeKind, type WorldPoint } from "../lib/canvasMath";
import type { CanvasStroke, CanvasStrokePatch } from "../lib/types";

/** 单画布笔画查询键（多画布：缓存与失效均按画布 id 分桶） */
export function canvasStrokesQueryKey(canvasId: string): readonly unknown[] {
  return ["canvas-strokes", canvasId];
}

import { scheduleAutoSave, MAX_SAVE_MS, registerExitFlush } from "../lib/autoSave";

/** 撤销栈上限（PRD D6：会话内操作栈） */
const UNDO_STACK_LIMIT = 100;

/** 工具模式（design.md §5.1 状态机） */
export type StrokeTool = "select" | "pen" | "shape" | "eraser" | "text";

export type { ShapeKind };

/** 画笔粗细档位（细 / 中 / 粗） */
export type PenWidthLevel = 1 | 2 | 3;

/** 粗细档位 → 世界坐标线宽值 */
export const PEN_WIDTH_VALUES: Record<PenWidthLevel, number> = {
  1: 1.5,
  2: 2.5,
  3: 4,
};

/** 画笔默认颜色（近黑，PRD D3） */
export const DEFAULT_PEN_COLOR = "#1f2937";

/** 文字型笔画默认字号（世界坐标单位） */
export const TEXT_FONT_SIZE = 16;

/** 本地生成笔画 id（Tauri WebView 安全上下文下 randomUUID 可用，回落时间+随机） */
function newStrokeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `stroke_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

const NEARLY_EQUAL_EPSILON = 1e-6;

function numEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < NEARLY_EQUAL_EPSILON;
}

/** 点列相等（先比引用，再逐点；text 型两边均为 null） */
function pointsEqual(
  a: [number, number][] | null,
  b: [number, number][] | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right || left[0] !== right[0] || left[1] !== right[1]) {
      return false;
    }
  }
  return true;
}

/** 逐字段 diff（kind/颜色/线宽/文字/点列/包围盒/z），无差异返回 null */
function diffStrokeFields(
  local: CanvasStroke,
  saved: CanvasStroke,
): CanvasStrokePatch | null {
  const fields: CanvasStrokePatch = { id: local.id };
  if (local.kind !== saved.kind) {
    fields.kind = local.kind;
  }
  if (local.color !== saved.color) {
    fields.color = local.color;
  }
  if (!numEqual(local.width, saved.width)) {
    fields.width = local.width;
  }
  if ((local.text ?? null) !== (saved.text ?? null)) {
    fields.text = local.text ?? null;
  }
  if (!pointsEqual(local.points, saved.points)) {
    fields.points = local.points ?? null;
  }
  if (!numEqual(local.x, saved.x)) {
    fields.x = local.x;
  }
  if (!numEqual(local.y, saved.y)) {
    fields.y = local.y;
  }
  if (!numEqual(local.w, saved.w)) {
    fields.w = local.w;
  }
  if (!numEqual(local.h, saved.h)) {
    fields.h = local.h;
  }
  if (!numEqual(local.z, saved.z)) {
    fields.z = local.z;
  }
  // 仅剩 id（无字段变更）返回 null
  return Object.keys(fields).length > 1 ? fields : null;
}

/**
 * 本地副本 → 保存补丁。与 items 不同：笔画没有独立 create 命令，
 * 不在持久化基准中的笔画（新成笔 / 撤销恢复 / 文字新建）直接产出全字段补丁。
 */
function buildStrokesPatches(
  strokes: CanvasStroke[],
  saved: Map<string, CanvasStroke>,
): CanvasStrokePatch[] {
  const patches: CanvasStrokePatch[] = [];
  for (const stroke of strokes) {
    const base = saved.get(stroke.id);
    if (!base) {
      patches.push({
        id: stroke.id,
        kind: stroke.kind,
        color: stroke.color,
        width: stroke.width,
        text: stroke.text ?? null,
        points: stroke.points ?? null,
        x: stroke.x,
        y: stroke.y,
        w: stroke.w,
        h: stroke.h,
        z: stroke.z,
      });
      continue;
    }
    const fields = diffStrokeFields(stroke, base);
    if (fields) {
      patches.push(fields);
    }
  }
  return patches;
}

/** 会话内撤销条目：闭包对（本地副本操作 + 标脏），仅内存 */
interface UndoEntry {
  undo: () => void;
  redo: () => void;
}

/** 估算 text 型笔画包围盒：CJK 字宽 ≈ 字号，其余 ≈ 0.6 字号；行高 1.4 */
function estimateTextSize(
  text: string,
  fontSize: number,
): { w: number; h: number } {
  const lines = text.split("\n");
  let maxW = 0;
  for (const line of lines) {
    let w = 0;
    for (const ch of line) {
      w += ch.charCodeAt(0) > 0x2e80 ? fontSize : fontSize * 0.6;
    }
    maxW = Math.max(maxW, w);
  }
  return { w: Math.max(maxW, fontSize), h: lines.length * fontSize * 1.4 };
}

export function useStrokes(canvasId: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: canvasStrokesQueryKey(canvasId),
    queryFn: () => api.canvasStrokesGet({ canvasId }),
    enabled: canvasId !== "",
  });

  const [strokes, setStrokes] = useState<CanvasStroke[]>([]);
  const strokesRef = useRef<CanvasStroke[]>([]);
  /** 最近一次持久化态（保存成功 / 查询返回时更新），diff 的基准 */
  const savedRef = useRef<Map<string, CanvasStroke>>(new Map());
  /** 本地已擦除、待随保存循环删除的笔画 id（撤销恢复时移出） */
  const pendingDeleteIdsRef = useRef<Set<string>>(new Set());
  const saveTimerRef = useRef<number | null>(null);
  const savingRef = useRef<Promise<void> | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** 当前挂载画布 id（事件回调 / 保存循环中读取，避免闭包旧态） */
  const canvasIdRef = useRef(canvasId);
  /** 上一次渲染的画布 id（切换检测） */
  const lastCanvasIdRef = useRef(canvasId);

  // ---------------------------------------------------------------------------
  // 工具状态（design.md §5.1）：模式 + 画笔颜色 + 粗细档位
  // ---------------------------------------------------------------------------
  const [tool, setTool] = useState<StrokeTool>("select");
  const [shapeKind, setShapeKind] = useState<ShapeKind>("rect");
  const [penColor, setPenColor] = useState(DEFAULT_PEN_COLOR);
  const [penWidthLevel, setPenWidthLevel] = useState<PenWidthLevel>(2);

  // ---------------------------------------------------------------------------
  // 撤销栈（上限 100，溢出丢最旧；深度入 state 供工具条按钮禁用态）
  // ---------------------------------------------------------------------------
  const undoStackRef = useRef<UndoEntry[]>([]);
  const redoStackRef = useRef<UndoEntry[]>([]);
  const [historyDepth, setHistoryDepth] = useState({ undo: 0, redo: 0 });

  const syncHistoryDepth = useCallback(() => {
    setHistoryDepth({
      undo: undoStackRef.current.length,
      redo: redoStackRef.current.length,
    });
  }, []);

  /** 以 strokesRef 为唯一最新来源更新本地副本（避免 setState updater 重放副作用） */
  const applyStrokes = useCallback(
    (updater: (prev: CanvasStroke[]) => CanvasStroke[]) => {
      const next = updater(strokesRef.current);
      strokesRef.current = next;
      setStrokes(next);
    },
    [],
  );

  /** 排队保存（退出保存模型：只挂起标记，由卸载 flush / 窗口关闭 flush 统一写盘） */
  const scheduleSave = useCallback(() => {
    scheduleAutoSave(saveTimerRef, () => flushRef.current());
  }, []);

  // ---------------------------------------------------------------------------
  // 原始变更（不入撤销栈；撤销条目内部复用）
  // ---------------------------------------------------------------------------

  /** 插入笔画：基准中移除以强制下次 diff 产出全字段补丁；同时撤销待删标记 */
  const insertStrokeRaw = useCallback(
    (stroke: CanvasStroke) => {
      applyStrokes((prev) =>
        prev.some((item) => item.id === stroke.id) ? prev : [...prev, stroke],
      );
      savedRef.current.delete(stroke.id);
      pendingDeleteIdsRef.current.delete(stroke.id);
      scheduleSave();
    },
    [applyStrokes, scheduleSave],
  );

  /** 批量本地删除：记入待删集合（保存循环先删后存，时序见文件头注释） */
  const removeStrokesRaw = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) {
        return;
      }
      const idSet = new Set(ids);
      applyStrokes((prev) => prev.filter((stroke) => !idSet.has(stroke.id)));
      for (const id of ids) {
        pendingDeleteIdsRef.current.add(id);
      }
      scheduleSave();
    },
    [applyStrokes, scheduleSave],
  );

  /** 整笔替换（文字改内容 / 改位置）：基准移除强制全字段补丁 */
  const replaceStrokeRaw = useCallback(
    (stroke: CanvasStroke) => {
      applyStrokes((prev) =>
        prev.map((item) => (item.id === stroke.id ? stroke : item)),
      );
      savedRef.current.delete(stroke.id);
      scheduleSave();
    },
    [applyStrokes, scheduleSave],
  );

  /** 撤销栈压栈（新操作清空 redo 分支；超限丢最旧） */
  const pushUndo = useCallback(
    (entry: UndoEntry) => {
      undoStackRef.current.push(entry);
      if (undoStackRef.current.length > UNDO_STACK_LIMIT) {
        undoStackRef.current.shift();
      }
      redoStackRef.current = [];
      syncHistoryDepth();
    },
    [syncHistoryDepth],
  );

  const undo = useCallback(() => {
    const entry = undoStackRef.current.pop();
    if (!entry) {
      return;
    }
    entry.undo();
    redoStackRef.current.push(entry);
    syncHistoryDepth();
  }, [syncHistoryDepth]);

  const redo = useCallback(() => {
    const entry = redoStackRef.current.pop();
    if (!entry) {
      return;
    }
    entry.redo();
    undoStackRef.current.push(entry);
    syncHistoryDepth();
  }, [syncHistoryDepth]);

  // ---------------------------------------------------------------------------
  // 画布切换（先于下方「服务端数据合并」effect 声明，保证同一次 commit 先复位本地态）：
  // 1. 同步抓取旧画布未保存补丁与待删集合（此刻各 ref 仍属旧画布），异步落库到旧画布
  //    ——与在途保存并发写同一画布的相同数据，幂等无害；
  // 2. 本地副本复位为当前画布：有缓存立即播种（避免闪空态），否则清空等待加载；
  // 3. 撤销栈清空（栈操作绑定画布内容，跨画布不复用）。
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const prev = lastCanvasIdRef.current;
    if (prev === canvasId) {
      return;
    }
    lastCanvasIdRef.current = canvasId;
    canvasIdRef.current = canvasId;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const deleteIds = [...pendingDeleteIdsRef.current].filter(
      (id) => !strokesRef.current.some((stroke) => stroke.id === id),
    );
    const patches = buildStrokesPatches(strokesRef.current, savedRef.current);
    const deleteIdSet = new Set(deleteIds);
    if (deleteIds.length > 0) {
      void api
        .canvasDeleteStrokes({ canvasId: prev, ids: deleteIds })
        .then(() => {
          queryClient.setQueryData<CanvasStroke[]>(
            canvasStrokesQueryKey(prev),
            (old) =>
              old
                ? old.filter((stroke) => !deleteIdSet.has(stroke.id))
                : old,
          );
        })
        .catch(() => {
          // 切换瞬间的 flush 失败静默：回到该画布时以服务端数据为准
        });
    }
    if (patches.length > 0) {
      void api
        .canvasSaveStrokes({ canvasId: prev, strokes: patches })
        .then((serverStrokes) => {
          queryClient.setQueryData<CanvasStroke[]>(
            canvasStrokesQueryKey(prev),
            serverStrokes,
          );
        })
        .catch(() => {
          // 同上：静默，回画布时以服务端为准
        });
    }
    pendingDeleteIdsRef.current = new Set();
    const cached = queryClient.getQueryData<CanvasStroke[]>(
      canvasStrokesQueryKey(canvasId),
    );
    if (cached) {
      savedRef.current = new Map(cached.map((stroke) => [stroke.id, stroke]));
      strokesRef.current = cached;
      setStrokes(cached);
    } else {
      strokesRef.current = [];
      setStrokes([]);
      savedRef.current = new Map();
    }
    undoStackRef.current = [];
    redoStackRef.current = [];
    syncHistoryDepth();
    setSaveError(null);
  }, [canvasId, queryClient, syncHistoryDepth]);

  // ---------------------------------------------------------------------------
  // 服务端数据 → 本地副本合并：以服务端为基底，保留本地尚未保存的编辑；
  // 本地已擦除且仍在待删集合中的笔画不被服务端数据复活。
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const fetched = query.data;
    if (!fetched) {
      return;
    }
    savedRef.current = new Map(fetched.map((stroke) => [stroke.id, stroke]));
    applyStrokes((prev) => {
      const localMap = new Map(prev.map((stroke) => [stroke.id, stroke]));
      const serverIds = new Set(fetched.map((stroke) => stroke.id));
      const pending = pendingDeleteIdsRef.current;
      const merged: CanvasStroke[] = [];
      for (const serverStroke of fetched) {
        if (pending.has(serverStroke.id) && !localMap.has(serverStroke.id)) {
          continue;
        }
        const local = localMap.get(serverStroke.id);
        if (!local) {
          merged.push(serverStroke);
          continue;
        }
        const fields = diffStrokeFields(local, serverStroke);
        merged.push(fields ? { ...serverStroke, ...fields } : serverStroke);
      }
      // 本地新增尚未出现在服务端返回里的笔画（在途保存窗口），保留不丢
      const localOnly = prev.filter((stroke) => !serverIds.has(stroke.id));
      return [...merged, ...localOnly];
    });
  }, [query.data, applyStrokes]);

  // ---------------------------------------------------------------------------
  // 防抖批量保存（批次显式绑定发起时的 canvasId，跨画布守卫见循环内两处校验）：
  // 每轮先执行待删集合（canvas_delete_strokes），再做 diff upsert（canvas_save_strokes），
  // 保证「擦除后立即撤销恢复」时恢复性 upsert 晚于 delete。
  // ---------------------------------------------------------------------------
  const runSaveLoop = useCallback(async () => {
    while (savingRef.current) await savingRef.current;
    const targetId = canvasIdRef.current;
    const saving = (async () => {
      setIsSaving(true);
      try {
        for (let guard = 0; guard < 10; guard += 1) {
          // 画布已切走：中止（数据改由切换 effect 抓取落库，防止旧数据错写新画布）
          if (canvasIdRef.current !== targetId) {
            break;
          }
          const deleteIds = [...pendingDeleteIdsRef.current].filter(
            (id) => !strokesRef.current.some((stroke) => stroke.id === id),
          );
          const patches = buildStrokesPatches(strokesRef.current, savedRef.current);
          if (deleteIds.length === 0 && patches.length === 0) {
            break;
          }
          if (deleteIds.length > 0) {
            await api.canvasDeleteStrokes({ canvasId: targetId, ids: deleteIds });
            // await 期间切走：丢弃结果、不回写基准（否则旧画布基准会污染新画布 diff）
            if (canvasIdRef.current !== targetId) {
              break;
            }
            const deletedSet = new Set(deleteIds);
            for (const id of deleteIds) {
              savedRef.current.delete(id);
              pendingDeleteIdsRef.current.delete(id);
            }
            queryClient.setQueryData<CanvasStroke[]>(
              canvasStrokesQueryKey(targetId),
              (old) =>
                old
                  ? old.filter((stroke) => !deletedSet.has(stroke.id))
                  : old,
            );
          }
          if (patches.length > 0) {
            const serverStrokes = await api.canvasSaveStrokes({
              canvasId: targetId,
              strokes: patches,
            });
            if (canvasIdRef.current !== targetId) {
              break;
            }
            savedRef.current = new Map(
              serverStrokes.map((stroke) => [stroke.id, stroke]),
            );
            queryClient.setQueryData<CanvasStroke[]>(
              canvasStrokesQueryKey(targetId),
              serverStrokes,
            );
          }
        }
        setSaveError(null);
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : "保存画布笔画失败");
        throw err;
      } finally {
        setIsSaving(false);
      }
    })();
    savingRef.current = saving;
    try {
      await saving;
    } finally {
      if (savingRef.current === saving) savingRef.current = null;
    }
  }, [queryClient]);

  /** 循环声明后再接线 scheduleSave（保持依赖顺序清晰） */
  const runSaveLoopRef = useRef(runSaveLoop);
  useEffect(() => {
    runSaveLoopRef.current = runSaveLoop;
  }, [runSaveLoop]);

  /** 立即保存（组件卸载 / section 切换时调用） */
  const flush = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    await runSaveLoopRef.current();
  }, []);

  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  useEffect(() => {
    const stop = registerExitFlush(() => flushRef.current());
    const timer = window.setInterval(() => {
      if (saveTimerRef.current !== null) void flushRef.current().catch(() => {});
    }, MAX_SAVE_MS);
    return () => { stop(); window.clearInterval(timer); };
  }, []);

  // 卸载时 flush（section 切换即 CanvasView 卸载）
  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void flushRef.current().catch(() => {});
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 业务操作（自动入撤销栈）
  // ---------------------------------------------------------------------------

  /** 取最新本地副本（橡皮命中检测等事件回调用，避免闭包旧态） */
  const getStrokes = useCallback((): CanvasStroke[] => strokesRef.current, []);

  /** 取下一个叠放序（新笔画 = 当前最大 z + 1） */
  const nextZ = useCallback((): number => {
    let max = 0;
    for (const stroke of strokesRef.current) {
      max = Math.max(max, stroke.z);
    }
    return max + 1;
  }, []);

  /**
   * 成笔（pen 模式松手）：点列整数化为世界坐标整数（design.md §3，
   * 整数化在前端抽稀后完成），包围盒按线宽外扩，随后入撤销栈。
   */
  const addPathStroke = useCallback(
    (points: WorldPoint[], color: string, width: number): void => {
      if (points.length === 0) {
        return;
      }
      const rounded: [number, number][] = points.map(
        ([x, y]): [number, number] => [Math.round(x), Math.round(y)],
      );
      const bbox = strokeBBox(rounded, width / 2);
      const stroke: CanvasStroke = {
        id: newStrokeId(),
        kind: "path",
        color,
        width,
        text: null,
        points: rounded,
        x: bbox.x,
        y: bbox.y,
        w: bbox.w,
        h: bbox.h,
        z: nextZ(),
      };
      insertStrokeRaw(stroke);
      pushUndo({
        undo: () => removeStrokesRaw([stroke.id]),
        redo: () => insertStrokeRaw(stroke),
      });
    },
    [insertStrokeRaw, nextZ, pushUndo, removeStrokesRaw],
  );

  /** 新建文字节点（text 模式提交）：字号即 width，包围盒按字宽估算 */
  const addTextStroke = useCallback(
    (x: number, y: number, text: string, color: string, fontSize: number): void => {
      const size = estimateTextSize(text, fontSize);
      const stroke: CanvasStroke = {
        id: newStrokeId(),
        kind: "text",
        color,
        width: fontSize,
        text,
        points: null,
        x,
        y,
        w: size.w,
        h: size.h,
        z: nextZ(),
      };
      insertStrokeRaw(stroke);
      pushUndo({
        undo: () => removeStrokesRaw([stroke.id]),
        redo: () => insertStrokeRaw(stroke),
      });
    },
    [insertStrokeRaw, nextZ, pushUndo, removeStrokesRaw],
  );

  /** 文字节点再编辑（双击进入）：提交新内容，撤销恢复旧内容 */
  const updateTextStroke = useCallback(
    (id: string, text: string): void => {
      const current = strokesRef.current.find((stroke) => stroke.id === id);
      if (!current || current.kind !== "text" || (current.text ?? "") === text) {
        return;
      }
      const size = estimateTextSize(text, current.width);
      const updated: CanvasStroke = {
        ...current,
        text,
        w: size.w,
        h: size.h,
      };
      replaceStrokeRaw(updated);
      pushUndo({
        undo: () => replaceStrokeRaw(current),
        redo: () => replaceStrokeRaw(updated),
      });
    },
    [pushUndo, replaceStrokeRaw],
  );

  /** 擦除整笔（eraser 命中）：本地立即消失 + 待删集合，撤销可整笔恢复 */
  const deleteStroke = useCallback(
    (id: string): void => {
      const removed = strokesRef.current.find((stroke) => stroke.id === id);
      if (!removed) {
        return;
      }
      removeStrokesRaw([id]);
      pushUndo({
        undo: () => insertStrokeRaw(removed),
        redo: () => removeStrokesRaw([id]),
      });
    },
    [pushUndo, removeStrokesRaw],
  );

  return {
    /** 本地可变副本（渲染态，z 升序由服务端保证，本地按插入序） */
    strokes,
    isLoading: query.isLoading,
    loadError: query.error,
    isSaving,
    saveError,
    /** 读取最新本地副本（事件回调中拿到同步最新值，避免闭包旧态） */
    getStrokes,
    /** 工具模式与画笔属性 */
    tool,
    setTool,
    shapeKind,
    setShapeKind,
    penColor,
    setPenColor,
    penWidthLevel,
    setPenWidthLevel,
    penWidthValue: PEN_WIDTH_VALUES[penWidthLevel],
    /** 撤销 / 重做 */
    undo,
    redo,
    canUndo: historyDepth.undo > 0,
    canRedo: historyDepth.redo > 0,
    /** 业务操作（内部自动入撤销栈与防抖保存） */
    addPathStroke,
    addTextStroke,
    updateTextStroke,
    deleteStroke,
    flush,
  };
}

/** useStrokes 返回类型（视图层 props 传递用） */
export type UseStrokesReturn = ReturnType<typeof useStrokes>;
