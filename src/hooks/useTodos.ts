import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { TodoDeleteResult, TodoItem, UpsertTodoInput } from "../lib/types";

export const TODOS_QUERY_KEY = ["todos"] as const;

/** 待办列表（todos_list，date 升序 null 最后 + createdAt 排序）。staleTime 默认 0：保存/删除后即时刷新。 */
export function useTodos(enabled = true): UseQueryResult<TodoItem[], Error> {
  return useQuery({
    queryKey: TODOS_QUERY_KEY,
    queryFn: () => api.todosList(),
    enabled,
  });
}

/**
 * 新建 / 更新待办。后端返回排序后全量列表，直接 setQueryData 覆盖缓存——
 * 无 refetch 中间态，列表/日历色块一次同步。
 */
export function useTodosUpsertMutation(): UseMutationResult<TodoItem[], Error, UpsertTodoInput> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: UpsertTodoInput) => api.todosUpsert(input),
    onSuccess: (list) => {
      queryClient.setQueryData(TODOS_QUERY_KEY, list);
    },
  });
}

/** 删除待办（幂等）；成功后失效列表缓存重新拉取 */
export function useTodosDeleteMutation(): UseMutationResult<TodoDeleteResult, Error, string> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => api.todosDelete(id),
    onSuccess: (result) => {
      if (result.deleted) {
        void queryClient.invalidateQueries({ queryKey: TODOS_QUERY_KEY });
      }
    },
  });
}
