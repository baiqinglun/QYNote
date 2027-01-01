// 画布状态中枢（design.md §5.2 + 多画布任务 R2）：
// - 按 canvasId 实例化：React Query 持有该画布 canvas_get 结果（queryKey 含画布 id）；
//   本地可变副本驱动拖拽渲染（60fps 不逐帧写库）；
// - 本地与最近一次持久化态做字段级 diff，最多等待 5 秒批量 canvas_upsert_items，
//   保存成功后 setQueryData 用服务端全量覆盖（保存期间的新改动继续留在本地并再排保存）；
// - 跨画布守卫：保存批次显式绑定发起时的 canvasId，保存循环每轮与 await 之后都校验
//   当前 canvasId（参照 useFlowcharts 的「在途保存发现文件已切走即中止」），
//   切换画布时同步抓取旧画布未保存补丁并异步落库到旧画布（flush 语义）；
// - 组件卸载 / section 切换时 flush 立即保存；
// - 选中集（单选 / 多选 / 框选结果）与组成员结算（几何判定由视图传入，hook 只存值）。

import { useCallback, useEffect, useRef, useState } from "react";
import {
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import { scheduleAutoSave, MAX_SAVE_MS, registerExitFlush } from "../lib/autoSave";
import type { CanvasItem, CanvasUpsertItemPatch } from "../lib/types";

/** 单画布项查询键（多画布：缓存与失效均按画布 id 分桶） */
export function canvasQueryKey(canvasId: string): readonly unknown[] {
  return ["canvas", canvasId];
}

/** 指定画布的全量项查询。独立的轻量入口：网格视图「添加到画布」存在性判断等复用。 */
export function useCanvasQuery(canvasId: string): UseQueryResult<CanvasItem[], Error> {
  return useQuery({
    queryKey: canvasQueryKey(canvasId),
    queryFn: () => api.canvasGet(canvasId),
    enabled: canvasId !== "",
  });
}

/** 本地副本与持久化态之间可 diff 的字段 */
interface UpsertFields {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  z?: number;
  title?: string;
  color?: string | null;
  parentGroupId?: string | null;
}

const NEARLY_EQUAL_EPSILON = 1e-6;

function numEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < NEARLY_EQUAL_EPSILON;
}

/** 逐字段 diff（几何 / 标题 / 颜色 / 成员关系），无差异返回 null */
function diffItemFields(local: CanvasItem, saved: CanvasItem): UpsertFields | null {
  const fields: UpsertFields = {};
  if (!numEqual(local.x, saved.x)) {
    fields.x = local.x;
  }
  if (!numEqual(local.y, saved.y)) {
    fields.y = local.y;
  }
  if (!numEqual(local.width, saved.width)) {
    fields.width = local.width;
  }
  if (!numEqual(local.height, saved.height)) {
    fields.height = local.height;
  }
  if (!numEqual(local.z, saved.z)) {
    fields.z = local.z;
  }
  if (local.title !== saved.title) {
    fields.title = local.title;
  }
  if ((local.color ?? null) !== (saved.color ?? null)) {
    fields.color = local.color ?? null;
  }
  if ((local.parentGroupId ?? null) !== (saved.parentGroupId ?? null)) {
    fields.parentGroupId = local.parentGroupId ?? null;
  }
  return Object.keys(fields).length > 0 ? fields : null;
}

function buildUpsertPatches(
  items: CanvasItem[],
  saved: Map<string, CanvasItem>,
): CanvasUpsertItemPatch[] {
  const patches: CanvasUpsertItemPatch[] = [];
  for (const item of items) {
    const base = saved.get(item.id);
    // 新增项由 canvas_create_item 落库，不进入 upsert 补丁
    if (!base) {
      continue;
    }
    const fields = diffItemFields(item, base);
    if (fields) {
      patches.push({ id: item.id, ...fields });
    }
  }
  return patches;
}

/** 组成员结算入参：几何判定结果由视图传入，hook 只存值 */
export interface CanvasMembershipEntry {
  id: string;
  parentGroupId: string | null;
}

export function useCanvas(canvasId: string) {
  const queryClient = useQueryClient();
  const query = useCanvasQuery(canvasId);

  const [items, setItems] = useState<CanvasItem[]>([]);
  const itemsRef = useRef<CanvasItem[]>([]);
  /** 最近一次持久化态（upsert 成功 / 查询返回时更新），diff 的基准 */
  const savedRef = useRef<Map<string, CanvasItem>>(new Map());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const saveTimerRef = useRef<number | null>(null);
  const savingRef = useRef<Promise<void> | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** 当前挂载画布 id（事件回调 / 保存循环中读取，避免闭包旧态） */
  const canvasIdRef = useRef(canvasId);
  /** 上一次渲染的画布 id（切换检测） */
  const lastCanvasIdRef = useRef(canvasId);

  /** 以 itemsRef 为唯一最新来源更新本地副本（StrictMode 下 setState updater 可能重放，避免在其中做副作用） */
  const applyItems = useCallback(
    (updater: (prev: CanvasItem[]) => CanvasItem[]) => {
      const next = updater(itemsRef.current);
      itemsRef.current = next;
      setItems(next);
    },
    [],
  );

  // ---------------------------------------------------------------------------
  // 画布切换（先于下方「服务端数据合并」effect 声明，保证同一次 commit 先复位本地态）：
  // 1. 同步抓取旧画布未保存补丁（此刻 itemsRef/savedRef 仍属旧画布），异步落库到旧画布
  //    ——与在途保存并发写同一画布的相同补丁，幂等无害；
  // 2. 本地副本复位为当前画布：有缓存立即播种（避免闪空态），否则清空等待加载。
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
    const patches = buildUpsertPatches(itemsRef.current, savedRef.current);
    if (patches.length > 0) {
      void api
        .canvasUpsertItems({ canvasId: prev, items: patches })
        .then((serverItems) => {
          queryClient.setQueryData<CanvasItem[]>(canvasQueryKey(prev), serverItems);
        })
        .catch(() => {
          // 切换瞬间的 flush 失败静默：回到该画布时以服务端数据为准
        });
    }
    const cached = queryClient.getQueryData<CanvasItem[]>(canvasQueryKey(canvasId));
    if (cached) {
      savedRef.current = new Map(cached.map((item) => [item.id, item]));
      itemsRef.current = cached;
      setItems(cached);
    } else {
      itemsRef.current = [];
      setItems([]);
      savedRef.current = new Map();
    }
    setSelectedIds(new Set());
    setSaveError(null);
  }, [canvasId, queryClient]);

  // ---------------------------------------------------------------------------
  // 服务端数据 → 本地副本合并：以服务端为基底（同源字段始终最新），
  // 保留本地尚未保存的编辑字段（拖拽 / 改名等 in-flight 改动不被回填冲掉）。
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const fetched = query.data;
    if (!fetched) {
      return;
    }
    savedRef.current = new Map(fetched.map((item) => [item.id, item]));
    applyItems((prev) => {
      const localMap = new Map(prev.map((item) => [item.id, item]));
      const serverIds = new Set(fetched.map((item) => item.id));
      const merged = fetched.map((serverItem) => {
        const local = localMap.get(serverItem.id);
        if (!local) {
          return serverItem;
        }
        const fields = diffItemFields(local, serverItem);
        return fields ? { ...serverItem, ...fields } : serverItem;
      });
      // 本地新增尚未出现在服务端返回里的项（竞态防御），保留不丢
      const localOnly = prev.filter((item) => !serverIds.has(item.id));
      return [...merged, ...localOnly];
    });
    // 选中集清理已不存在的项
    setSelectedIds((prev) => {
      const alive = new Set(fetched.map((item) => item.id));
      const next = new Set<string>();
      let changed = false;
      for (const id of prev) {
        if (alive.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [query.data, applyItems]);

  // ---------------------------------------------------------------------------
  // 防抖批量保存（批次显式绑定发起时的 canvasId，跨画布守卫见循环内两处校验）
  // ---------------------------------------------------------------------------
  const runSaveLoop = useCallback(async () => {
    while (savingRef.current) await savingRef.current;
    const targetId = canvasIdRef.current;
    const saving = (async () => {
      setIsSaving(true);
      try {
        // 保存 → 服务端覆盖基准 → 期间若又有新改动则继续（上限防御）
        for (let guard = 0; guard < 10; guard += 1) {
          // 画布已切走：中止（补丁改由切换 effect 抓取落库，防止旧补丁错写新画布）
          if (canvasIdRef.current !== targetId) {
            break;
          }
          const patches = buildUpsertPatches(itemsRef.current, savedRef.current);
          if (patches.length === 0) {
            break;
          }
          const serverItems = await api.canvasUpsertItems({
            canvasId: targetId,
            items: patches,
          });
          // await 期间切走：丢弃结果、不回写基准（否则旧画布基准会污染新画布 diff）
          if (canvasIdRef.current !== targetId) {
            break;
          }
          savedRef.current = new Map(serverItems.map((item) => [item.id, item]));
          queryClient.setQueryData<CanvasItem[]>(canvasQueryKey(targetId), serverItems);
        }
        setSaveError(null);
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : "保存画布布局失败");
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

  const scheduleSave = useCallback(() => {
    scheduleAutoSave(saveTimerRef, () => flushRef.current());
  }, []);

  /** 立即保存（组件卸载 / section 切换时调用） */
  const flush = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    await runSaveLoop();
  }, [runSaveLoop]);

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
  // 选中集
  // ---------------------------------------------------------------------------
  const setSelection = useCallback((ids: string[]) => {
    setSelectedIds(new Set(ids));
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const toggleSelection = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  // ---------------------------------------------------------------------------
  // 拖拽（begin / move 仅动本地，end 触发防抖保存）
  // ---------------------------------------------------------------------------
  const bringToFront = useCallback(
    (ids: string[]) => {
      const current = itemsRef.current;
      if (current.length === 0 || ids.length === 0) {
        return;
      }
      const maxZ = current.reduce((max, item) => Math.max(max, item.z), 0);
      const idSet = new Set(ids);
      applyItems((prev) =>
        prev.map((item) => (idSet.has(item.id) ? { ...item, z: maxZ + 1 } : item)),
      );
    },
    [applyItems],
  );

  const moveItems = useCallback(
    (entries: { id: string; x: number; y: number }[]) => {
      if (entries.length === 0) {
        return;
      }
      const map = new Map(entries.map((entry) => [entry.id, entry]));
      applyItems((prev) =>
        prev.map((item) => {
          const entry = map.get(item.id);
          return entry ? { ...item, x: entry.x, y: entry.y } : item;
        }),
      );
      scheduleSave();
    },
    [applyItems, scheduleSave],
  );

  const endDrag = useCallback(() => {
    scheduleSave();
  }, [scheduleSave]);

  /** 组成员结算：视图完成几何判定后传入结果 */
  const settleMembership = useCallback(
    (entries: CanvasMembershipEntry[]) => {
      if (entries.length === 0) {
        return;
      }
      const map = new Map(entries.map((entry) => [entry.id, entry.parentGroupId]));
      applyItems((prev) =>
        prev.map((item) => {
          const parent = map.get(item.id);
          return parent === undefined ? item : { ...item, parentGroupId: parent };
        }),
      );
      scheduleSave();
    },
    [applyItems, scheduleSave],
  );

  /** 组改名（trim 后为空则忽略；note 型由后端忽略） */
  const setGroupTitle = useCallback(
    (id: string, title: string) => {
      const trimmed = title.trim();
      const current = itemsRef.current.find((item) => item.id === id);
      if (!current || trimmed === "" || trimmed === current.title) {
        return;
      }
      applyItems((prev) =>
        prev.map((item) => (item.id === id ? { ...item, title: trimmed } : item)),
      );
      scheduleSave();
    },
    [applyItems, scheduleSave],
  );

  /** 组换色 / 清空颜色（null = 去色） */
  const setGroupColor = useCallback(
    (id: string, color: string | null) => {
      const current = itemsRef.current.find((item) => item.id === id);
      if (!current || (current.color ?? null) === (color ?? null)) {
        return;
      }
      applyItems((prev) =>
        prev.map((item) => (item.id === id ? { ...item, color: color ?? null } : item)),
      );
      scheduleSave();
    },
    [applyItems, scheduleSave],
  );

  // ---------------------------------------------------------------------------
  // 创建 / 删除
  // ---------------------------------------------------------------------------
  const insertCreated = useCallback(
    (created: CanvasItem) => {
      applyItems((prev) =>
        prev.some((item) => item.id === created.id) ? prev : [...prev, created],
      );
      savedRef.current.set(created.id, created);
      queryClient.setQueryData<CanvasItem[]>(canvasQueryKey(canvasIdRef.current), (old) =>
        old
          ? old.some((item) => item.id === created.id)
            ? old
            : [...old, created]
          : [created],
      );
      // 新建后选中，便于直接拖动 / 改名
      setSelectedIds((prev) => new Set(prev).add(created.id));
    },
    [applyItems, queryClient],
  );

  const createNoteItem = useCallback(
    async (noteId: string, x: number, y: number): Promise<CanvasItem> => {
      const created = await api.canvasCreateItem({
        canvasId: canvasIdRef.current,
        itemType: "note",
        noteId,
        x,
        y,
      });
      insertCreated(created);
      return created;
    },
    [insertCreated],
  );

  const createGroup = useCallback(
    async (x: number, y: number, width: number, height: number): Promise<CanvasItem> => {
      const created = await api.canvasCreateItem({
        canvasId: canvasIdRef.current,
        itemType: "group",
        x,
        y,
        width,
        height,
      });
      insertCreated(created);
      return created;
    },
    [insertCreated],
  );

  const deleteItems = useCallback(
    async (ids: string[]) => {
      const idSet = new Set(ids);
      if (idSet.size === 0) {
        return;
      }
      // 乐观更新：移除本地项；被删组的成员 parentGroupId 一并置空（成员保留原位）
      const removedGroupIds = new Set(
        itemsRef.current
          .filter((item) => idSet.has(item.id) && item.itemType === "group")
          .map((item) => item.id),
      );
      const clearParent = (item: CanvasItem): CanvasItem =>
        item.parentGroupId !== null && removedGroupIds.has(item.parentGroupId)
          ? { ...item, parentGroupId: null }
          : item;
      applyItems((prev) => prev.filter((item) => !idSet.has(item.id)).map(clearParent));
      for (const id of ids) {
        savedRef.current.delete(id);
      }
      for (const [id, saved] of savedRef.current) {
        if (
          saved.parentGroupId !== null &&
          removedGroupIds.has(saved.parentGroupId)
        ) {
          savedRef.current.set(id, { ...saved, parentGroupId: null });
        }
      }
      setSelectedIds((prev) => {
        const next = new Set<string>();
        let changed = false;
        for (const id of prev) {
          if (idSet.has(id)) {
            changed = true;
          } else {
            next.add(id);
          }
        }
        return changed ? next : prev;
      });

      try {
        await api.canvasDeleteItems({ canvasId: canvasIdRef.current, ids });
        queryClient.setQueryData<CanvasItem[]>(
          canvasQueryKey(canvasIdRef.current),
          (old) =>
            old
              ? old
                  .filter((item) => !idSet.has(item.id))
                  .map(clearParent)
              : old,
        );
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : "删除画布项失败");
        // 失败回滚：重新拉取服务端态（合并逻辑保留其他未保存编辑）
        void queryClient.invalidateQueries({
          queryKey: canvasQueryKey(canvasIdRef.current),
        });
      }
    },
    [applyItems, queryClient],
  );

  return {
    /** 本地可变副本（渲染态） */
    items,
    isLoading: query.isLoading,
    loadError: query.error,
    selectedIds,
    isSaving,
    saveError,
    /** 读取最新本地副本（事件回调中拿到同步最新值，避免闭包旧态） */
    getItems: useCallback((): CanvasItem[] => itemsRef.current, []),
    setSelection,
    clearSelection,
    toggleSelection,
    bringToFront,
    moveItems,
    endDrag,
    settleMembership,
    setGroupTitle,
    setGroupColor,
    createNoteItem,
    createGroup,
    deleteItems,
    flush,
  };
}

export type UseCanvasReturn = ReturnType<typeof useCanvas>;
