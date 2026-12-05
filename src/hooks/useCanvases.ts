// 画布实体状态中枢（多画布任务 R2，列表+选中持久化参照 useFlowcharts / useLayoutPrefs 模式）：
// - canvas_list 列表查询 + 新建 / 改名 / 删除 mutations（删除确认弹窗由调用方 App 组合）；
// - 当前选中画布持久化至 localStorage（key: qynote-active-canvas）；
//   画布被删 / 列表为空时回落第一张，持久化 id 不再出现在列表同样回落。

import { useCallback, useEffect, useRef, useState } from "react";
import {
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import type { CanvasEntity, NoteStatus } from "../lib/types";

export const CANVASES_QUERY_KEY = ["canvases"] as const;

/** 当前选中画布存储键 */
const ACTIVE_CANVAS_STORAGE_KEY = "qynote-active-canvas";

function loadActiveCanvasId(): string | null {
  try {
    const raw = window.localStorage.getItem(ACTIVE_CANVAS_STORAGE_KEY);
    return typeof raw === "string" && raw !== "" ? raw : null;
  } catch {
    return null;
  }
}

function saveActiveCanvasId(id: string | null): void {
  try {
    if (id === null) {
      window.localStorage.removeItem(ACTIVE_CANVAS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(ACTIVE_CANVAS_STORAGE_KEY, id);
    }
  } catch {
    // 忽略受限环境下的 localStorage 异常
  }
}

/** 画布列表查询。轻量入口：导航分组、「添加到画布」目标判定等复用。 */
export function useCanvasesQuery(): UseQueryResult<CanvasEntity[], Error> {
  return useQuery({
    queryKey: CANVASES_QUERY_KEY,
    queryFn: () => api.canvasList(),
  });
}

export function useCanvases() {
  const queryClient = useQueryClient();
  const listQuery = useCanvasesQuery();

  const [selectedId, setSelectedId] = useState<string | null>(loadActiveCanvasId);
  /** effect / 回调内读取最新选中值（避免闭包旧态） */
  const selectedIdRef = useRef(selectedId);

  const canvases: CanvasEntity[] = listQuery.data ?? [];

  // ---------------------------------------------------------------------------
  // 选中回落：持久化 id 已不在列表（被删 / 切库）或列表为空 → 回落第一张
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (listQuery.data === undefined) {
      return;
    }
    const current = selectedIdRef.current;
    if (current !== null && listQuery.data.some((canvas) => canvas.id === current)) {
      return;
    }
    const fallback = listQuery.data[0]?.id ?? null;
    if (fallback === current) {
      return;
    }
    selectedIdRef.current = fallback;
    setSelectedId(fallback);
    saveActiveCanvasId(fallback);
  }, [listQuery.data]);

  const selectCanvas = useCallback((id: string) => {
    selectedIdRef.current = id;
    setSelectedId(id);
    saveActiveCanvasId(id);
  }, []);

  // ---------------------------------------------------------------------------
  // 新建 / 改名 / 删除
  // ---------------------------------------------------------------------------
  const createCanvas = useCallback(
    async (name: string): Promise<CanvasEntity> => {
      const created = await api.canvasCreate(name);
      await queryClient.invalidateQueries({ queryKey: CANVASES_QUERY_KEY });
      // 新画布成为当前选中（「添加到画布」目标随之指向它）
      selectCanvas(created.id);
      return created;
    },
    [queryClient, selectCanvas],
  );

  const renameCanvas = useCallback(
    async (id: string, name: string): Promise<void> => {
      const trimmed = name.trim();
      if (trimmed === "") {
        return;
      }
      await api.canvasRename(id, trimmed);
      await queryClient.invalidateQueries({ queryKey: CANVASES_QUERY_KEY });
    },
    [queryClient],
  );

  const deleteCanvas = useCallback(
    async (id: string): Promise<boolean> => {
      const result = await api.canvasDelete(id);
      await queryClient.invalidateQueries({ queryKey: CANVASES_QUERY_KEY });
      // 删除的是当前画布时，选中回落由上方列表回落 effect 完成（id 已不在列表）
      return result.deleted;
    },
    [queryClient],
  );

  const updateCanvasMeta = useCallback(
    async (
      id: string,
      patch: { tags?: string[]; status?: NoteStatus },
    ): Promise<CanvasEntity> => {
      const updated = await api.canvasUpdateMeta(id, patch);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CANVASES_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ["tags"] }),
      ]);
      return updated;
    },
    [queryClient],
  );

  return {
    /** 画布列表（canvas_list，按 createdAt 排序） */
    canvases,
    isListLoading: listQuery.isLoading,
    listError: listQuery.error,
    /** 当前选中画布 id（列表未加载 / 为空时为 null） */
    selectedCanvasId: selectedId,
    selectCanvas,
    createCanvas,
    renameCanvas,
    updateCanvasMeta,
    deleteCanvas,
  };
}

export type UseCanvasesReturn = ReturnType<typeof useCanvases>;
