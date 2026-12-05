import { useCallback } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import {
  newFilterId,
  normalizeSavedFilters,
  type FilterMatchMode,
  type FilterRule,
  type SavedFilter,
} from "../lib/noteFilters";

export const SAVED_FILTERS_QUERY_KEY = ["saved-filters"] as const;

export interface UpsertSavedFilterInput {
  id?: string;
  name: string;
  matchMode: FilterMatchMode;
  rules: FilterRule[];
}

/** 已保存筛选器 CRUD（存库内 app_settings，随项目文件夹切换自动刷新）。 */
export function useSavedFilters() {
  const queryClient = useQueryClient();
  const query = useQuery<SavedFilter[], Error>({
    queryKey: SAVED_FILTERS_QUERY_KEY,
    queryFn: async () => normalizeSavedFilters(await api.getSavedFilters()),
  });

  const saveMutation = useMutation<SavedFilter[], Error, SavedFilter[]>({
    mutationFn: async (next) => normalizeSavedFilters(await api.saveSavedFilters(next)),
    onSuccess: (saved) => {
      queryClient.setQueryData(SAVED_FILTERS_QUERY_KEY, saved);
    },
  });

  const upsertFilter = useCallback(
    async (input: UpsertSavedFilterInput): Promise<SavedFilter> => {
      const current = query.data ?? [];
      const now = new Date().toISOString();
      const trimmedName = input.name.trim() || "未命名筛选器";
      const existing = input.id
        ? current.find((item) => item.id === input.id)
        : undefined;

      const nextItem: SavedFilter = existing
        ? {
            ...existing,
            name: trimmedName,
            matchMode: input.matchMode,
            rules: input.rules,
            updatedAt: now,
          }
        : {
            id: newFilterId(),
            name: trimmedName,
            matchMode: input.matchMode,
            rules: input.rules,
            createdAt: now,
            updatedAt: now,
          };

      const nextList = existing
        ? current.map((item) => (item.id === existing.id ? nextItem : item))
        : [...current, nextItem];

      const saved = await saveMutation.mutateAsync(nextList);
      return saved.find((item) => item.id === nextItem.id) ?? nextItem;
    },
    [query.data, saveMutation],
  );

  const deleteFilter = useCallback(
    async (id: string): Promise<void> => {
      const current = query.data ?? [];
      const nextList = current.filter((item) => item.id !== id);
      await saveMutation.mutateAsync(nextList);
    },
    [query.data, saveMutation],
  );

  return {
    filters: query.data ?? [],
    isLoading: query.isLoading,
    error: query.error,
    isSaving: saveMutation.isPending,
    upsertFilter,
    deleteFilter,
  };
}
