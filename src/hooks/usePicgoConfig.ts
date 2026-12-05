// PicGo 图床配置（查询+mutation 模式参照 useZoteroConfig.ts）。
// 契约（camelCase）见任务 design.md §3.4；后端字段漂移在本文件 normalizePicgoConfig
// 处收敛（隔离原则）：组件拿到的永远是字段齐全的 PicgoConfigPublic。

import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { api } from "../lib/api";
import type {
  PicgoConfigInput,
  PicgoConfigPublic,
  PicgoPasteImageMode,
  PicgoTestResult,
} from "../lib/types";

export const PICGO_CONFIG_QUERY_KEY = ["picgo-config"] as const;

/** 缺省服务器地址（与后端缺省一致，PicGo Server 本机默认端口） */
export const PICGO_DEFAULT_SERVER_URL = "http://127.0.0.1:36677";

/** 粘贴图片行为的合法取值（漂移回退默认 library） */
const PASTE_IMAGE_MODES: PicgoPasteImageMode[] = ["library", "upload"];

/**
 * 后端字段漂移容错：字段缺失 / 形态不符时回退缺省（默认地址 / library 模式）。
 * - serverUrl 非非空字符串时回退默认地址（不做 URL 形态判断：保存校验在后端与表单层）；
 * - pasteImageMode 非法值按 library 处理（保守态：粘贴先入库，与默认行为一致）。
 */
function normalizePicgoConfig(raw: unknown): PicgoConfigPublic {
  const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const modeRaw = obj.pasteImageMode;
  const pasteImageMode: PicgoPasteImageMode = PASTE_IMAGE_MODES.includes(
    modeRaw as PicgoPasteImageMode,
  )
    ? (modeRaw as PicgoPasteImageMode)
    : "library";
  const serverUrl =
    typeof obj.serverUrl === "string" && obj.serverUrl.trim() !== ""
      ? obj.serverUrl
      : PICGO_DEFAULT_SERVER_URL;
  return { serverUrl, pasteImageMode };
}

/** PicGo 配置查询（enabled 由调用方控制：设置弹窗打开时拉取）。 */
export function usePicgoConfig(enabled = true): UseQueryResult<PicgoConfigPublic, Error> {
  return useQuery<PicgoConfigPublic, Error>({
    queryKey: PICGO_CONFIG_QUERY_KEY,
    queryFn: async () => normalizePicgoConfig(await api.getPicgoConfig()),
    enabled,
  });
}

/** 保存图床配置（后端校验 http(s) URL 与模式后落库）；成功后以返回值刷新缓存。 */
export function useSavePicgoConfig(): UseMutationResult<
  PicgoConfigPublic,
  Error,
  PicgoConfigInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PicgoConfigInput) => api.savePicgoConfig(input),
    onSuccess: (config) => {
      queryClient.setQueryData(PICGO_CONFIG_QUERY_KEY, normalizePicgoConfig(config));
    },
  });
}

/** 测试 PicGo 连接（用已保存地址）；不可达返回 `{ ok: false, message }`，不抛错。 */
export function useTestPicgoConnection(): UseMutationResult<PicgoTestResult, Error> {
  return useMutation({
    mutationFn: (): Promise<PicgoTestResult> => api.testPicgoConnection(),
  });
}
