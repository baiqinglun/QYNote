import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import type {
  NoteChangelog,
  NoteLinksResult,
  UpdateRevisionSummaryInput,
} from "../lib/types";

export function useNotePropertyKeys(enabled: boolean): UseQueryResult<string[], Error> {
  return useQuery({
    queryKey: ["notes", "property-keys"],
    queryFn: () => api.listPropertyKeys(),
    enabled,
  });
}

/** 查询笔记的正向链接与反向链接。 */
export function useNoteLinks(id: string): UseQueryResult<NoteLinksResult, Error> {
  return useQuery({
    queryKey: ["note-links", id],
    queryFn: () => api.listNoteLinks(id),
  });
}

/** 查询笔记的版本修改说明及伴生 `.info.md` 文件内容。 */
export function useNoteChangelog(id: string): UseQueryResult<NoteChangelog, Error> {
  return useQuery({
    queryKey: ["note-changelog", id],
    queryFn: () => api.getNoteChangelog(id),
  });
}

/** 修改某条版本说明文案；成功后更新对应笔记的 changelog 缓存。 */
export function useUpdateRevisionSummary(): UseMutationResult<
  NoteChangelog,
  Error,
  UpdateRevisionSummaryInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateRevisionSummaryInput) =>
      api.updateRevisionSummary(input),
    onSuccess: (data) => {
      queryClient.setQueryData(["note-changelog", data.noteId], data);
    },
  });
}
