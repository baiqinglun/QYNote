import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { NoteTemplate, TemplateDeleteResult, TemplateUpsertInput } from "../lib/types";

export const TEMPLATES_QUERY_KEY = ["templates"] as const;

/** 模板列表（templates_list，按文件名排序）。staleTime 默认 0：每次打开对话框重读，手改文件即时生效。 */
export function useTemplates(enabled = true): UseQueryResult<NoteTemplate[], Error> {
  return useQuery({
    queryKey: TEMPLATES_QUERY_KEY,
    queryFn: () => api.templatesList(),
    enabled,
  });
}

/** 新建 / 更新 / 改名模板；成功后刷新列表。返回值含去重后的最终 fileName。 */
export function useUpsertTemplate(): UseMutationResult<NoteTemplate, Error, TemplateUpsertInput> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: TemplateUpsertInput) => api.templatesUpsert(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: TEMPLATES_QUERY_KEY });
    },
  });
}

/** 删除模板；成功后刷新列表。 */
export function useDeleteTemplate(): UseMutationResult<TemplateDeleteResult, Error, string> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (fileName: string) => api.templatesDelete(fileName),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: TEMPLATES_QUERY_KEY });
    },
  });
}
