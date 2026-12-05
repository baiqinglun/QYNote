// Zotero 本地接收服务配置（查询+mutation 模式参照 useSync.ts）。
// 契约（camelCase）见任务 design.md §3.4；后端字段漂移在本文件 normalizeZoteroConfig
// 处收敛（隔离原则）：组件拿到的永远是字段齐全的 ZoteroConfigPublic。

import { useEffect, useRef } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api } from "../lib/api";
import type {
  ZoteroConfigInput,
  ZoteroConfigPublic,
  ZoteroServerStatus,
} from "../lib/types";

export const ZOTERO_CONFIG_QUERY_KEY = ["zotero-config"] as const;

/** 缺省端口（与后端缺省一致，PRD D2） */
export const ZOTERO_DEFAULT_PORT = 23160;

/** 前端端口合法范围（保存时校验；后端同样校验） */
export const ZOTERO_PORT_MIN = 1024;
export const ZOTERO_PORT_MAX = 65535;

function pickNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * 后端字段漂移容错：字段缺失 / 形态不符时回退缺省（enabled=false / 端口 23160 / 自动=开（2026-12-01））。
 * - serverStatus 非法值按 stopped 处理（保守态：显示「已停止」而非运行中）；
 * - 错误详情依次尝试 serverMessage / serverError / message（后端 message 字段位置未定型）。
 */
function normalizeZoteroConfig(raw: unknown): ZoteroConfigPublic {
  const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const statusRaw = obj.serverStatus;
  const serverStatus: ZoteroServerStatus =
    statusRaw === "running" || statusRaw === "stopped" || statusRaw === "error"
      ? statusRaw
      : "stopped";
  const portRaw =
    typeof obj.port === "number" && Number.isFinite(obj.port)
      ? Math.floor(obj.port)
      : ZOTERO_DEFAULT_PORT;
  const serverPortRaw =
    typeof obj.serverPort === "number" && Number.isFinite(obj.serverPort)
      ? Math.floor(obj.serverPort)
      : null;
  return {
    enabled: obj.enabled === true,
    port: Math.min(Math.max(portRaw, 1), 65535),
    autoRunPipeline: obj.autoRunPipeline === true,
    defaultPipelineId: pickNonEmptyString(obj.defaultPipelineId),
    serverStatus,
    serverMessage:
      pickNonEmptyString(obj.serverMessage) ??
      pickNonEmptyString(obj.serverError) ??
      pickNonEmptyString(obj.message),
    serverPort: serverPortRaw,
  };
}

/** Zotero 配置查询（enabled 由调用方控制：设置弹窗打开时拉取）。 */
export function useZoteroConfig(enabled = true): UseQueryResult<ZoteroConfigPublic, Error> {
  return useQuery<ZoteroConfigPublic, Error>({
    queryKey: ZOTERO_CONFIG_QUERY_KEY,
    queryFn: async () => normalizeZoteroConfig(await api.getZoteroConfig()),
    enabled,
  });
}

/** 保存配置（后端保存 + 热重启监听）；成功后以返回值刷新缓存（含最新服务状态）。 */
export function useSaveZoteroConfig(): UseMutationResult<
  ZoteroConfigPublic,
  Error,
  ZoteroConfigInput
> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: ZoteroConfigInput) => api.saveZoteroConfig(input),
    onSuccess: (config) => {
      queryClient.setQueryData(ZOTERO_CONFIG_QUERY_KEY, normalizeZoteroConfig(config));
    },
  });
}

/** 监听后端 `zotero://imported` 事件，即时刷新笔记、标签与资料库列表。 */
export function useZoteroImportListener(
  dirtyNoteId: string | null,
  onNotice?: (text: string) => void,
): void {
  const dirtyId = useRef(dirtyNoteId);
  dirtyId.current = dirtyNoteId;
  // onNotice 经 ref 转发，避免回调身份变化导致重复订阅事件
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  const queryClient = useQueryClient();

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;

    void listen<{ noteId?: string; status?: string; reason?: string } | null>(
      "zotero://imported",
      ({ payload }) => {
        if (disposed) return;
        // Earlier receivers emitted null at completion. Refresh clean open details in that case too.
        const noteId = payload?.noteId;
        // skipped / aborted / failed：自动管道未产出 AI 笔记（元数据笔记保留），提示用户；
        // done 不提示（笔记内容已就地更新）
        if (payload?.status === "skipped") {
          noticeRef.current?.(payload.reason || "AI 阅读笔记未自动生成");
        } else if (payload?.status === "aborted" || payload?.status === "failed") {
          noticeRef.current?.("AI 阅读笔记生成未完成，已保留元数据笔记");
        }
        if (!payload || payload.status) {
          void queryClient.invalidateQueries({
            queryKey: noteId ? ["note", noteId] : ["note"],
            predicate: (query) => query.queryKey[1] !== dirtyId.current,
          });
          if (dirtyId.current && (!noteId || dirtyId.current === noteId)) {
            void queryClient.invalidateQueries({ queryKey: ["note", dirtyId.current], refetchType: "none" });
          }
          if (noteId) {
            void queryClient.invalidateQueries({ queryKey: ["note-links", noteId] });
            void queryClient.invalidateQueries({ queryKey: ["note-changelog", noteId] });
          }
          void queryClient.invalidateQueries({ queryKey: ["pipeline-runs"] });
        }
        void queryClient.invalidateQueries({ queryKey: ["notes"] });
        void queryClient.invalidateQueries({ queryKey: ["note-cards"] });
        void queryClient.invalidateQueries({ queryKey: ["tags"] });
        void queryClient.invalidateQueries({ queryKey: ["resources"] });
      },
    ).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [queryClient]);
}
