import { useMutation, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { NoteDetail, NoteStatus, SaveInput, SaveResult } from "../lib/types";

/**
 * 保存成功后刷新详情。失败时保留编辑器原有数据，避免版本冲突丢失草稿。
 */
export function useSaveNote(): UseMutationResult<SaveResult, Error, SaveInput> {
  const queryClient = useQueryClient();

  return useMutation({
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: ["note", input.id] });
    },
    mutationFn: (input: SaveInput) => api.saveNote(input),
    onSuccess: (result, variables) => {
      queryClient.setQueryData<NoteDetail>(["note", variables.id], (current) => current ? {
        ...current,
        title: variables.title.trim(),
        kind: variables.kind,
        status: variables.status ?? current.status,
        content: variables.content,
        tags: variables.tags ?? current.tags,
        properties: variables.properties ?? current.properties,
        revision: result.revision,
        saveVersion: result.saveVersion,
        updatedAt: result.savedAt,
      } : current);
      void queryClient.invalidateQueries({ queryKey: ["notes"] });
      void queryClient.invalidateQueries({ queryKey: ["note-cards"] });
      void queryClient.invalidateQueries({ queryKey: ["note-links"] });
      void queryClient.invalidateQueries({ queryKey: ["resource-backlinks"] });
      void queryClient.invalidateQueries({ queryKey: ["resource-reference-counts"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
      if (variables.bumpVersion !== false) {
        void queryClient.invalidateQueries({ queryKey: ["note-changelog", variables.id] });
      }
    },
  });
}

/** 快捷切换笔记状态（草稿 ↔ 已归档，不触发版本号递增）。 */
export function useToggleNoteStatus(): UseMutationResult<
  SaveResult,
  Error,
  { id: string; nextStatus: NoteStatus }
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, nextStatus }) => {
      const detail = await api.getNote(id);
      return api.saveNote({
        id: detail.id,
        baseVersion: detail.saveVersion,
        baseRevision: detail.revision,
        title: detail.title,
        kind: detail.kind,
        status: nextStatus,
        content: detail.content,
        tags: detail.tags,
        bumpVersion: false,
      });
    },
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["notes"] });
      void queryClient.invalidateQueries({ queryKey: ["note-cards"] });
      void queryClient.invalidateQueries({ queryKey: ["note", variables.id] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
    },
  });
}
