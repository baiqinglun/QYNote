import { useState } from "react";
import {
  useDeletePipeline,
  useSavePipeline,
  useSaveSchedule,
  useSchedules,
  useUpsertTemplate,
  type usePipelines,
} from "../../hooks";
import { api } from "../../lib/api";
import {
  DAILY_REPORT_TEMPLATE_CONTENT,
  PRESET_PIPELINE_NAMES,
  PRESET_SCHEDULE_DEFAULTS,
  PRESET_TEMPLATE_NAMES,
  WEEKLY_REPORT_TEMPLATE_CONTENT,
  presetPipelineSteps,
  type ReportPresetKind,
} from "../../lib/pipelinePresets";
import type { PipelineDef } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import {
  CalendarIcon,
  EditIcon,
  PanelLeftIcon,
  PipelineIcon,
  PlusIcon,
  SpinnerIcon,
  SunIcon,
  TrashIcon,
} from "../Icons";
import { PipelineBuilderDialog } from "./PipelineBuilderDialog";
import { ScheduleDialog } from "./ScheduleDialog";
import { PIPELINE_STEP_LABELS } from "./stepMeta";

interface PipelinesViewProps {
  query: ReturnType<typeof usePipelines>;
  busy: boolean;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  onRun: (id: string) => void;
  onDeleted: (id: string) => void;
  /** 瞬态提示（App 层右下角 notice，6 秒自动消失）：一键预设结果等共用 */
  onNotice?: (text: string) => void;
}

export function PipelinesView({
  query, busy, isFocusMode, onToggleFocusMode, onRun, onDeleted, onNotice,
}: PipelinesViewProps): JSX.Element {
  const [editor, setEditor] = useState<{ pipeline: PipelineDef | null } | null>(null);
  const [target, setTarget] = useState<PipelineDef | null>(null);
  const [scheduleTarget, setScheduleTarget] = useState<{ id: string; name: string } | null>(null);
  /** 进行中的一键预设（按钮转圈 + 防重入） */
  const [presetBusy, setPresetBusy] = useState<ReportPresetKind | null>(null);
  const deletion = useDeletePipeline();
  const schedulesQuery = useSchedules();
  const templatesUpsert = useUpsertTemplate();
  const savePipeline = useSavePipeline();
  const saveSchedule = useSaveSchedule();
  const scheduleCounts = new Map<string, number>();
  for (const schedule of schedulesQuery.data ?? []) {
    scheduleCounts.set(schedule.pipelineId, (scheduleCounts.get(schedule.pipelineId) ?? 0) + 1);
  }
  const iconButton = "rounded-md p-2 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40";

  function confirmDeletion(pipeline: PipelineDef) {
    if (busy) return;
    deletion.reset();
    setTarget(pipeline);
  }

  function remove() {
    if (!target || busy || deletion.isPending) return;
    deletion.mutate(target.id, {
      onSuccess: () => {
        onDeleted(target.id);
        setTarget(null);
      },
    });
  }

  /**
   * 一键预设（design.md §9.3）：templates_upsert（内置模板，存在即覆盖）→
   * pipeline_save（collect-period → ai-template → write-diary / create-note）→
   * schedule_save（每日 09:00 / 每周五 18:00）→ 打开定时配置。
   * 已存在同名管道时提示并直接跳到其调度配置（重名 -2 由后端兜底）。
   */
  async function applyPreset(kind: ReportPresetKind) {
    if (busy || presetBusy !== null) return;
    setPresetBusy(kind);
    try {
      const templateName = PRESET_TEMPLATE_NAMES[kind];
      const templates = await api.templatesList();
      const existingTemplate = templates.find((template) => template.name === templateName) ?? null;
      const savedTemplate = await templatesUpsert.mutateAsync({
        fileName: existingTemplate?.fileName ?? null,
        name: templateName,
        kind: "long",
        tags: [],
        content: kind === "daily" ? DAILY_REPORT_TEMPLATE_CONTENT : WEEKLY_REPORT_TEMPLATE_CONTENT,
      });
      const pipelineName = PRESET_PIPELINE_NAMES[kind];
      const pipelines = await api.pipelinesList();
      const existingPipeline = pipelines.find((pipeline) => pipeline.name === pipelineName);
      if (existingPipeline) {
        onNotice?.(`已存在管道「${pipelineName}」，已打开其定时配置`);
        setScheduleTarget(existingPipeline);
        return;
      }
      const saved = await savePipeline.mutateAsync({
        name: pipelineName,
        steps: presetPipelineSteps(kind, savedTemplate.fileName),
      });
      await saveSchedule.mutateAsync({
        pipelineId: saved.id,
        name: pipelineName,
        ...PRESET_SCHEDULE_DEFAULTS[kind],
      });
      onNotice?.(`已创建「${pipelineName}」，可在定时任务中调整触发时刻`);
      setScheduleTarget(saved);
    } catch (err) {
      onNotice?.(`创建预设失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPresetBusy(null);
    }
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-border-subtle px-4 py-3">
        <button type="button" className={iconButton} onClick={onToggleFocusMode}
          aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}>
          <PanelLeftIcon size={16} />
        </button>
        <h1 className="flex-1 text-base font-semibold text-fg">管道</h1>
        <button type="button" disabled={busy || presetBusy !== null} onClick={() => void applyPreset("daily")}
          title="一键创建「每日日报归纳」管道与定时任务（collect-period → AI 归纳 → 写入日记）"
          className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg shadow-sm transition-colors hover:bg-hover disabled:opacity-40">
          {presetBusy === "daily" ? <SpinnerIcon size={13} /> : <SunIcon size={13} />}
          每日日报归纳
        </button>
        <button type="button" disabled={busy || presetBusy !== null} onClick={() => void applyPreset("weekly")}
          title="一键创建「每周周报归纳」管道与定时任务（collect-period → AI 归纳 → 生成周报笔记）"
          className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg shadow-sm transition-colors hover:bg-hover disabled:opacity-40">
          {presetBusy === "weekly" ? <SpinnerIcon size={13} /> : <CalendarIcon size={13} />}
          每周周报归纳
        </button>
        <button type="button" onClick={() => setEditor({ pipeline: null })}
          className="inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg">
          <PlusIcon size={14} />新建管道
        </button>
      </header>
      <div className="scrollable flex-1 overflow-y-auto p-5">
        {query.isLoading ? <p role="status" className="text-sm text-fg-muted">正在加载管道…</p>
          : query.isError ? (
            <div role="alert" className="text-sm text-danger">
              {query.error.message}
              <button type="button" onClick={() => void query.refetch()} className="ml-2 text-accent">重试</button>
            </div>
          ) : !query.data?.length ? (
            <div className="mx-auto max-w-5xl rounded-lg border border-dashed border-border bg-canvas p-6 text-center">
              <p className="text-sm text-fg-muted">暂无管道。</p>
              <p className="mt-1 text-xs text-fg-muted">
                可从顶部「每日日报归纳 / 每周周报归纳」一键创建 AI 定时归纳，或「新建管道」自由编排。
              </p>
            </div>
          ) : (
            <ul className="mx-auto max-w-5xl divide-y divide-border-subtle rounded-lg border border-border bg-elevated">
              {query.data.map((pipeline) => (
                <li key={pipeline.id} className="flex flex-wrap items-center gap-3 px-4 py-3"
                  onContextMenu={(event) => {
                    event.preventDefault();
                    confirmDeletion(pipeline);
                  }}>
                  <PipelineIcon size={18} className="shrink-0 text-accent" />
                  <div className="min-w-0 flex-1 basis-44">
                    <h2 className="break-words text-sm font-medium text-fg">{pipeline.name}</h2>
                    <p className="mt-1 text-xs leading-5 text-fg-secondary">
                      {pipeline.steps.map((step) => PIPELINE_STEP_LABELS[step.type]).join(" → ")}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button type="button" disabled={busy} onClick={() => setScheduleTarget(pipeline)}
                      title="配置定时任务" aria-label={`配置「${pipeline.name}」的定时任务`}
                      className="inline-flex items-center gap-1 rounded-md border border-border px-3 py-1.5 text-xs text-fg hover:bg-hover disabled:opacity-40">
                      定时
                      {(scheduleCounts.get(pipeline.id) ?? 0) > 0 ? (
                        <span className="rounded-full bg-accent-soft px-1.5 text-[10px] font-medium leading-4 text-accent">
                          {scheduleCounts.get(pipeline.id)}
                        </span>
                      ) : null}
                    </button>
                    <button type="button" disabled={busy} className={iconButton}
                      aria-label={`编辑「${pipeline.name}」`} title="编辑管道"
                      onClick={() => setEditor({ pipeline })}><EditIcon size={15} /></button>
                    <button type="button" disabled={busy} className={iconButton}
                      aria-label={`删除「${pipeline.name}」`} title="删除管道"
                      onClick={() => confirmDeletion(pipeline)}><TrashIcon size={15} /></button>
                    <button type="button" disabled={busy} onClick={() => onRun(pipeline.id)}
                      className="rounded-md border border-border px-3 py-1.5 text-xs text-fg hover:bg-hover disabled:opacity-40">运行</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
      </div>
      <PipelineBuilderDialog isOpen={editor !== null} editing={editor?.pipeline ?? null} onClose={() => setEditor(null)} />
      <ScheduleDialog isOpen={scheduleTarget !== null} pipeline={scheduleTarget} onClose={() => setScheduleTarget(null)} />
      <ConfirmDialog isOpen={target !== null} title={`删除管道「${target?.name ?? ""}」？`}
        description={deletion.error?.message ?? "删除后无法恢复，已有运行记录会保留。"}
        isLoading={deletion.isPending} onClose={() => setTarget(null)}
        actions={[
          { label: "取消", variant: "ghost", onClick: () => setTarget(null) },
          { label: "确认删除", variant: "danger", disabled: busy, onClick: remove },
        ]}
      />
    </section>
  );
}
