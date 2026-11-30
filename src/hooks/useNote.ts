import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { NoteDetail } from "../lib/types";

/** 单条笔记详情。 */
export function useNote(id: string): UseQueryResult<NoteDetail, Error> {
  return useQuery({
    queryKey: ["note", id],
    queryFn: () => api.getNote(id),
  });
}
