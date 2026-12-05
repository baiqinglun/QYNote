import { useMutation, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { CreateNoteInput, NoteDetail } from "../lib/types";

/** 新建笔记；成功后刷新列表。 */
export function useCreateNote(): UseMutationResult<NoteDetail, Error, CreateNoteInput> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: CreateNoteInput) => api.createNote(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["notes"] });
      void queryClient.invalidateQueries({ queryKey: ["note-cards"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
    },
  });
}
