import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { AiMemoryOverview } from "../lib/types";

/** AI 知识库记忆状态：overview 加载/刷新、LLM 整理与功能开关。 */
export interface AiMemoryState {
  /** ai_memory_read 结果；未加载完成或读取失败时为 undefined */
  overview: AiMemoryOverview | undefined;
  /** overview 初次加载中 */
  isLoading: boolean;
  /** overview 读取失败 */
  error: Error | null;
  /** 手动刷新 overview */
  refresh: () => void;
  /** 触发 LLM 整理（成功后自动刷新 overview） */
  consolidate: () => void;
  /** 整理请求进行中 */
  isConsolidating: boolean;
  /** 整理失败信息（命令报错或返回 ok=false 的 message） */
  consolidateError: string | null;
  /** 整理成功时后端返回的 message */
  consolidateMessage: string | null;
  /** 切换记忆开关（乐观更新，失败自动回滚） */
  setEnabled: (enabled: boolean) => void;
  /** 开关请求进行中 */
  isSetEnabledPending: boolean;
  /** 开关切换失败信息 */
  setEnabledError: string | null;
  /** 在文件管理器中打开 ai-memory 文件夹 */
  openDir: () => void;
}

/**
 * 知识库记忆（ai-memory/）前端状态。
 * AiPanel 与 SettingsDialog 共用同一 queryKey 缓存：面板加载数据，
 * 设置里的开关以乐观更新直接改写缓存，面板区块即时显隐。
 */
export function useAiMemory(enabled = true): AiMemoryState {
  const queryClient = useQueryClient();

  const overviewQuery = useQuery<AiMemoryOverview, Error>({
    queryKey: ["ai-memory"],
    queryFn: () => api.readAiMemory(),
    enabled,
  });

  const consolidateMutation = useMutation({
    mutationFn: () => api.consolidateAiMemory(),
    onSuccess: (result) => {
      // 整理会重写 INDEX / topics / changelog：成功后刷新 overview
      if (result.ok) {
        void queryClient.invalidateQueries({ queryKey: ["ai-memory"] });
      }
    },
  });

  const setEnabledMutation = useMutation({
    mutationFn: (value: boolean) => api.setAiMemoryEnabled(value),
    // 乐观更新：立即改写缓存中的 enabled，失败时回滚
    onMutate: async (value) => {
      await queryClient.cancelQueries({ queryKey: ["ai-memory"] });
      const previous = queryClient.getQueryData<AiMemoryOverview>(["ai-memory"]);
      if (previous !== undefined) {
        queryClient.setQueryData<AiMemoryOverview>(["ai-memory"], {
          ...previous,
          enabled: value,
        });
      }
      return { previous };
    },
    onError: (_error, _value, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData<AiMemoryOverview>(["ai-memory"], context.previous);
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["ai-memory"] });
    },
  });

  const consolidateError = consolidateMutation.isError
    ? consolidateMutation.error instanceof Error
      ? consolidateMutation.error.message
      : "整理记忆失败"
    : consolidateMutation.data !== undefined && !consolidateMutation.data.ok
      ? consolidateMutation.data.message
      : null;

  const consolidateMessage =
    consolidateMutation.data !== undefined && consolidateMutation.data.ok
      ? consolidateMutation.data.message
      : null;

  const setEnabledError = setEnabledMutation.isError
    ? setEnabledMutation.error instanceof Error
      ? setEnabledMutation.error.message
      : "切换知识库记忆开关失败"
    : null;

  return {
    overview: overviewQuery.data,
    isLoading: overviewQuery.isLoading,
    error: overviewQuery.error,
    refresh: () => {
      void overviewQuery.refetch();
    },
    consolidate: () => {
      consolidateMutation.mutate();
    },
    isConsolidating: consolidateMutation.isPending,
    consolidateError,
    consolidateMessage,
    setEnabled: (value: boolean) => {
      setEnabledMutation.mutate(value);
    },
    isSetEnabledPending: setEnabledMutation.isPending,
    setEnabledError,
    openDir: () => {
      void api.openAiMemoryDir().catch(() => undefined);
    },
  };
}
