import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from "@tanstack/react-query";
import { api } from "../lib/api";
import type {
  DiaryDeleteResult,
  DiaryEntry,
  DiaryEntryMeta,
  DiaryTemplate,
  SaveDiaryInput,
  SaveDiaryTemplateInput,
} from "../lib/types";

export const DIARY_QUERY_KEY = ["diary"] as const;
export const DIARY_TEMPLATES_QUERY_KEY = ["diary-templates"] as const;

/** 单篇日记的 doc 缓存键（["diary", "entry", <date>]；列表失效时按前缀一并失效） */
export function diaryEntryQueryKey(entryDate: string): readonly unknown[] {
  return [...DIARY_QUERY_KEY, "entry", entryDate] as const;
}

/** 日记列表（diary_list，日历标记点数据源）。staleTime 默认 0：保存/删除后即时刷新。 */
export function useDiaryList(enabled = true): UseQueryResult<DiaryEntryMeta[], Error> {
  return useQuery({
    queryKey: DIARY_QUERY_KEY,
    queryFn: () => api.diaryList(),
    enabled,
  });
}

/** 单篇日记（diary_get；不存在返回 exists=false + 空 content，不抛错） */
export function useDiaryEntry(entryDate: string): UseQueryResult<DiaryEntry, Error> {
  return useQuery({
    queryKey: diaryEntryQueryKey(entryDate),
    queryFn: () => api.diaryGet(entryDate),
  });
}

/** 日记模板列表（diary_templates_list，按文件名排序） */
export function useDiaryTemplates(enabled = true): UseQueryResult<DiaryTemplate[], Error> {
  return useQuery({
    queryKey: DIARY_TEMPLATES_QUERY_KEY,
    queryFn: () => api.diaryTemplatesList(),
    enabled,
  });
}

/** 保存日记（同日重复保存即覆盖）；成功后刷新列表与单篇缓存（["diary"] 前缀一并失效，日历标记点同步更新） */
export function useDiarySaveMutation(): UseMutationResult<DiaryEntryMeta, Error, SaveDiaryInput> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: SaveDiaryInput) => api.diarySave(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: DIARY_QUERY_KEY });
    },
  });
}

/** 删除日记（幂等）；成功后刷新列表与单篇缓存 */
export function useDiaryDeleteMutation(): UseMutationResult<DiaryDeleteResult, Error, string> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (entryDate: string) => api.diaryDelete(entryDate),
    onSuccess: (result) => {
      if (result.deleted) {
        void queryClient.invalidateQueries({ queryKey: DIARY_QUERY_KEY });
      }
    },
  });
}

/** 新建 / 编辑日记模板（重名由后端 -2 去重）；成功后刷新模板列表 */
export function useDiaryTemplatesSaveMutation(): UseMutationResult<DiaryTemplate, Error, SaveDiaryTemplateInput> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: SaveDiaryTemplateInput) => api.diaryTemplatesSave(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: DIARY_TEMPLATES_QUERY_KEY });
    },
  });
}

/** 改名日记模板的入参（对应 diary_templates_rename 的 name / new_name 两个独立参数） */
export interface DiaryTemplateRenameInput {
  name: string;
  newName: string;
}

/** 改名日记模板（冲突自动 -2，返回最终名）；成功后刷新模板列表 */
export function useDiaryTemplatesRenameMutation(): UseMutationResult<DiaryTemplate, Error, DiaryTemplateRenameInput> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: DiaryTemplateRenameInput) => api.diaryTemplatesRename(input.name, input.newName),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: DIARY_TEMPLATES_QUERY_KEY });
    },
  });
}

/** 删除日记模板（幂等）；成功后刷新模板列表 */
export function useDiaryTemplatesDeleteMutation(): UseMutationResult<DiaryDeleteResult, Error, string> {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (name: string) => api.diaryTemplatesDelete(name),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: DIARY_TEMPLATES_QUERY_KEY });
    },
  });
}
