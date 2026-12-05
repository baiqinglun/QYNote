import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import type { LibraryInfo, SwitchLibraryInput } from "../lib/types";

/** 查询当前项目文件夹与默认项目文件夹路径。 */
export function useLibraryInfo(enabled = true): UseQueryResult<LibraryInfo, Error> {
  return useQuery({
    queryKey: ["library-info"],
    queryFn: () => api.getLibraryInfo(),
    enabled,
  });
}

/** 切换自定义项目文件夹；成功后刷新全库数据缓存。 */
export function useSwitchLibraryFolder(): UseMutationResult<
  LibraryInfo,
  Error,
  SwitchLibraryInput
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: SwitchLibraryInput) => api.setLibraryFolder(input),
    onSuccess: (info) => {
      queryClient.setQueryData(["library-info"], info);
      void queryClient.invalidateQueries();
    },
  });
}

/** 恢复默认项目文件夹；成功后刷新全库数据缓存。 */
export function useResetLibraryFolder(): UseMutationResult<
  LibraryInfo,
  Error,
  boolean | undefined
> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (copyExisting?: boolean) => api.resetLibraryFolder(copyExisting ?? false),
    onSuccess: (info) => {
      queryClient.setQueryData(["library-info"], info);
      void queryClient.invalidateQueries();
    },
  });
}
