import { useMutation, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { ImportNotesInput, ImportNotesResult } from "../lib/types";

/** 批量导入卡片或长笔记；成功后刷新列表与网格缓存。 */
export function useImportNotes(): UseMutationResult<
  ImportNotesResult,
  Error,
  ImportNotesInput
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: ImportNotesInput) => api.importNotes(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["notes"] });
      void queryClient.invalidateQueries({ queryKey: ["note-cards"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
    },
  });
}
