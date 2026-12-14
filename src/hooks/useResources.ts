import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import type {
  AddResourceFromPathInput,
  AddResourceInput,
  AddWebResourceInput,
  NoteSummary,
  ResourceCategory,
  ResourceItem,
  ResourcePreview,
  UpdateResourceInput,
  UpdateWebResourceInput,
} from "../lib/types";

/** 资料库文件列表（可选按分类过滤）。 */
export function useResources(
  category?: ResourceCategory,
): UseQueryResult<ResourceItem[], Error> {
  return useQuery({
    queryKey: ["resources", category ?? null],
    queryFn: () => api.listResources(category),
  });
}

/** 导入文件到资料库；成功后刷新列表与公用标签词表。 */
export function useAddResource(): UseMutationResult<
  ResourceItem,
  Error,
  AddResourceInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AddResourceInput) => api.addResource(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["resources"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
    },
  });
}

/** 按本地磁盘路径流式复制文件到资料库；成功后刷新列表与公用标签词表。 */
export function useAddResourceFromPath(): UseMutationResult<
  ResourceItem,
  Error,
  AddResourceFromPathInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AddResourceFromPathInput) => api.addResourceFromPath(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["resources"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
    },
  });
}

/** 更新资料文件名称、备注或标签；成功后刷新列表、标签与笔记引用。 */
export function useUpdateResource(): UseMutationResult<
  ResourceItem,
  Error,
  UpdateResourceInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateResourceInput) => api.updateResource(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["resources"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
      void queryClient.invalidateQueries({ queryKey: ["note-links"] });
    },
  });
}

/** 新增网页收藏（纯 DB 条目）；成功后刷新列表与公用标签词表。 */
export function useAddWebResource(): UseMutationResult<
  ResourceItem,
  Error,
  AddWebResourceInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AddWebResourceInput) => api.addWebResource(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["resources"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
      void queryClient.invalidateQueries({ queryKey: ["note-links"] });
    },
  });
}

/** 更新网页收藏的标题、网址、备注或标签；成功后刷新列表、标签与笔记引用。 */
export function useUpdateWebResource(): UseMutationResult<
  ResourceItem,
  Error,
  UpdateWebResourceInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateWebResourceInput) => api.updateWebResource(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["resources"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
      void queryClient.invalidateQueries({ queryKey: ["note-links"] });
    },
  });
}

/** 删除资料文件；成功后移除预览/反链缓存并刷新列表、标签与笔记正链。 */
export function useDeleteResource(): UseMutationResult<void, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteResource(id),
    onSuccess: (_data, id) => {
      queryClient.removeQueries({ queryKey: ["resource-preview", id] });
      queryClient.removeQueries({ queryKey: ["resource-backlinks", id] });
      void queryClient.invalidateQueries({ queryKey: ["resources"] });
      void queryClient.invalidateQueries({ queryKey: ["tags"] });
      void queryClient.invalidateQueries({ queryKey: ["note-links"] });
    },
  });
}

/** 读取单个资料文件的内置预览内容。 */
export function useResourcePreview(
  id: string | null,
  isLinked = false,
): UseQueryResult<ResourcePreview, Error> {
  return useQuery({
    queryKey: ["resource-preview", id],
    queryFn: () => api.readResourcePreview(id ?? ""),
    enabled: id !== null,
    refetchOnWindowFocus: isLinked,
  });
}

/** 查询引用指定资料库文件的笔记摘要列表。 */
export function useResourceBacklinks(
  id: string | null,
): UseQueryResult<NoteSummary[], Error> {
  return useQuery({
    queryKey: ["resource-backlinks", id],
    queryFn: () => api.listResourceBacklinks(id ?? ""),
    enabled: id !== null,
  });
}
