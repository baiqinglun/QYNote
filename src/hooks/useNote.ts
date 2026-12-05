import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { NoteDetail } from "../lib/types";

/** 单条笔记详情（支持按需懒加载与短时缓存）。 */
export function useNote(
  id: string,
  enabled = true,
): UseQueryResult<NoteDetail, Error> {
  return useQuery({
    queryKey: ["note", id],
    queryFn: () => api.getNote(id),
    enabled: enabled && id !== "",
    staleTime: 30_000,
  });
}
