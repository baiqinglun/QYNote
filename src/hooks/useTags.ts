import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import type { RenameTagOutcome, TagUsage } from "../lib/types";

/** 全库公用标签列表（按使用频次降序、名称升序）。 */
export function useTags(): UseQueryResult<string[], Error> {
  return useQuery({
    queryKey: ["tags"],
    queryFn: () => api.listTags(),
  });
}

/** 全库标签 + 使用计数的查询键（标签管理页用）。 */
export const TAGS_WITH_COUNT_QUERY_KEY = ["tags-with-count"] as const;

/** 全库标签 + 使用计数（频次降序、名称升序）。 */
export function useTagsWithCount(): UseQueryResult<TagUsage[], Error> {
  return useQuery({
    queryKey: TAGS_WITH_COUNT_QUERY_KEY,
    queryFn: () => api.listTagsWithCount(),
  });
}

/**
 * 标签写操作成功后的统一缓存失效：标签词表、计数列表、笔记列表，
 * 以及全部已打开的笔记详情（前缀匹配 `["note", id]`——标签重命名/删除
 * 会改变已打开笔记的标签区，且 mutation 入参不含笔记 id，无法精确指向）。
 */
function invalidateTagCaches(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: ["tags"] });
  void queryClient.invalidateQueries({ queryKey: TAGS_WITH_COUNT_QUERY_KEY });
  void queryClient.invalidateQueries({ queryKey: ["notes"] });
  void queryClient.invalidateQueries({ queryKey: ["note-cards"] });
  void queryClient.invalidateQueries({ queryKey: ["note"] });
}

/** 创建独立标签并刷新标签词表。 */
export function useCreateTag(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => api.createTag(name),
    onSuccess: () => invalidateTagCaches(queryClient),
  });
}

/** 重命名标签（目标名已存在 → 自动合并）；成功后失效标签与笔记缓存。 */
export function useRenameTag(): UseMutationResult<
  RenameTagOutcome,
  Error,
  { old: string; new: string }
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { old: string; new: string }) =>
      api.renameTag(input.old, input.new),
    onSuccess: () => {
      invalidateTagCaches(queryClient);
    },
  });
}

/** 删除标签（从全部笔记移除）；成功后失效标签与笔记缓存。 */
export function useDeleteTag(): UseMutationResult<number, Error, string> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (name: string) => api.deleteTag(name),
    onSuccess: () => {
      invalidateTagCaches(queryClient);
    },
  });
}
