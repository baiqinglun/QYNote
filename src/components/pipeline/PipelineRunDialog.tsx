import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  useDeletePipeline,
  useDialogFocus,
  usePipelineRuns,
  type usePipelineRunner,
  usePipelines,
  type ActivePipelineRun,
} from "../../hooks";
import { parseDiaryDate } from "../../lib/diaryTemplate";
import { formatRelativeTime } from "../../lib/format";
import { periodWindow, type PeriodWindowPreset } from "../../lib/scheduleTime";
import type { PeriodSources, PipelineDef, PipelineRunRecord } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import {
  AlertIcon,
  CalendarIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DraftIcon,
  EditIcon,
  PipelineIcon,
  PlusIcon,
  RefreshIcon,
  SpinnerIcon,
  StopIcon,
  TrashIcon,
  UploadIcon,
  XIcon,
} from "../Icons";
import { PipelineBuilderDialog } from "./PipelineBuilderDialog";
import { PIPELINE_STEP_LABELS, PipelineStepIcon } from "./stepMeta";

interface PipelineRunDialogProps {
  runner: ReturnType<typeof usePipelineRunner>;
  selectedPipelineId: string | null;
  setSelectedPipelineId: (id: string | null) => void;
  isOpen: boolean;
  onClose: () => void;
  /** 点击产出笔记胶囊（App 关弹层并走既有选中链路） */
  onOpenNote: (id: string) => void;
}

interface PickedFile {
  path: string;
  name: string;
}

const RUN_STATUS_BADGES: Record<PipelineRunRecord["status"], { label: string; className: string }> = {
  running: { label: "处理中", className: "bg-accent-soft text-accent" },
  done: { label: "已完成", className: "bg-success-soft text-success" },
  aborted: { label: "已中止", className: "bg-subtle text-fg-muted" },
  failed: { label: "失败", className: "bg-danger-soft text-danger" },
};

/** 由事件流 / 运行记录推导的运行态一句话描述 */
function describeActiveRun(run: ActivePipelineRun): string {
  const total = run.files.length;
  const okCount = run.files.filter((file) => file.state === "ok").length;
  const failedCount = run.files.filter((file) => file.state === "failed").length;
  if (!run.finished) {
    if (run.abortRequested) {
      return "正在中止——当前文件处理完即停";
    }
    return `处理中 · 完成 ${okCount + failedCount}/${total}`;
  }
  if (run.recordStatus === "failed") {
    return "运行失败";
  }
  if (run.recordStatus === "aborted" || run.abortRequested) {
    return `已中止 · 完成 ${okCount}/${total}`;
  }
  if (failedCount > 0) {
    return `完成 ${okCount}/${total}，失败 ${failedCount}——可重试失败项`;
  }
  return `全部成功（${okCount} 个文件）`;
}

/**
 * 流程管道执行对话框（弹层骨架参照 ImportNotesDialog）：
 * 选管道（含新建/编辑 Builder 入口与删除）→ 添加 PDF 文件（资源管理器拖入，取绝对路径）
 * →「开始处理」实时逐文件进度 + 产出笔记胶囊 + 中止/重试失败项 + 运行历史折叠区。
 */
export function PipelineRunDialog({
  runner,
  selectedPipelineId,
  setSelectedPipelineId,
  isOpen,
  onClose,
  onOpenNote,
}: PipelineRunDialogProps): JSX.Element | null {
  const titleId = useId();
  const pipelinesQuery = usePipelines(isOpen);
  const runsQuery = usePipelineRuns(isOpen);
  const deleteMutation = useDeletePipeline();
  /** 焦点管理：打开时移入弹层、关闭时归还（与 ConfirmDialog 同款） */
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const pipelines = useMemo(() => pipelinesQuery.data ?? [], [pipelinesQuery.data]);
  const runs = useMemo(() => runsQuery.data ?? [], [runsQuery.data]);

  const [files, setFiles] = useState<PickedFile[]>([]);
  const [notices, setNotices] = useState<string[]>([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [builder, setBuilder] = useState<{ open: boolean; editing: PipelineDef | null }>({
    open: false,
    editing: null,
  });
  const [pendingDelete, setPendingDelete] = useState<PipelineDef | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  /**
   * 时间窗模式（design.md §9.4）：管道含 collect-period 时替代文件选择区——
   * 起止自然日（含头含尾）+ 三类来源开关；仅对该类管道生效，其余管道零变化。
   */
  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [periodSources, setPeriodSources] = useState<PeriodSources>({
    diary: true,
    todos: true,
    notes: true,
  });
  /** 对话框关闭时快照的文件列表（重开后恢复，运行态由 runner 保留） */
  const filesRef = useRef<PickedFile[]>([]);
  const wasOpenRef = useRef(false);

  const run = runner.run;
  const isRunning = run !== null && !run.finished;

  // 开→关边沿恢复/快照文件列表（wasOpen 守卫避免打开期间 files 变化触发回滚）；
  // 打开时把时间窗重置为「今天」
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      setFiles(filesRef.current);
      setNotices([]);
      setIsDragOver(false);
      const today = periodWindow("today", new Date());
      setPeriodStart(today.windowStartDate);
      setPeriodEnd(today.windowEndDate);
    }
    if (!isOpen && wasOpenRef.current) {
      filesRef.current = files;
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, files]);

  const applyPeriodPreset = useCallback((preset: PeriodWindowPreset) => {
    const window = periodWindow(preset, new Date());
    setPeriodStart(window.windowStartDate);
    setPeriodEnd(window.windowEndDate);
  }, []);

  // ---------------------------------------------------------------------------
  // PDF 文件拖入：Tauri webview 级 drag-drop 事件（唯一能拿到绝对路径的文件入口，
  // HTML input file 在 Tauri v2 WebView 中不携带路径，无法满足 pipeline_run 契约）
  // ---------------------------------------------------------------------------
  const addDroppedPaths = useCallback((paths: string[]) => {
    const pdfPaths: string[] = [];
    let skipped = 0;
    for (const path of paths) {
      if (path.toLowerCase().endsWith(".pdf")) {
        pdfPaths.push(path);
      } else {
        skipped += 1;
      }
    }
    setFiles((prev) => {
      const seen = new Set(prev.map((file) => file.path.toLowerCase()));
      const additions: PickedFile[] = [];
      for (const path of pdfPaths) {
        const key = path.toLowerCase();
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        additions.push({ path, name: path.replace(/\\/g, "/").split("/").pop() || path });
      }
      if (additions.length === 0 && skipped === 0) {
        return prev;
      }
      return [...prev, ...additions];
    });
    setNotices((prev) => {
      const messages = [...prev];
      if (skipped > 0) {
        messages.push(`已跳过 ${skipped} 个非 PDF 文件`);
      }
      return messages;
    });
    setIsDragOver(false);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter") {
          setIsDragOver(true);
        } else if (payload.type === "leave") {
          setIsDragOver(false);
        } else if (payload.type === "drop") {
          addDroppedPaths(payload.paths);
        }
      })
      .then((fn) => {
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
  }, [isOpen, addDroppedPaths]);

  // Esc 关闭（Builder 打开时交给 Builder；运行中允许关闭——后台运行继续）
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !builder.open) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, builder.open, onClose]);

  if (!isOpen) {
    return null;
  }

  const selectedPipeline =
    pipelines.find((pipeline) => pipeline.id === selectedPipelineId) ?? null;
  const doneCount = run
    ? run.files.filter((file) => file.state === "ok" || file.state === "failed").length
    : 0;
  const failedCount = run ? run.files.filter((file) => file.state === "failed").length : 0;
  const runSettled = run !== null && run.finished;
  // 时间窗模式只对含 collect-period 的管道生效（design.md §9.4），其余管道 UI 零变化
  const hasPeriodStep =
    selectedPipeline?.steps.some((step) => step.type === "collect-period") ?? false;
  // "YYYY-MM-DD" 字典序即时间序；起止均须为真实日期且开始不晚于结束
  const periodWindowValid =
    parseDiaryDate(periodStart) !== null &&
    parseDiaryDate(periodEnd) !== null &&
    periodStart <= periodEnd;
  const canStart =
    selectedPipeline !== null &&
    !isRunning &&
    (hasPeriodStep ? periodWindowValid : files.length > 0);
  const historyCount = runs.length;
  const activePeriodPreset =
    (["today", "yesterday", "thisWeek", "lastWeek"] as PeriodWindowPreset[]).find((preset) => {
      const window = periodWindow(preset, new Date());
      return window.windowStartDate === periodStart && window.windowEndDate === periodEnd;
    }) ?? null;

  const removeFile = (target: PickedFile) => {
    setFiles((prev) => prev.filter((file) => file.path !== target.path));
  };

  const handleStart = () => {
    if (selectedPipeline === null || isRunning) {
      return;
    }
    if (hasPeriodStep) {
      if (!periodWindowValid) {
        return;
      }
      void runner.start(
        selectedPipeline,
        [],
        { windowStartDate: periodStart, windowEndDate: periodEnd, sources: periodSources },
      );
      return;
    }
    if (files.length === 0) {
      return;
    }
    void runner.start(selectedPipeline, files.map((file) => file.path));
  };

  const handleConfirmDelete = async () => {
    const target = pendingDelete;
    if (!target || deleteMutation.isPending) {
      return;
    }
    try {
      await deleteMutation.mutateAsync(target.id);
      if (selectedPipelineId === target.id) {
        setSelectedPipelineId(null);
      }
    } catch {
      // 删除失败提示走 ConfirmDialog 关闭后的 notices
      setNotices((prev) => [...prev, `删除管道「${target.name}」失败`]);
    }
    setPendingDelete(null);
  };

  const handleBuilderSaved = (def: PipelineDef) => {
    setSelectedPipelineId(def.id);
  };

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
          onClick={builder.open ? undefined : onClose}
        />

        <div
          ref={dialogRef}
          className={`relative z-10 flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg ${
            isDragOver ? "ring-2 ring-accent/60" : ""
          }`}
        >
          {/* 弹窗头部 */}
          <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-5 py-3.5">
            <div>
              <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold text-fg">
                <PipelineIcon size={17} className="text-accent" />
                流程管道
              </h2>
              <p className="mt-0.5 text-xs text-fg-muted">
                批量选择 PDF，按管道逐步处理：入库 → 解析 → AI 结构化 → 生成笔记
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭流程管道弹窗"
              title="关闭流程管道弹窗"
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
            {/* 管道选择 */}
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={selectedPipelineId ?? ""}
                onContextMenu={(event) => { if (selectedPipeline && !isRunning) { event.preventDefault(); setContextMenu({ x: event.clientX, y: event.clientY }); } }}
                onChange={(event) => setSelectedPipelineId(event.target.value || null)}
                aria-label="选择管道"
                disabled={isRunning}
                className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
              >
                <option value="" className="bg-elevated text-fg-muted">
                  {pipelines.length === 0 ? "还没有管道" : "请选择管道…"}
                </option>
                {pipelines.map((pipeline) => (
                  <option key={pipeline.id} value={pipeline.id} className="bg-elevated text-fg">
                    {pipeline.name}（{pipeline.steps.length} 步）
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setBuilder({ open: true, editing: null })}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover"
              >
                <PlusIcon size={13} />
                <span>新建管道…</span>
              </button>
              <button
                type="button"
                disabled={selectedPipeline === null || isRunning}
                onClick={() => setBuilder({ open: true, editing: selectedPipeline })}
                title={selectedPipeline ? `编辑管道「${selectedPipeline.name}」` : "先选择管道"}
                aria-label={selectedPipeline ? `编辑管道「${selectedPipeline.name}」` : "编辑管道"}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                <EditIcon size={13} />
                <span>编辑</span>
              </button>
              <button
                type="button"
                disabled={selectedPipeline === null || isRunning}
                onClick={() => setPendingDelete(selectedPipeline)}
                title={selectedPipeline ? `删除管道「${selectedPipeline.name}」` : "先选择管道"}
                aria-label={selectedPipeline ? `删除管道「${selectedPipeline.name}」` : "删除管道"}
                className="shrink-0 rounded-md border border-border bg-elevated p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
              >
                <TrashIcon size={13} />
              </button>
            </div>
            {pipelines.length === 0 ? (
              <p className="text-[11px] text-fg-muted">
                先「新建管道…」编排步骤（例如：原件入库 → PDF 解析 → AI 模板解析 → 生成笔记），再回来执行。
              </p>
            ) : null}

            {/* 文件拖入区 / 时间窗选择（collect-period 管道切换为时间窗模式，design.md §9.4） */}
            {hasPeriodStep ? (
              <div className="space-y-2.5 rounded-lg border border-border bg-canvas p-3.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <CalendarIcon size={14} className="shrink-0 text-accent" />
                  <span className="text-xs font-medium text-fg">时间窗</span>
                  <div className="ml-auto flex items-center gap-1">
                    {(
                      [
                        ["today", "今天"],
                        ["yesterday", "昨天"],
                        ["thisWeek", "本周"],
                        ["lastWeek", "上周"],
                      ] as [PeriodWindowPreset, string][]
                    ).map(([preset, label]) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={isRunning}
                        onClick={() => applyPeriodPreset(preset)}
                        aria-pressed={activePeriodPreset === preset}
                        className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                          activePeriodPreset === preset
                            ? "bg-accent-soft text-accent"
                            : "text-fg-secondary hover:bg-hover hover:text-fg"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="date"
                    value={periodStart}
                    disabled={isRunning}
                    onChange={(event) => setPeriodStart(event.target.value)}
                    aria-label="开始日期"
                    className="rounded-md border border-border bg-elevated px-2 py-1.5 text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
                  />
                  <span className="text-xs text-fg-muted">至</span>
                  <input
                    type="date"
                    value={periodEnd}
                    disabled={isRunning}
                    onChange={(event) => setPeriodEnd(event.target.value)}
                    aria-label="结束日期"
                    className="rounded-md border border-border bg-elevated px-2 py-1.5 text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
                  />
                </div>
                {!periodWindowValid ? (
                  <p className="text-[11px] text-danger" role="alert">
                    请选择有效的时间窗（开始日期不能晚于结束日期）
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-3">
                  <span className="shrink-0 text-xs text-fg-secondary">收集来源</span>
                  {(
                    [
                      ["diary", "日记文本"],
                      ["todos", "已完成待办"],
                      ["notes", "笔记动态"],
                    ] as [keyof PeriodSources, string][]
                  ).map(([source, label]) => (
                    <label
                      key={source}
                      className="flex cursor-pointer items-center gap-1.5 text-xs text-fg-secondary"
                    >
                      <input
                        type="checkbox"
                        checked={periodSources[source]}
                        disabled={isRunning}
                        onChange={(event) =>
                          setPeriodSources((prev) => ({ ...prev, [source]: event.target.checked }))
                        }
                        className="h-3.5 w-3.5 accent-accent"
                      />
                      {label}
                    </label>
                  ))}
                </div>
                <p className="text-[11px] text-fg-muted">
                  运行时把时间窗内的内容作为管道输入（由「收集时段内容」步骤收集），无需选择文件。
                </p>
              </div>
            ) : (
              <div
                className={`flex flex-col items-center justify-center rounded-lg border-2 border-dashed p-5 text-center transition-colors ${
                  isDragOver
                    ? "border-accent bg-accent-soft/40"
                    : "border-border bg-canvas hover:border-accent/50"
                }`}
              >
                <div className="rounded-full bg-accent-soft p-2.5 text-accent">
                  <UploadIcon size={18} />
                </div>
                <p className="mt-2 text-xs font-medium text-fg">
                  将 PDF 文件从资源管理器拖入此处（支持多选）
                </p>
                <p className="mt-1 text-[11px] text-fg-muted">
                  仅接受 PDF 文件；非 PDF 会被自动跳过
                </p>
              </div>
            )}

            {/* 提示条 */}
            {notices.length > 0 ? (
              <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-warning">
                <AlertIcon size={14} className="mt-0.5 shrink-0" />
                <ul className="space-y-0.5">
                  {notices.map((notice, index) => (
                    <li key={index}>{notice}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* 已选文件列表（运行中隐藏以聚焦进度；结束后可再次编辑并重新发起；时间窗模式下隐藏） */}
            {!hasPeriodStep && files.length > 0 && (run === null || runSettled) ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-fg-secondary">已选 {files.length} 个 PDF 文件</span>
                  <button
                    type="button"
                    onClick={() => setFiles([])}
                    disabled={isRunning}
                    className="text-fg-muted hover:text-danger disabled:opacity-40"
                  >
                    清空列表
                  </button>
                </div>
                <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-canvas">
                  {files.map((file) => (
                    <li key={file.path} className="flex items-center gap-2 px-3 py-1.5">
                      <span className="min-w-0 flex-1 truncate text-xs text-fg" title={file.path}>
                        {file.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeFile(file)}
                        disabled={isRunning}
                        aria-label={`移除 ${file.name}`}
                        title={`移除 ${file.name}`}
                        className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <XIcon size={12} />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* 启动失败（未配置 AI / 已有运行 / 非法管道） */}
            {runner.startError !== null ? (
              <div
                className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
                role="alert"
              >
                {runner.startError}
              </div>
            ) : null}

            {/* 运行进度区 */}
            {run !== null ? (
              <div className="space-y-2 rounded-lg border border-border bg-canvas p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    {isRunning ? (
                      <SpinnerIcon size={14} className="shrink-0 text-accent" />
                    ) : run.recordStatus === "aborted" || (run.finished && run.abortRequested && failedCount === 0) ? (
                      <StopIcon size={13} className="shrink-0 text-fg-muted" />
                    ) : failedCount > 0 || run.recordStatus === "failed" ? (
                      <AlertIcon size={14} className="shrink-0 text-danger" />
                    ) : (
                      <CheckIcon size={14} className="shrink-0 text-success" />
                    )}
                    <span className="truncate text-xs font-medium text-fg" title={run.pipelineName}>
                      {run.pipelineName}
                    </span>
                    <span className="text-[11px] text-fg-secondary">{describeActiveRun(run)}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {isRunning ? (
                      <button
                        type="button"
                        onClick={() => void runner.abort()}
                        disabled={run.runId === null}
                        title="中止运行（当前文件处理完即停）"
                        aria-label="中止运行"
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs font-medium text-fg transition-colors hover:bg-hover hover:text-danger disabled:opacity-40"
                      >
                        <StopIcon size={12} />
                        <span>中止</span>
                      </button>
                    ) : null}
                    {run.finished && failedCount > 0 ? (
                      <button
                        type="button"
                        onClick={runner.retryFailed}
                        title="以失败文件重新运行本管道"
                        aria-label="重试失败项"
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs font-medium text-fg transition-colors hover:bg-hover"
                      >
                        <RefreshIcon size={12} />
                        <span>重试失败项（{failedCount}）</span>
                      </button>
                    ) : null}
                  </div>
                </div>

                {/* 总进度 */}
                <div className="h-1.5 overflow-hidden rounded-full bg-subtle" role="presentation">
                  <div
                    className="h-full rounded-full bg-accent transition-[width] duration-300"
                    style={{
                      width: `${run.files.length === 0 ? 0 : Math.round((doneCount / run.files.length) * 100)}%`,
                    }}
                  />
                </div>

                {/* 逐文件状态 */}
                <ul className="divide-y divide-border-subtle">
                  {run.files.map((file) => {
                    const stepLabel =
                      file.stepType !== null && file.stepType in PIPELINE_STEP_LABELS
                        ? PIPELINE_STEP_LABELS[file.stepType as keyof typeof PIPELINE_STEP_LABELS]
                        : null;
                    return (
                      <li key={file.path} className="py-2">
                        <div className="flex items-center gap-2">
                          {file.state === "queued" ? (
                            <DraftIcon size={13} className="shrink-0 text-fg-muted" />
                          ) : file.state === "running" ? (
                            <SpinnerIcon size={13} className="shrink-0 text-accent" />
                          ) : file.state === "ok" ? (
                            <CheckIcon size={13} className="shrink-0 text-success" />
                          ) : (
                            <AlertIcon size={13} className="shrink-0 text-danger" />
                          )}
                          <span
                            className={`min-w-0 flex-1 truncate text-xs ${
                              file.state === "failed" ? "text-danger" : "text-fg"
                            }`}
                            title={file.path}
                          >
                            {file.fileName}
                          </span>
                          <span className="shrink-0 text-[11px] text-fg-muted">
                            {file.state === "queued"
                              ? "排队中"
                              : file.state === "running"
                                ? stepLabel !== null
                                  ? `正在${stepLabel}…`
                                  : "处理中…"
                                : file.state === "ok"
                                  ? "完成"
                                  : "失败"}
                          </span>
                        </div>
                        {file.state === "failed" && file.message !== null ? (
                          <p
                            className="mt-1 break-all pl-[21px] text-[11px] leading-relaxed text-danger"
                            title={file.message}
                          >
                            {file.message}
                          </p>
                        ) : null}
                        {file.state === "ok" && file.noteIds.length > 0 ? (
                          <div className="mt-1 flex flex-wrap gap-1 pl-[21px]">
                            {file.noteIds.map((noteId, noteIndex) => (
                              <button
                                key={noteId}
                                type="button"
                                onClick={() => onOpenNote(noteId)}
                                title="打开产出的笔记"
                                className="inline-flex items-center rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent transition-opacity hover:opacity-80"
                              >
                                笔记 {noteIndex + 1}
                              </button>
                            ))}
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}

            {/* 运行历史（折叠区） */}
            <div className="rounded-lg border border-border-subtle bg-canvas">
              <button
                type="button"
                onClick={() => setHistoryOpen((prev) => !prev)}
                aria-expanded={historyOpen}
                className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
              >
                {historyOpen ? (
                  <ChevronDownIcon size={12} />
                ) : (
                  <ChevronRightIcon size={12} />
                )}
                <span>运行历史</span>
                {historyCount > 0 ? (
                  <span className="text-[11px] font-normal text-fg-muted">（最近 {historyCount} 条）</span>
                ) : null}
              </button>
              {historyOpen ? (
                runsQuery.isLoading ? (
                  <div className="flex items-center gap-2 px-3 pb-3 text-[11px] text-fg-muted">
                    <SpinnerIcon size={12} />
                    <span>正在加载运行历史…</span>
                  </div>
                ) : runs.length === 0 ? (
                  <p className="px-3 pb-3 text-[11px] text-fg-muted">还没有运行记录</p>
                ) : (
                  <ul className="divide-y divide-border-subtle border-t border-border-subtle">
                    {runs.map((record) => {
                      const badge = RUN_STATUS_BADGES[record.status];
                      const expanded = expandedRunId === record.id;
                      return (
                        <li key={record.id}>
                          <button
                            type="button"
                            onClick={() => setExpandedRunId(expanded ? null : record.id)}
                            aria-expanded={expanded}
                            title={expanded ? "收起明细" : "展开明细"}
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition-colors hover:bg-hover"
                          >
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}
                            >
                              {badge.label}
                            </span>
                            <span
                              className="min-w-0 flex-1 truncate text-xs text-fg"
                              title={record.pipelineName}
                            >
                              {record.pipelineName}
                            </span>
                            <span className="shrink-0 text-[11px] tabular-nums text-fg-muted">
                              {record.okFiles}/{record.totalFiles}
                            </span>
                            <span className="shrink-0 text-[11px] text-fg-muted">
                              {formatRelativeTime(record.createdAt)}
                            </span>
                          </button>
                          {expanded && record.summary.length > 0 ? (
                            <ul className="space-y-0.5 border-t border-border-subtle bg-elevated/50 px-3 py-2">
                              {record.summary.map((item, index) => (
                                <li key={`${record.id}-${index}`} className="flex items-start gap-1.5">
                                  {item.ok ? (
                                    <CheckIcon size={11} className="mt-0.5 shrink-0 text-success" />
                                  ) : (
                                    <AlertIcon size={11} className="mt-0.5 shrink-0 text-danger" />
                                  )}
                                  <span className="min-w-0 flex-1 break-all text-[11px] text-fg-secondary">
                                    {item.fileName}
                                    {item.ok ? ` · 产出 ${item.noteIds.length} 条笔记` : ` · ${item.error ?? "失败"}`}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )
              ) : null}
            </div>
          </div>

          {/* 底部操作栏 */}
          <div className="flex shrink-0 items-center justify-between border-t border-border-subtle bg-list/70 px-5 py-3">
            <span className="text-xs text-fg-muted">
              {run !== null
                ? describeActiveRun(run)
                : selectedPipeline === null
                  ? "请先选择管道"
                  : hasPeriodStep
                    ? periodWindowValid
                      ? `归纳 ${periodStart} 至 ${periodEnd}`
                      : "请选择有效时间窗"
                    : files.length === 0
                      ? "请拖入 PDF 文件"
                      : `准备处理 ${files.length} 个文件`}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg"
              >
                {isRunning ? "后台运行" : "关闭"}
              </button>
              {run === null || runSettled ? (
                <button
                  type="button"
                  disabled={!canStart}
                  onClick={handleStart}
                  className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  <PipelineStepIconLabel pipeline={selectedPipeline} />
                  <span>
                    {hasPeriodStep
                      ? "开始归纳"
                      : `开始处理${files.length > 0 ? `（${files.length}）` : ""}`}
                  </span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {/* Builder 叠放于执行对话框之上（DOM 靠后自然置顶；保存后回填选中） */}
      {contextMenu && selectedPipeline ? <div className="fixed inset-0 z-50" onClick={() => setContextMenu(null)}>
        <div role="menu" className="fixed rounded-lg border border-border bg-elevated p-1 shadow-lg" style={{ left: Math.min(contextMenu.x, window.innerWidth - 150), top: Math.min(contextMenu.y, window.innerHeight - 50) }}>
          <button type="button" role="menuitem" className="rounded px-3 py-1.5 text-xs text-danger hover:bg-danger-soft" onClick={() => { setPendingDelete(selectedPipeline); setContextMenu(null); }}>删除管道</button>
        </div>
      </div> : null}
      <PipelineBuilderDialog
        isOpen={builder.open}
        editing={builder.editing}
        onClose={() => setBuilder((prev) => ({ ...prev, open: false }))}
        onSaved={handleBuilderSaved}
      />

      {/* 删除管道确认 */}
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={`删除管道「${pendingDelete?.name ?? ""}」？`}
        description="仅删除管道定义，运行历史与已生成的笔记、资料不受影响。此操作不可撤销。"
        isLoading={deleteMutation.isPending}
        onClose={() => setPendingDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingDelete(null),
          },
          {
            label: "确认删除",
            variant: "danger",
            onClick: () => void handleConfirmDelete(),
          },
        ]}
      />
    </>
  );
}

/** 开始按钮左侧的小图标：已选管道时显示其第一步类型图标，否则默认管道图标 */
function PipelineStepIconLabel({ pipeline }: { pipeline: PipelineDef | null }): JSX.Element {
  const firstType = pipeline?.steps[0]?.type;
  if (firstType) {
    return <PipelineStepIcon type={firstType} size={13} className="text-accent-fg" />;
  }
  return <PipelineIcon size={13} />;
}
