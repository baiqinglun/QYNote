// drawio 域数据中枢（镜像 useSketchesList / useSketches 分层，drawio 无场景
// 解析与标签状态，只做文件 IO + 防抖落盘由 DrawioEditor 侧防抖器驱动）：
// - useDrawios：列表查询 + 新建（含导入）/ 保存 / 改名 / 删除 mutations；
// - useDrawioDoc：单文档查询（staleTime: Infinity，编辑器只在装载时应用一次）。
// doc 缓存坑（spec react-pitfalls）：改名 / 删除必须 removeQueries 旧 doc key，
// 防止此后新建同名文档命中陈旧缓存、以旧内容覆盖新文件。

import { useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { DrawioDoc, DrawioListItem, DrawioMetaSaveInput, NoteStatus } from "../lib/types";

export const DRAWIOS_QUERY_KEY = ["drawios"] as const;

function drawioDocKey(file: string): readonly unknown[] {
  return [...DRAWIOS_QUERY_KEY, "doc", file];
}

/** drawio 列表与增删改 Hook（供 DrawIOView 复用）。 */
export function useDrawios() {
  const queryClient = useQueryClient();

  const listQuery = useQuery({
    queryKey: DRAWIOS_QUERY_KEY,
    queryFn: () => api.drawiosList(),
  });

  /** 新建（含导入）：content 空串 = 服务端落最小空白 mxfile；fileName 空 = 后端按 title 派生 + -2 去重 */
  const createDoc = useCallback(
    async (title: string, content: string): Promise<string> => {
      const created = await api.drawiosSave({ fileName: "", title, content });
      await queryClient.invalidateQueries({ queryKey: DRAWIOS_QUERY_KEY, exact: true });
      return created.fileName;
    },
    [queryClient],
  );

  /** 整文件覆写保存（编辑器防抖落盘）；同步 doc 缓存正文，列表大小/时间走失效刷新 */
  const saveDoc = useCallback(
    async (file: string, content: string): Promise<void> => {
      await api.drawiosSave({ fileName: file, title: "", content });
      queryClient.setQueryData<DrawioDoc>(drawioDocKey(file), (old) =>
        old ? { ...old, content } : old,
      );
      await queryClient.invalidateQueries({ queryKey: DRAWIOS_QUERY_KEY, exact: true });
    },
    [queryClient],
  );

  /**
   * 改名（标题 → 文件名联动）：走后端 `drawio_rename`（非法字符过滤 + -2 去重），
   * XML 内容不动。成功后清除旧文件名的 doc 缓存并返回最终文件名。
   */
  const renameDoc = useCallback(
    async (file: string, newTitle: string): Promise<string> => {
      const trimmed = newTitle.trim();
      if (trimmed === "") {
        return file;
      }
      const result = await api.drawiosRename(file, trimmed);
      const nextFile = result.fileName;
      await queryClient.invalidateQueries({ queryKey: DRAWIOS_QUERY_KEY, exact: true });
      if (nextFile !== file) {
        queryClient.removeQueries({ queryKey: drawioDocKey(file), exact: true });
      }
      return nextFile;
    },
    [queryClient],
  );

  /** 删除（幂等）；清除 doc 缓存，返回是否确有删除 */
  const deleteDoc = useCallback(
    async (file: string): Promise<boolean> => {
      const result = await api.drawiosDelete(file);
      await queryClient.invalidateQueries({ queryKey: DRAWIOS_QUERY_KEY, exact: true });
      queryClient.removeQueries({ queryKey: drawioDocKey(file), exact: true });
      return result.deleted;
    },
    [queryClient],
  );

  /**
   * 保存伴随元数据（合并语义：未传字段沿用既有值）。列表缓存同步更新对应条目，
   * 预览/标签/状态即时反映，无需整表失效。
   */
  const saveDocMeta = useCallback(
    async (file: string, patch: { tags?: string[]; status?: NoteStatus; thumb?: string }): Promise<void> => {
      const input: DrawioMetaSaveInput = { fileName: file, ...patch };
      await api.drawiosMetaSave(input);
      queryClient.setQueryData<DrawioListItem[]>(DRAWIOS_QUERY_KEY, (old) =>
        old?.map((item) =>
          item.fileName === file
            ? {
                ...item,
                tags: patch.tags ?? item.tags,
                status: patch.status ?? item.status,
                thumb: patch.thumb !== undefined ? (patch.thumb === "" ? undefined : patch.thumb) : item.thumb,
              }
            : item,
        ),
      );
    },
    [queryClient],
  );

  return {
    docs: listQuery.data ?? [],
    isListLoading: listQuery.isLoading,
    listError: listQuery.error,
    createDoc,
    saveDoc,
    saveDocMeta,
    renameDoc,
    deleteDoc,
  };
}

export type UseDrawiosReturn = ReturnType<typeof useDrawios>;

/** 单文档查询（编辑器 initialXml 来源；staleTime: Infinity 只在装载时应用） */
export function useDrawioDoc(file: string | null) {
  return useQuery({
    queryKey: drawioDocKey(file ?? ""),
    queryFn: () => api.drawiosGet(file ?? ""),
    enabled: file !== null,
    staleTime: Infinity,
  });
}
