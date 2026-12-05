import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { NoteGridItem, NoteKind } from "../lib/types";

/** 笔记网格卡片列表（含正文摘要与标签）。 */
export function useNoteCards(kind?: NoteKind): UseQueryResult<NoteGridItem[], Error> {
  return useQuery({
    queryKey: ["note-cards", kind ?? null],
    queryFn: () => api.listNoteCards(kind),
  });
}
