// 定时调度管理对话框（design.md §9.2）：单个管道的调度列表 + 新建/编辑表单
// （触发规则编辑器 + 下次运行时间预览，前端按后端 next_slot 同款算法复算）
// + 该调度触发历史（时间 / 结果徽标 / 补跑 / 失败原因）。

import { useEffect, useId, useRef, useState } from "react";
import {
  useDeleteSchedule,
  useDialogFocus,
  useSaveSchedule,
  useSchedules,
  useTriggerRuns,
} from "../../hooks";
import { formatFullLocalTime } from "../../lib/format";
import {
  describeScheduleTime,
  formatScheduleDateTime,
  nextScheduleTime,
  parseTimeOfDay,
  WEEKDAY_OPTIONS,
} from "../../lib/scheduleTime";
import type { TriggerKind, TriggerOutcome, TriggerSchedule } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import {
  AlertIcon,
  CheckIcon,
  EditIcon,
  HistoryIcon,
  PlusIcon,
  SpinnerIcon,
  TrashIcon,
  XIcon,
} from "../Icons";

interface ScheduleDialogProps {
  isOpen: boolean;
  /** 目标管道（null = 关闭中）；打开瞬间读取，后台刷新不影响编辑中状态 */
  pipeline: { id: string; name: string } | null;
  onClose: () => void;
}

/** 触发记录结果徽标（与运行历史 RUN_STATUS_BADGES 同款三段式） */
const TRIGGER_OUTCOME_BADGES: Record<TriggerOutcome, { label: string; className: string }> = {
  fired: { label: "已触发", className: "bg-success-soft text-success" },
  catch_up: { label: "补跑", className: "bg-accent-soft text-accent" },
  skipped: { label: "已跳过", className: "bg-subtle text-fg-muted" },
  failed: { label: "失败", className: "bg-danger-soft text-danger" },
};

/** 表单草稿（id = null 表示新建；dayOffset 仅 daily 语义） */
interface ScheduleFormState {
  id: string | null;
  name: string;
  triggerKind: TriggerKind;
  timeOfDay: string;
  weekday: number;
  dayOffset: number;
  catchUp: boolean;
  enabled: boolean;
}

function formFromSchedule(schedule: TriggerSchedule): ScheduleFormState {
  return {
    id: schedule.id,
    name: schedule.name,
    triggerKind: schedule.triggerKind,
    timeOfDay: schedule.timeOfDay,
    weekday: schedule.weekday ?? 4,
    dayOffset: schedule.dayOffset,
    catchUp: schedule.catchUp,
    enabled: schedule.enabled,
  };
}

const newFormDefaults: ScheduleFormState = {
  id: null,
  name: "",
  triggerKind: "daily",
  timeOfDay: "09:00",
  weekday: 4,
  dayOffset: -1,
  catchUp: true,
  enabled: true,
};

const selectClass =
  "rounded-md border border-border bg-elevated px-2 py-1.5 text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50";
const inputClass =
  "rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none disabled:opacity-50";
const iconButton =
  "rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-30";

/**
 * 定时任务管理对话框：列表视图（调度行 + 新建入口）与表单视图互斥切换；
 * 触发历史跟随「正在编辑的调度，或列表中的第一个调度」（单管道通常只有一个调度）。
 */
export function ScheduleDialog({ isOpen, pipeline, onClose }: ScheduleDialogProps): JSX.Element | null {
  const titleId = useId();
  const schedulesQuery = useSchedules(isOpen);
  const saveMutation = useSaveSchedule();
  const deleteMutation = useDeleteSchedule();
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const [form, setForm] = useState<ScheduleFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TriggerSchedule | null>(null);
  /** 打开瞬间捕获目标管道（避免后台 refetch 的对象变化重置视图） */
  const pipelineRef = useRef(pipeline);
  pipelineRef.current = pipeline;

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setForm(null);
    setFormError(null);
    setPendingDelete(null);
  }, [isOpen]);

  // Esc 关闭弹层（保存/删除请求进行中不响应）
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !saveMutation.isPending &&
        !deleteMutation.isPending &&
        pendingDelete === null
      ) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, saveMutation.isPending, deleteMutation.isPending, pendingDelete, onClose]);

  // 触发历史跟随「正在编辑的调度，或列表第一个调度」；hooks 须在早退 return 之前调用
  const allSchedules = schedulesQuery.data ?? [];
  const target = pipelineRef.current;
  const schedules = target === null ? [] : allSchedules.filter((schedule) => schedule.pipelineId === target.id);
  const historyScheduleId = form?.id ?? schedules[0]?.id ?? null;
  const runsQuery = useTriggerRuns(historyScheduleId, isOpen);
  const runs = runsQuery.data ?? [];

  if (!isOpen || target === null) {
    return null;
  }

  const updateForm = (patch: Partial<ScheduleFormState>) => {
    setFormError(null);
    setForm((prev) => (prev === null ? prev : { ...prev, ...patch }));
  };

  const openCreate = () => {
    setFormError(null);
    setForm({ ...newFormDefaults, name: `${target.name}定时` });
  };

  const toggleEnabled = (schedule: TriggerSchedule) => {
    if (saveMutation.isPending) {
      return;
    }
    saveMutation.mutate(
      {
        id: schedule.id,
        pipelineId: schedule.pipelineId,
        name: schedule.name,
        triggerKind: schedule.triggerKind,
        timeOfDay: schedule.timeOfDay,
        weekday: schedule.triggerKind === "weekly" ? schedule.weekday : null,
        dayOffset: schedule.dayOffset,
        catchUp: schedule.catchUp,
        enabled: !schedule.enabled,
      },
      {
        onError: (err) => setFormError(err.message),
      },
    );
  };

  const handleSave = () => {
    if (form === null || saveMutation.isPending) {
      return;
    }
    const name = form.name.trim();
    if (name === "") {
      setFormError("请输入任务名称");
      return;
    }
    if (parseTimeOfDay(form.timeOfDay) === null) {
      setFormError("请填写有效时刻（HH:MM）");
      return;
    }
    saveMutation.mutate(
      {
        id: form.id ?? undefined,
        pipelineId: target.id,
        name,
        triggerKind: form.triggerKind,
        timeOfDay: form.timeOfDay,
        weekday: form.triggerKind === "weekly" ? form.weekday : null,
        dayOffset: form.triggerKind === "daily" ? form.dayOffset : -1,
        catchUp: form.catchUp,
        enabled: form.enabled,
      },
      {
        onSuccess: () => {
          setForm(null);
          setFormError(null);
        },
        onError: (err) => setFormError(err.message),
      },
    );
  };

  const confirmDelete = () => {
    const targetSchedule = pendingDelete;
    if (!targetSchedule || deleteMutation.isPending) {
      return;
    }
    deleteMutation.mutate(targetSchedule.id, {
      onSuccess: () => {
        if (form?.id === targetSchedule.id) {
          setForm(null);
        }
        setPendingDelete(null);
      },
      onError: (err) => {
        setFormError(err.message);
        setPendingDelete(null);
      },
    });
  };

  // 下次运行预览：按后端 next_slot 同款算法在前端复算（design.md §9.2）
  const preview =
    form !== null
      ? nextScheduleTime(
          {
            triggerKind: form.triggerKind,
            timeOfDay: form.timeOfDay,
            weekday: form.triggerKind === "weekly" ? form.weekday : null,
          },
          new Date(),
        )
      : null;

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div
          className="absolute inset-0 bg-black/45 backdrop-blur-[1px]"
          onClick={pendingDelete !== null ? undefined : onClose}
        />
        <div
          ref={dialogRef}
          className="relative z-10 flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
        >
          {/* 弹窗头部 */}
          <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-5 py-3.5">
            <div>
              <h2 id={titleId} className="text-base font-semibold text-fg">
                定时任务
              </h2>
              <p className="mt-0.5 truncate text-xs text-fg-muted" title={target.name}>
                管道「{target.name}」到点自动运行
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭定时任务弹窗"
              title="关闭定时任务弹窗"
              className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <XIcon size={16} />
            </button>
          </div>

          {/* 主体内容 */}
          <div
            className="scrollable flex-1 space-y-4 overflow-y-auto p-5"
            style={{ scrollbarGutter: "stable" }}
          >
            {/* 表单视图 */}
            {form !== null ? (
              <div className="space-y-3 rounded-lg border border-border bg-canvas p-4">
                <div className="flex items-center gap-2">
                  <label
                    htmlFor={`${titleId}-schedule-name`}
                    className="shrink-0 text-xs font-medium text-fg-secondary"
                  >
                    任务名称
                  </label>
                  <input
                    id={`${titleId}-schedule-name`}
                    type="text"
                    value={form.name}
                    disabled={saveMutation.isPending}
                    onChange={(event) => updateForm({ name: event.target.value })}
                    placeholder="如：每日日报归纳"
                    aria-label="任务名称"
                    className={`min-w-0 flex-1 ${inputClass}`}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span className="shrink-0 text-xs font-medium text-fg-secondary">触发规则</span>
                  <div
                    role="group"
                    aria-label="触发规则"
                    className="inline-flex rounded-md border border-border bg-subtle p-0.5"
                  >
                    {(
                      [
                        { value: "daily", label: "每天" },
                        { value: "weekly", label: "每周" },
                      ] as { value: TriggerKind; label: string }[]
                    ).map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        disabled={saveMutation.isPending}
                        onClick={() => updateForm({ triggerKind: option.value })}
                        className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                          form.triggerKind === option.value
                            ? "bg-elevated text-fg shadow-sm"
                            : "text-fg-muted hover:text-fg"
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                  <label htmlFor={`${titleId}-time`} className="shrink-0 text-xs text-fg-secondary">
                    时刻
                  </label>
                  <input
                    id={`${titleId}-time`}
                    type="time"
                    value={form.timeOfDay}
                    disabled={saveMutation.isPending}
                    onChange={(event) => updateForm({ timeOfDay: event.target.value })}
                    aria-label="触发时刻"
                    className={selectClass}
                  />
                  {form.triggerKind === "weekly" ? (
                    <>
                      <label
                        htmlFor={`${titleId}-weekday`}
                        className="shrink-0 text-xs text-fg-secondary"
                      >
                        周几
                      </label>
                      <select
                        id={`${titleId}-weekday`}
                        value={form.weekday}
                        disabled={saveMutation.isPending}
                        onChange={(event) =>
                          updateForm({ weekday: Number(event.target.value) })
                        }
                        aria-label="每周触发的周几"
                        className={selectClass}
                      >
                        {WEEKDAY_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value} className="bg-elevated text-fg">
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </>
                  ) : (
                    <>
                      <label
                        htmlFor={`${titleId}-day-offset`}
                        className="shrink-0 text-xs text-fg-secondary"
                      >
                        目标日
                      </label>
                      <select
                        id={`${titleId}-day-offset`}
                        value={form.dayOffset}
                        disabled={saveMutation.isPending}
                        onChange={(event) => updateForm({ dayOffset: Number(event.target.value) })}
                        aria-label="归纳目标日偏移"
                        className={selectClass}
                      >
                        <option value={-1} className="bg-elevated text-fg">
                          前一日（-1）
                        </option>
                        <option value={0} className="bg-elevated text-fg">
                          当日（0）
                        </option>
                      </select>
                    </>
                  )}
                </div>

                <p className="text-[11px] leading-relaxed text-fg-muted">
                  {form.triggerKind === "daily"
                    ? "每天在设定时刻触发；归纳目标日 = 触发日 + 偏移（-1 = 上一日，适合早上跑；0 = 当日，适合晚上跑）。"
                    : "每周在设定星期与时刻触发，归纳上一个完整周（触发日往前 7 天）。"}
                </p>

                <div className="flex flex-col gap-1.5">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-secondary">
                    <input
                      type="checkbox"
                      checked={form.catchUp}
                      disabled={saveMutation.isPending}
                      onChange={(event) => updateForm({ catchUp: event.target.checked })}
                      className="h-3.5 w-3.5 accent-accent"
                    />
                    错过触发时刻后，下次启动应用时补跑一次
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-fg-secondary">
                    <input
                      type="checkbox"
                      checked={form.enabled}
                      disabled={saveMutation.isPending}
                      onChange={(event) => updateForm({ enabled: event.target.checked })}
                      className="h-3.5 w-3.5 accent-accent"
                    />
                    启用本调度（停用后不再触发）
                  </label>
                </div>

                {/* 下次运行时间预览（前端复算，仅预览用途） */}
                <p className="text-xs text-fg-secondary">
                  {preview !== null ? (
                    <>
                      下次运行：
                      <span className="font-medium tabular-nums text-fg">
                        {formatScheduleDateTime(preview)}
                      </span>
                    </>
                  ) : (
                    "请填写有效时刻以预览下次运行时间"
                  )}
                </p>

                {formError !== null ? (
                  <div
                    className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
                    role="alert"
                  >
                    {formError}
                  </div>
                ) : null}

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={saveMutation.isPending}
                    onClick={() => {
                      setForm(null);
                      setFormError(null);
                    }}
                    className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={saveMutation.isPending}
                    onClick={handleSave}
                    className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
                  >
                    {saveMutation.isPending ? (
                      <>
                        <SpinnerIcon size={13} />
                        <span>正在保存…</span>
                      </>
                    ) : (
                      <span>{form.id === null ? "创建调度" : "保存修改"}</span>
                    )}
                  </button>
                </div>
              </div>
            ) : (
              /* 列表视图 */
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-fg-secondary">
                    调度列表{schedules.length > 0 ? `（${schedules.length}）` : ""}
                  </span>
                  <button
                    type="button"
                    onClick={openCreate}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs font-medium text-fg shadow-sm transition-colors hover:bg-hover"
                  >
                    <PlusIcon size={13} />
                    <span>新建调度</span>
                  </button>
                </div>
                {schedulesQuery.isLoading ? (
                  <div className="flex items-center gap-2 py-2 text-[11px] text-fg-muted">
                    <SpinnerIcon size={12} />
                    <span>正在加载调度…</span>
                  </div>
                ) : schedules.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-border bg-canvas p-5 text-center">
                    <p className="text-xs font-medium text-fg">还没有定时任务</p>
                    <p className="mt-1 text-[11px] text-fg-muted">
                      新建调度后，管道会在设定时刻自动运行（应用需处于运行状态）
                    </p>
                  </div>
                ) : (
                  <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-canvas">
                    {schedules.map((schedule) => (
                      <li key={schedule.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
                        <div className="min-w-0 flex-1 basis-40">
                          <div className="flex items-center gap-2">
                            <span className="truncate text-xs font-medium text-fg">
                              {schedule.name}
                            </span>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                schedule.enabled
                                  ? "bg-success-soft text-success"
                                  : "bg-subtle text-fg-muted"
                              }`}
                            >
                              {schedule.enabled ? "已启用" : "已停用"}
                            </span>
                            {schedule.catchUp ? (
                              <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                                补跑
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 text-[11px] text-fg-muted">
                            {describeScheduleTime(schedule)}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            disabled={saveMutation.isPending}
                            className={iconButton}
                            aria-label={schedule.enabled ? `停用「${schedule.name}」` : `启用「${schedule.name}」`}
                            title={schedule.enabled ? "停用调度" : "启用调度"}
                            onClick={() => toggleEnabled(schedule)}
                          >
                            {schedule.enabled ? (
                              <AlertIcon size={14} />
                            ) : (
                              <CheckIcon size={14} />
                            )}
                          </button>
                          <button
                            type="button"
                            disabled={saveMutation.isPending}
                            className={iconButton}
                            aria-label={`编辑「${schedule.name}」`}
                            title="编辑调度"
                            onClick={() => {
                              setFormError(null);
                              setForm(formFromSchedule(schedule));
                            }}
                          >
                            <EditIcon size={14} />
                          </button>
                          <button
                            type="button"
                            disabled={deleteMutation.isPending}
                            className={`${iconButton} hover:text-danger`}
                            aria-label={`删除「${schedule.name}」`}
                            title="删除调度"
                            onClick={() => setPendingDelete(schedule)}
                          >
                            <TrashIcon size={14} />
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {formError !== null ? (
                  <div
                    className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
                    role="alert"
                  >
                    {formError}
                  </div>
                ) : null}
              </div>
            )}

            {/* 触发历史（跟随正在编辑的调度，或列表第一个调度） */}
            <div className="rounded-lg border border-border-subtle bg-canvas">
              <div className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-fg-secondary">
                <HistoryIcon size={12} />
                <span>触发历史</span>
                {runs.length > 0 ? (
                  <span className="text-[11px] font-normal text-fg-muted">
                    （最近 {runs.length} 条）
                  </span>
                ) : null}
              </div>
              {historyScheduleId === null ? (
                <p className="px-3 pb-3 text-[11px] text-fg-muted">创建调度后这里会记录每次触发。</p>
              ) : runsQuery.isLoading ? (
                <div className="flex items-center gap-2 px-3 pb-3 text-[11px] text-fg-muted">
                  <SpinnerIcon size={12} />
                  <span>正在加载触发历史…</span>
                </div>
              ) : runs.length === 0 ? (
                <p className="px-3 pb-3 text-[11px] text-fg-muted">还没有触发记录</p>
              ) : (
                <ul className="divide-y divide-border-subtle border-t border-border-subtle">
                  {runs.map((record) => {
                    const badge = TRIGGER_OUTCOME_BADGES[record.outcome];
                    return (
                      <li key={record.id} className="px-3 py-1.5">
                        <div className="flex items-center gap-2">
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}
                          >
                            {badge.label}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-xs tabular-nums text-fg">
                            {formatFullLocalTime(record.plannedSlot)}
                          </span>
                        </div>
                        {record.detail !== "" ? (
                          <p
                            className="mt-0.5 break-all pl-1 text-[11px] leading-relaxed text-fg-muted"
                            title={record.detail}
                          >
                            {record.detail}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 删除调度确认 */}
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={`删除定时任务「${pendingDelete?.name ?? ""}」？`}
        description="删除后管道不再自动触发；已有触发历史会保留。此操作不可撤销。"
        isLoading={deleteMutation.isPending}
        onClose={() => setPendingDelete(null)}
        actions={[
          { label: "取消", variant: "ghost", onClick: () => setPendingDelete(null) },
          { label: "确认删除", variant: "danger", onClick: () => void confirmDelete() },
        ]}
      />
    </>
  );
}
