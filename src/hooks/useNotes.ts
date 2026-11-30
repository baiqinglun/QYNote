import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { NoteKind, NoteSummary } from "../lib/types";

/** 笔记列表（可按类型过滤）。queryKey 含过滤条件，缓存互不污染。 */
export function useNotes(kind?: NoteKind): UseQueryResult<NoteSummary[], Error> {
  return useQuery({
    queryKey: ["notes", kind ?? null],
    queryFn: () => api.listNotes(kind),
  });
}
