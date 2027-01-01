import { useEffect, useRef, useState } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api } from "../lib/api";
import type {
  SaveSyncConfigInput,
  SyncConfigPublic,
  SyncProgressEvent,
  SyncStatus,
  SyncTestResult,
} from "../lib/types";

/** 同步配置查询（sk 不回传，仅 hasSecret 标记）。 */
export function useSyncConfig(enabled = true): UseQueryResult<SyncConfigPublic, Error> {
  return useQuery<SyncConfigPublic, Error>({
    queryKey: ["sync-config"],
    queryFn: () => api.getSyncConfig(),
    enabled,
  });
}

/** 保存同步配置并同步缓存；成功后刷新状态（configured / hasSecret 可能变化）。 */
export function useSaveSyncConfig() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveSyncConfigInput) => api.saveSyncConfig(input),
    onSuccess: (config) => {
      queryClient.setQueryData(["sync-config"], config);
      void queryClient.invalidateQueries({ queryKey: ["sync-status"] });
    },
  });
}

/** 测试连接：校验已保存配置的凭据与桶可达（先保存再测试由调用方编排）。 */
export function useTestSyncConnection() {
  return useMutation({
    mutationFn: (): Promise<SyncTestResult> => api.testSyncConnection(),
  });
}

/** 触发「立即同步」；未配置 / 进行中会抛错，成功后立即刷新状态。 */
export function useSyncNow() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.syncNow(),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["sync-status"] }),
  });
}

/** 同步状态查询；运行中以 3s 轮询兜底，空闲时不轮询（进度事件驱动刷新）。 */
export function useSyncStatus(enabled = true): UseQueryResult<SyncStatus, Error> {
  return useQuery<SyncStatus, Error>({
    queryKey: ["sync-status"],
    queryFn: () => api.getSyncStatus(),
    enabled,
    refetchInterval: (query) => (query.state.data?.running ? 3000 : false),
  });
}

/** Refresh lists and discard inactive document caches after background sync. */
export function useSyncLibraryRefresh(onChanged?: (status: SyncStatus) => void, onError?: (message: string) => void): void {
  const queryClient = useQueryClient();
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<SyncProgressEvent>("sync://progress", ({ payload }) => {
      // A failed sync can still have applied earlier downloads locally.
      if (payload.stage !== "done" && payload.stage !== "error") return;
      if (payload.stage === "error") onErrorRef.current?.(payload.detail);
      void queryClient.cancelQueries({ queryKey: ["sync-status"], exact: true }).then(() =>
        api.getSyncStatus(),
      ).then((status) => {
        if (disposed) return;
        queryClient.setQueryData(["sync-status"], status);
        if (payload.stage === "done") onChangedRef.current?.(status);
      }).catch(() => {
        if (!disposed) void queryClient.invalidateQueries({ queryKey: ["sync-status"] });
      });
      for (const key of ["notes", "note-cards", "resources", "resource-reference-counts", "resource-backlinks", "tags", "templates", "canvases", "todos", "diary-templates"]) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
      // Mark active documents stale without replacing their drafts. Even an
      // Infinity-staleTime query must fetch the synced file on the next mount.
      for (const key of ["flowcharts", "sketches", "drawios", "diary"]) {
        void queryClient.invalidateQueries({ queryKey: [key], exact: true });
        const queryKey = [key, key === "diary" ? "entry" : "doc"];
        void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
        queryClient.removeQueries({ queryKey, type: "inactive" });
      }
      queryClient.removeQueries({ queryKey: ["note"], type: "inactive" });
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, [queryClient]);
}

export function useSyncProgress(keepCompleted = false): SyncProgressEvent | null {
  const [progress, setProgress] = useState<SyncProgressEvent | null>(null);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    void listen<SyncProgressEvent>("sync://progress", (event) => {
      const payload = event.payload;
      setProgress(payload.stage === "done" && !keepCompleted ? null : payload);
    }).then((fn) => {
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
  }, [keepCompleted]);

  return progress;
}
