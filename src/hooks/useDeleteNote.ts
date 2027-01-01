import { useMutation, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { api } from "../lib/api";

/** 删除笔记；成功后清掉详情缓存并刷新列表。 */
export function useDeleteNote(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => api.deleteNote(id),
    onSuccess: (_data, id) => {
      queryClient.removeQueries({ queryKey: ["note", id] });
      queryClient.removeQueries({ queryKey: ["note-changelog", id] });
      void queryClient.invalidateQueries({ queryKey: ["notes"] });
      void queryClient.invalidateQueries({ queryKey: ["note-cards"] });
      void queryClient.invalidateQueries({ queryKey: ["note-links"] });
      void queryClient.invalidateQueries({ queryKey: ["resource-backlinks"] });
      void queryClient.invalidateQueries({ queryKey: ["resource-reference-counts"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
      void queryClient.invalidateQueries({ queryKey: ["deleted-notes"] });
    },
  });
}
