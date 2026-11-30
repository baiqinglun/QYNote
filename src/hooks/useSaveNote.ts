import { useMutation, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { SaveInput, SaveResult } from "../lib/types";

/**
 * 保存笔记。无论成败都重新拉取列表与该笔记：
 * - 成功 → 拿到新版本与 updated_at；
 * - 版本冲突 → 编辑器刷新为库中最新内容（onError 时 currentVersion 随错误抛出）。
 */
export function useSaveNote(): UseMutationResult<SaveResult, Error, SaveInput> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: SaveInput) => api.saveNote(input),
    onSettled: (_data, _error, variables) => {
      void queryClient.invalidateQueries({ queryKey: ["notes"] });
      void queryClient.invalidateQueries({ queryKey: ["note", variables.id] });
    },
  });
}
