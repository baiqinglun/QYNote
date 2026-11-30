import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type { RecoveryReport } from "../lib/types";

/**
 * 启动恢复报告。数据来自应用 setup 阶段一次性执行的结果，
 * 不会变化，因此视为永久新鲜。
 */
export function useRecoveryReport(): UseQueryResult<RecoveryReport, Error> {
  return useQuery({
    queryKey: ["recovery"],
    queryFn: () => api.getRecoveryReport(),
    staleTime: Number.POSITIVE_INFINITY,
  });
}
