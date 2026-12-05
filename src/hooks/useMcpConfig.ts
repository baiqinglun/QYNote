// MCP 服务配置（查询+mutation 模式参照 useZoteroConfig）。
// 契约（camelCase）见任务 design.md；后端字段漂移在本文件 normalizeMcpConfig
// 处收敛（隔离原则）：组件拿到的永远是字段齐全的 McpConfigPublic。

import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import type { McpConfigInput, McpConfigPublic, McpServerStatus } from "../lib/types";

export const MCP_CONFIG_QUERY_KEY = ["mcp-config"] as const;

/** 缺省端口（与后端缺省一致，PRD D1） */
export const MCP_DEFAULT_PORT = 23170;

/** 前端端口合法范围（保存时校验；后端同样校验） */
export const MCP_PORT_MIN = 1024;
export const MCP_PORT_MAX = 65535;

function pickNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * 后端字段漂移容错：字段缺失 / 形态不符时回退缺省（enabled=false / 端口 23170）。
 * - serverStatus 非法值按 stopped 处理（保守态：显示「已停止」而非运行中）；
 * - 端口钳制到 1–65535（保存校验前后端一致：1024–65535）；
 * - 错误详情依次尝试 serverMessage / serverError / message（后端 message 字段位置未定型）。
 */
function normalizeMcpConfig(raw: unknown): McpConfigPublic {
  const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const statusRaw = obj.serverStatus;
  const serverStatus: McpServerStatus =
    statusRaw === "running" || statusRaw === "stopped" || statusRaw === "error"
      ? statusRaw
      : "stopped";
  const portRaw =
    typeof obj.port === "number" && Number.isFinite(obj.port)
      ? Math.floor(obj.port)
      : MCP_DEFAULT_PORT;
  const serverPortRaw =
    typeof obj.serverPort === "number" && Number.isFinite(obj.serverPort)
      ? Math.floor(obj.serverPort)
      : null;
  return {
    enabled: obj.enabled === true,
    port: Math.min(Math.max(portRaw, 1), 65535),
    serverStatus,
    serverMessage:
      pickNonEmptyString(obj.serverMessage) ??
      pickNonEmptyString(obj.serverError) ??
      pickNonEmptyString(obj.message),
    serverPort: serverPortRaw,
  };
}

/** MCP 配置查询（enabled 由调用方控制：设置弹窗打开时拉取）。 */
export function useMcpConfig(enabled = true): UseQueryResult<McpConfigPublic, Error> {
  return useQuery<McpConfigPublic, Error>({
    queryKey: MCP_CONFIG_QUERY_KEY,
    queryFn: async () => normalizeMcpConfig(await api.getMcpConfig()),
    enabled,
  });
}

/** 保存配置（后端保存 + 热重启监听）；成功后以返回值刷新缓存（含最新服务状态）。 */
export function useSaveMcpConfig(): UseMutationResult<
  McpConfigPublic,
  Error,
  McpConfigInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: McpConfigInput) => api.saveMcpConfig(input),
    onSuccess: (config) => {
      queryClient.setQueryData(MCP_CONFIG_QUERY_KEY, normalizeMcpConfig(config));
    },
  });
}
