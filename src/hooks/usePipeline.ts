// 流程管道状态中枢（订阅/清理模式参照 useAi.ts，查询+mutations 模式参照 useTemplates.ts）：
// - 管道列表查询 + 保存/删除 mutations（重名 -2 由后端处理）；
// - 运行历史查询（执行对话框打开时拉取，最近 20 条）；
// - 运行状态机：pipeline_run 触发 + `pipeline://progress` 事件按 runId 聚合每文件状态，
//   终态判定 + runs_list 轮询兜底/回填（事件流不含 noteIds，产出的笔记胶囊从运行记录读取）。

import { useCallback, useEffect, useRef, useState } from "react";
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
  PipelineDef,
  PipelineProgressEvent,
  PipelineRunRecord,
  PipelineRunStatus,
  PipelineSaveInput,
  PipelineStepState,
  RunPeriodInput,
  SaveScheduleInput,
  SchedulerEventPayload,
  TriggerRunRecord,
  TriggerSchedule,
} from "../lib/types";

export const PIPELINES_QUERY_KEY = ["pipelines"] as const;
export const PIPELINE_RUNS_QUERY_KEY = ["pipeline-runs"] as const;
export const SCHEDULES_QUERY_KEY = ["schedules"] as const;
export const TRIGGER_RUNS_QUERY_KEY = ["trigger-runs"] as const;

/**
 * 手动时间窗运行时合成文件条目的显示名（与后端 PeriodContext 缺省标题一致：
 * report_title 为空时合成 job 的 fileName = "时段内容" + ".md"，design.md §5.1/§9.4）。
 * 运行进度按 fileName 匹配事件，入口先放入此占位才能看到逐步骤实时状态。
 */
export const PERIOD_SYNTHETIC_FILE_NAME = "时段内容.md";

/** 运行结束判定的兜底轮询间隔（后端无显式 done 事件，靠事件流推断 + 此轮询纠偏） */
const RUN_POLL_MS = 3000;

/** 收尾回填运行记录的重试参数：等最后一条记录从 running 翻转为终态（约 5s 窗口） */
const FINALIZE_RECORD_RETRIES = 5;
const FINALIZE_RETRY_MS = 1000;

/** 管道列表（pipelines_list，updatedAt 倒序） */
export function usePipelines(enabled = true): UseQueryResult<PipelineDef[], Error> {
  return useQuery({
    queryKey: PIPELINES_QUERY_KEY,
    queryFn: () => api.pipelinesList(),
    enabled,
  });
}

/** 保存管道；成功后刷新列表。返回定义的 name 可能带 -2 后缀（重名时）。 */
export function useSavePipeline(): UseMutationResult<PipelineDef, Error, PipelineSaveInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PipelineSaveInput) => api.pipelineSave(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: PIPELINES_QUERY_KEY });
    },
  });
}

/** 删除管道；成功后刷新列表（运行历史保留，pipeline_name 为快照）。 */
export function useDeletePipeline(): UseMutationResult<{ deleted: boolean }, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.pipelineDelete(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: PIPELINES_QUERY_KEY });
    },
  });
}

/** 最近运行记录（pipeline_runs_list）。enabled 由调用方控制：执行对话框打开时拉取。 */
export function usePipelineRuns(enabled = true): UseQueryResult<PipelineRunRecord[], Error> {
  return useQuery({
    queryKey: PIPELINE_RUNS_QUERY_KEY,
    queryFn: () => api.pipelineRunsList(),
    enabled,
  });
}

/** 全部定时调度（schedules_list）。PipelinesView 徽标与 ScheduleDialog 共用。 */
export function useSchedules(enabled = true): UseQueryResult<TriggerSchedule[], Error> {
  return useQuery({
    queryKey: SCHEDULES_QUERY_KEY,
    queryFn: () => api.schedulesList(),
    enabled,
  });
}

/** 定时触发记录（trigger_runs_list，创建时间倒序，默认 50 条）。scheduleId 缺省 = 全部。 */
export function useTriggerRuns(
  scheduleId: string | null,
  enabled = true,
  limit = 50,
): UseQueryResult<TriggerRunRecord[], Error> {
  return useQuery({
    queryKey: [...TRIGGER_RUNS_QUERY_KEY, scheduleId, limit],
    queryFn: () => api.triggerRunsList(scheduleId, limit),
    enabled,
  });
}

/** 新建 / 更新调度；成功后刷新调度列表。 */
export function useSaveSchedule(): UseMutationResult<TriggerSchedule, Error, SaveScheduleInput> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: SaveScheduleInput) => api.scheduleSave(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: SCHEDULES_QUERY_KEY });
    },
  });
}

/** 删除调度（触发历史保留）；成功后刷新调度列表。 */
export function useDeleteSchedule(): UseMutationResult<{ deleted: boolean }, Error, string> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.scheduleDelete(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: SCHEDULES_QUERY_KEY });
    },
  });
}

/** 运行中的单个文件状态（事件聚合 + 运行记录回填） */
export interface PipelineFileRunState {
  /** 绝对路径（重试失败项时按此重新组装输入） */
  path: string;
  /** 显示名，同时是事件与运行记录的匹配键 */
  fileName: string;
  state: PipelineStepState;
  stepIndex: number;
  stepType: string | null;
  message: string | null;
  /** 产出笔记 id（来自运行记录 summary，事件流不携带） */
  noteIds: string[];
}

/** 一次运行的实时聚合态 */
export interface ActivePipelineRun {
  /** 后端运行 id；刚发起尚未拿到返回值（或首个事件未到）时为 null */
  runId: string | null;
  pipelineId: string;
  pipelineName: string;
  files: PipelineFileRunState[];
  okFiles: number;
  /** 是否已终结（全部文件 ok/failed，或轮询读到运行记录终态） */
  finished: boolean;
  /** 本地点过中止（最终状态以运行记录为准） */
  abortRequested: boolean;
  /** 运行记录回填的权威状态；仅靠事件流判定完成、尚未读到记录时为 null */
  recordStatus: PipelineRunStatus | null;
}

function isFileTerminal(state: PipelineStepState): boolean {
  return state === "ok" || state === "failed";
}

/** 取路径末段作为显示名（兼容 Windows 反斜杠） */
export function pipelineFileBaseName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || path;
}

/**
 * 运行状态机（每应用生命周期一个实例，随执行对话框常驻——
 * 对话框关闭后后台运行继续，进度订阅不断，重开可看到实时状态）：
 * - start：乐观建运行（runId 置 null 待回填）；invoke 返回 runId，或首个事件先行 adopt；
 * - 事件：按 runId 过滤，按 fileName 匹配更新（终态文件不回退）；
 * - 终态：全部文件 ok/failed 即视为结束，读 runs_list 回填 noteIds/error 并刷新缓存；
 * - 兜底：运行中每 3s 读 runs_list，读到该 runId 的非 running 记录即按记录对账收尾
 *   （事件丢失 / 中止后当前文件跑完停机，都靠这条路径确认最终状态）。
 */
export function usePipelineRunner(): {
  run: ActivePipelineRun | null;
  /** pipeline_run 启动即失败（未配置 AI / 已有运行 / 非法管道）的可读错误 */
  startError: string | null;
  start: (
    pipeline: Pick<PipelineDef, "id" | "name">,
    filePaths: string[],
    period?: RunPeriodInput | null,
  ) => Promise<void>;
  abort: () => Promise<void>;
  retryFailed: () => void;
} {
  const queryClient = useQueryClient();
  const [run, setRun] = useState<ActivePipelineRun | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const runRef = useRef<ActivePipelineRun | null>(null);
  /** 对账收尾去重（终态判定与轮询可能并发触发同一次收尾） */
  const finalizingRef = useRef(false);

  useEffect(() => {
    runRef.current = run;
  }, [run]);

  const finalizeRef = useRef<(runId: string | null) => Promise<void>>(async () => {});

  /** 按运行记录对账：以记录为权威覆盖每文件终态 / noteIds / 失败原因 / 总状态 */
  const applyRecord = useCallback((record: PipelineRunRecord | null) => {
    const base = runRef.current;
    if (!base) {
      return;
    }
    const next: ActivePipelineRun = {
      ...base,
      finished: true,
      okFiles: record ? record.okFiles : base.okFiles,
      recordStatus: record ? record.status : base.recordStatus,
      abortRequested: record?.status === "aborted" ? true : base.abortRequested,
      files: record
        ? base.files.map((file) => {
            const summary = record.summary.find((item) => item.fileName === file.fileName);
            if (!summary) {
              return file;
            }
            const state: PipelineStepState = summary.ok ? "ok" : "failed";
            return {
              ...file,
              state,
              message: summary.ok ? file.message : (summary.error ?? file.message ?? "处理失败"),
              noteIds: summary.ok ? summary.noteIds : file.noteIds,
            };
          })
        : base.files,
    };
    runRef.current = next;
    setRun(next);
  }, []);

  // ---------------------------------------------------------------------------
  // `pipeline://progress` 订阅（参照 useAi.ts 的 listen + 清理模式）
  // ---------------------------------------------------------------------------
  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    void listen<PipelineProgressEvent>("pipeline://progress", (event) => {
      const payload = event.payload;
      const current = runRef.current;
      if (!current || current.finished) {
        return;
      }
      if (current.runId !== null && payload.runId !== current.runId) {
        return;
      }
      // 运行级收尾事件（fileName 空 + stepType "run"）：终态权威信号，直接收尾
      // （finalize 会读运行记录对账权威状态与 noteIds）；轮询仅作事件丢失时的兜底
      if (payload.fileName === "" && payload.stepType === "run") {
        void finalizeRef.current(current.runId);
        return;
      }
      const files = current.files.map((file) => {
        if (file.fileName !== payload.fileName || isFileTerminal(file.state)) {
          return file;
        }
        // 运行级终态已在上方分支处理；文件级事件只会携带文件步骤状态
        if (payload.state === "done" || payload.state === "aborted") {
          return file;
        }
        return {
          ...file,
          state: payload.state,
          stepIndex: payload.stepIndex,
          stepType: payload.stepType,
          message: payload.message ?? file.message,
        };
      });
      const next: ActivePipelineRun = {
        ...current,
        runId: current.runId ?? payload.runId,
        files,
        okFiles: payload.totalFiles > 0 ? payload.okFiles : current.okFiles,
      };
      runRef.current = next;
      setRun(next);
      if (next.files.every((file) => isFileTerminal(file.state))) {
        void finalizeRef.current(next.runId);
      }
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
  }, []);

  /** 收尾：标记完成 → 运行记录回填（有界重试等终态记录落库）→ 刷新缓存 */
  const finalize = useCallback(
    async (runId: string | null) => {
      if (finalizingRef.current) {
        return;
      }
      finalizingRef.current = true;
      runRef.current =
        runRef.current && !runRef.current.finished
          ? { ...runRef.current, finished: true }
          : runRef.current;
      setRun((prev) => (prev && !prev.finished ? { ...prev, finished: true } : prev));

      // 事件流不含 noteIds / 权威状态：读最近运行记录回填。
      // 最后一个文件的 ok 事件与运行记录落库之间存在竞态——记录可能仍是 running
      // （甚至尚未写入），此时回填会丢 noteIds，因此有界重试等终态记录。
      let record: PipelineRunRecord | null = null;
      for (let attempt = 0; attempt < FINALIZE_RECORD_RETRIES; attempt += 1) {
        try {
          const records = await api.pipelineRunsList();
          const found = records.find((item) => item.id === runId) ?? null;
          if (found !== null && found.status !== "running") {
            record = found;
            break;
          }
          // found 为 null（记录未落库）或仍 running：重试等终态；重试耗尽保持事件推导态
        } catch {
          // 运行记录读取失败不阻塞收尾
        }
        if (attempt < FINALIZE_RECORD_RETRIES - 1) {
          await new Promise((resolve) => window.setTimeout(resolve, FINALIZE_RETRY_MS));
        }
      }
      applyRecord(record);
      await queryClient.invalidateQueries({ queryKey: PIPELINE_RUNS_QUERY_KEY });
      await queryClient.invalidateQueries({ queryKey: ["notes"] });
      await queryClient.invalidateQueries({ queryKey: ["note-cards"] });
      await queryClient.invalidateQueries({ queryKey: ["tags"] });
      await queryClient.invalidateQueries({ queryKey: ["resources"] });
      finalizingRef.current = false;
    },
    [applyRecord, queryClient],
  );

  useEffect(() => {
    finalizeRef.current = finalize;
  }, [finalize]);

  // ---------------------------------------------------------------------------
  // 兜底轮询：运行期间每 3s 读运行记录；读到非 running 即对账收尾
  // ---------------------------------------------------------------------------
  const runActive = run !== null && !run.finished;
  useEffect(() => {
    if (!runActive) {
      return;
    }
    let cancelled = false;
    const timer = window.setInterval(() => {
      const current = runRef.current;
      if (!current || current.finished || current.runId === null || cancelled) {
        return;
      }
      void api
        .pipelineRunsList()
        .then((records) => {
          if (cancelled) {
            return;
          }
          const record =
            records.find((item) => item.id === current.runId && item.status !== "running") ?? null;
          if (record) {
            applyRecord(record);
          }
        })
        .catch(() => undefined);
    }, RUN_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [runActive, applyRecord]);

  const start = useCallback(
    async (
      pipeline: Pick<PipelineDef, "id" | "name">,
      filePaths: string[],
      period?: RunPeriodInput | null,
    ) => {
      const active = runRef.current;
      if (active && !active.finished) {
        // 前端侧互斥兜底（后端同样全局互斥）
        return;
      }
      setStartError(null);
      const files: PipelineFileRunState[] = filePaths.map((path) => ({
        path,
        fileName: pipelineFileBaseName(path),
        state: "queued" as PipelineStepState,
        stepIndex: -1,
        stepType: null,
        message: null,
        noteIds: [],
      }));
      if (period) {
        // 时间窗运行：后端在队列头部插入合成 job（fileName 见 PERIOD_SYNTHETIC_FILE_NAME），
        // 前端放同名占位条目承接事件进度；空文件列表会让终态判定在首个事件即误判完成
        files.push({
          path: "",
          fileName: PERIOD_SYNTHETIC_FILE_NAME,
          state: "queued",
          stepIndex: -1,
          stepType: null,
          message: null,
          noteIds: [],
        });
      }
      const initial: ActivePipelineRun = {
        runId: null,
        pipelineId: pipeline.id,
        pipelineName: pipeline.name,
        files,
        okFiles: 0,
        finished: false,
        abortRequested: false,
        recordStatus: null,
      };
      runRef.current = initial;
      setRun(initial);
      try {
        const { runId } = await api.pipelineRun(pipeline.id, filePaths, period ?? null);
        // 事件可能先行 adopt 了 runId（对象身份判断），此时不要覆盖
        if (runRef.current === initial) {
          const adopted: ActivePipelineRun = { ...initial, runId };
          runRef.current = adopted;
          setRun(adopted);
        }
      } catch (err) {
        // 启动即失败（未配置 AI / 已有运行 / 非法管道）：整批不入运行态，落错误位
        if (runRef.current === initial) {
          runRef.current = null;
          setRun(null);
        }
        setStartError(err instanceof Error ? err.message : "启动管道失败");
      }
    },
    [],
  );

  const abort = useCallback(async () => {
    const current = runRef.current;
    if (!current || current.finished || current.runId === null) {
      return;
    }
    // 本地即时反馈；当前文件跑完后端置 aborted，最终状态由轮询对账确认
    const next = { ...current, abortRequested: true };
    runRef.current = next;
    setRun(next);
    try {
      await api.pipelineAbort(current.runId);
    } catch {
      // 后端已结束/已中止时忽略
    }
  }, []);

  const retryFailed = useCallback(() => {
    const current = runRef.current;
    if (!current) {
      return;
    }
    // 时间窗合成的占位条目（path 为空）没有独立输入可重试，跳过
    const failedPaths = current.files
      .filter((file) => file.state === "failed" && file.path !== "")
      .map((file) => file.path);
    if (failedPaths.length === 0) {
      return;
    }
    void start({ id: current.pipelineId, name: current.pipelineName }, failedPaths);
  }, [start]);

  return { run, startError, start, abort, retryFailed };
}

/**
 * 监听后端 `scheduler://event`（定时调度处置结果，design.md §8 事件契约）：
 * - fired / catch_up → 成功语义提示；skipped / failed → 提示原因；
 * - 失效触发记录与产出缓存（定时运行不进 usePipelineRunner 的实时视图，
 *   runId 过滤保持不变——进度以历史记录为准）。
 * 订阅模式与 useZoteroImportListener 相同：onNotice 经 ref 转发避免重复订阅。
 */
export function useSchedulerListener(onNotice?: (text: string) => void): void {
  const noticeRef = useRef(onNotice);
  noticeRef.current = onNotice;
  const queryClient = useQueryClient();

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;

    void listen<SchedulerEventPayload>("scheduler://event", ({ payload }) => {
      if (disposed) return;
      if (payload.outcome === "fired") {
        noticeRef.current?.(`定时任务「${payload.scheduleName}」已触发${payload.detail !== "" ? `：${payload.detail}` : ""}`);
      } else if (payload.outcome === "catch_up") {
        noticeRef.current?.(`定时任务「${payload.scheduleName}」已补跑错过的一次触发`);
      } else if (payload.outcome === "skipped") {
        noticeRef.current?.(`定时任务「${payload.scheduleName}」已跳过：${payload.detail || "无需执行"}`);
      } else {
        noticeRef.current?.(`定时任务「${payload.scheduleName}」失败：${payload.detail || "未知原因"}`);
      }
      // 触发记录 / 运行历史 / 产出（笔记、日记、标签、资料）缓存全部失效；
      // 日记归纳入写日记文件，一并失效
      for (const key of [
        "trigger-runs",
        "pipeline-runs",
        "notes",
        "note-cards",
        "tags",
        "resources",
        "diary",
      ]) {
        void queryClient.invalidateQueries({ queryKey: [key] });
      }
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
  }, [queryClient]);
}
