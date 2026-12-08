import { useEffect, useId, useRef, useState } from "react";
import { useDialogFocus, useSavePipeline, useTemplates } from "../../hooks";
import { KIND_LABELS } from "../../lib/constants";
import { normalizeTags } from "../../lib/format";
import type { NoteKind, NoteTemplate, PeriodSources, PipelineDef, PipelineStep } from "../../lib/types";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  PlusIcon,
  SpinnerIcon,
  TrashIcon,
  XIcon,
} from "../Icons";
import { TagInput } from "../TagInput";
import {
  defaultPeriodSources,
  describeStepBrief,
  PipelineStepIcon,
  PIPELINE_STEP_LABELS,
  WRITE_DIARY_DEFAULT_HEADING,
} from "./stepMeta";

interface PipelineBuilderDialogProps {
  isOpen: boolean;
  /** 编辑已有管道（null = 新建）；仅在打开瞬间读取，后台刷新不影响编辑中状态 */
  editing: PipelineDef | null;
  onClose: () => void;
  /** 保存成功回调（重名时返回的 name 可能带 -2 后缀） */
  onSaved?: (def: PipelineDef) => void;
}

const STEP_TYPES: PipelineStep["type"][] = [
  "save-resource",
  "pdf-extract",
  "ai-template",
  "create-note",
  "collect-period",
  "write-diary",
];

const STEP_TYPE_HINTS: Record<PipelineStep["type"], string> = {
  "save-resource": "把原文件存入资料库",
  "pdf-extract": "提取 PDF 文本层",
  "ai-template": "按模板结构调 AI 填充",
  "create-note": "把处理内容生成笔记",
  "collect-period": "收集时间窗内的日记 / 待办 / 笔记动态",
  "write-diary": "把 AI 产出写回目标日记小节",
};

/** 新步骤的默认参数（ai-template / create-note 参数必填或需校验，先给中性默认） */
function createDefaultStep(type: PipelineStep["type"]): PipelineStep {
  switch (type) {
    case "save-resource":
      return { type: "save-resource" };
    case "pdf-extract":
      return { type: "pdf-extract" };
    case "ai-template":
      return { type: "ai-template", templateFileName: "" };
    case "create-note":
      return { type: "create-note", kind: "long", tags: [] };
    case "collect-period":
      return { type: "collect-period", sources: defaultPeriodSources() };
    case "write-diary":
      return { type: "write-diary" };
  }
}

/**
 * 客户端校验（与后端 validate_steps 同规则，保存前拦截；design.md §3.3 / §9.1）：
 * - ai-template 必选模板；
 * - create-note 的前置步骤链中必须存在 pdf-extract 或 ai-template（否则无内容来源）；
 * - collect-period 必须是第一步（定时/时间窗注入的内容只能作为管道起点）；
 * - write-diary 的前置步骤链中必须存在 ai-template（写入的是 AI 归纳产出）。
 * 返回 { 行索引 → 错误文案 }。
 */
function validateSteps(steps: PipelineStep[]): Record<number, string> {
  const errors: Record<number, string> = {};
  steps.forEach((step, index) => {
    if (step.type === "ai-template" && step.templateFileName.trim() === "") {
      errors[index] = "请选择模板";
    }
    if (step.type === "create-note") {
      const hasSource = steps
        .slice(0, index)
        .some((prev) => prev.type === "pdf-extract" || prev.type === "ai-template");
      if (!hasSource) {
        errors[index] = "前置步骤缺少内容来源（需「PDF 解析」或「AI 模板解析」）";
      }
    }
    if (step.type === "collect-period" && index !== 0) {
      errors[index] = "「收集时段内容」必须是第一步";
    }
    if (step.type === "write-diary") {
      const hasAiTemplate = steps.slice(0, index).some((prev) => prev.type === "ai-template");
      if (!hasAiTemplate) {
        errors[index] = "前置步骤缺少「AI 模板解析」（写入日记需要其归纳产出）";
      }
    }
  });
  return errors;
}

/** 单行步骤编辑器：类型行（图标+名称+参数摘要+排序/删除）+ 行内参数区 */
function StepEditorRow({
  step,
  index,
  total,
  templates,
  error,
  disabled,
  onUpdate,
  onMove,
  onRemove,
}: {
  step: PipelineStep;
  index: number;
  total: number;
  templates: NoteTemplate[];
  error: string | null;
  disabled: boolean;
  onUpdate: (next: PipelineStep) => void;
  onMove: (direction: -1 | 1) => void;
  onRemove: () => void;
}): JSX.Element {
  const [tagDraft, setTagDraft] = useState("");
  const label = PIPELINE_STEP_LABELS[step.type];
  const selectedTemplate =
    step.type === "ai-template"
      ? (templates.find((template) => template.fileName === step.templateFileName) ?? null)
      : null;

  let summary = "";
  if (step.type === "save-resource") {
    summary = step.category && step.category.trim() !== "" ? `分类：${step.category}` : "存入资料库";
  } else if (step.type === "pdf-extract") {
    summary = "提取 PDF 文本层";
  } else if (step.type === "ai-template") {
    summary =
      selectedTemplate?.name ??
      (step.templateFileName.trim() !== "" ? step.templateFileName : "未选择模板");
    if (step.extraInstruction && step.extraInstruction.trim() !== "") {
      summary += " · 附加指令";
    }
  } else if (step.type === "collect-period" || step.type === "write-diary") {
    summary = describeStepBrief(step);
  } else {
    const tags = step.tags ?? [];
    summary =
      tags.length > 0
        ? `${KIND_LABELS[step.kind]} · ${tags.map((tag) => `#${tag}`).join(" ")}`
        : KIND_LABELS[step.kind];
  }

  return (
    <li
      className={`rounded-lg border border-border bg-canvas ${error ? "border-danger/50" : ""}`}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="w-5 shrink-0 text-center text-[11px] tabular-nums text-fg-muted">
          {index + 1}
        </span>
        <PipelineStepIcon type={step.type} size={15} className="shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-fg">{label}</div>
          <div className="truncate text-[11px] text-fg-muted">{summary}</div>
        </div>
        <span className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title={`上移「${label}」`}
            aria-label={`上移「${label}」`}
            disabled={disabled || index === 0}
            onClick={() => onMove(-1)}
            className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ArrowUpIcon size={13} />
          </button>
          <button
            type="button"
            title={`下移「${label}」`}
            aria-label={`下移「${label}」`}
            disabled={disabled || index === total - 1}
            onClick={() => onMove(1)}
            className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-30"
          >
            <ArrowDownIcon size={13} />
          </button>
          <button
            type="button"
            title={`删除「${label}」`}
            aria-label={`删除「${label}」`}
            disabled={disabled}
            onClick={onRemove}
            className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-danger disabled:cursor-not-allowed disabled:opacity-30"
          >
            <TrashIcon size={13} />
          </button>
        </span>
      </div>

      {/* 行内参数区 */}
      <div className="space-y-2 border-t border-border-subtle px-3 py-2.5">
        {step.type === "save-resource" ? (
          <div className="flex items-center gap-2">
            <label
              htmlFor={`pipeline-step-${index}-category`}
              className="shrink-0 text-[11px] text-fg-secondary"
            >
              资料库分类
            </label>
            <input
              id={`pipeline-step-${index}-category`}
              type="text"
              value={step.category ?? ""}
              disabled={disabled}
              onChange={(event) => {
                const value = event.target.value;
                onUpdate({ type: "save-resource", category: value === "" ? undefined : value });
              }}
              placeholder="可选，如：文献"
              aria-label="入库分类"
              className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none disabled:opacity-50"
            />
          </div>
        ) : null}

        {step.type === "pdf-extract" ? (
          <p className="text-[11px] text-fg-muted">无参数。仅支持含文本层的 PDF（扫描件不支持）。</p>
        ) : null}

        {step.type === "ai-template" ? (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <label
                htmlFor={`pipeline-step-${index}-template`}
                className="shrink-0 text-[11px] text-fg-secondary"
              >
                模板
              </label>
              <select
                id={`pipeline-step-${index}-template`}
                value={step.templateFileName}
                disabled={disabled}
                onChange={(event) =>
                  onUpdate({
                    type: "ai-template",
                    templateFileName: event.target.value,
                    extraInstruction: step.extraInstruction,
                  })
                }
                aria-label="选择模板"
                className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
              >
                <option value="" className="bg-elevated text-fg-muted">
                  请选择模板…
                </option>
                {templates.map((template) => (
                  <option key={template.fileName} value={template.fileName} className="bg-elevated text-fg">
                    {template.name}
                  </option>
                ))}
              </select>
            </div>
            {templates.length === 0 ? (
              <p className="text-[11px] text-warning">
                暂无模板——请先在导航「新建 → 从模板新建…」中创建模板
              </p>
            ) : null}
            <textarea
              rows={2}
              value={step.extraInstruction ?? ""}
              disabled={disabled}
              onChange={(event) => {
                const value = event.target.value;
                onUpdate({
                  type: "ai-template",
                  templateFileName: step.templateFileName,
                  extraInstruction: value === "" ? undefined : value,
                });
              }}
              placeholder="附加指令（可选）：对 AI 的额外要求，如「保留原文引用」"
              aria-label="附加指令"
              className="scrollable w-full resize-y rounded-md border border-border bg-elevated p-2 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none disabled:opacity-50"
            />
          </div>
        ) : null}

        {step.type === "collect-period" ? (
          <div className="space-y-1.5">
            <div role="group" aria-label="收集来源" className="flex flex-wrap items-center gap-3">
              <span className="shrink-0 text-[11px] text-fg-secondary">收集来源</span>
              {(
                [
                  ["diary", "日记文本"],
                  ["todos", "已完成待办"],
                  ["notes", "笔记动态"],
                ] as [keyof PeriodSources, string][]
              ).map(([source, label]) => (
                <label
                  key={source}
                  className="flex cursor-pointer items-center gap-1.5 text-[11px] text-fg-secondary"
                >
                  <input
                    type="checkbox"
                    checked={step.sources?.[source] ?? true}
                    disabled={disabled}
                    onChange={(event) =>
                      onUpdate({
                        type: "collect-period",
                        sources: {
                          diary: step.sources?.diary ?? true,
                          todos: step.sources?.todos ?? true,
                          notes: step.sources?.notes ?? true,
                          [source]: event.target.checked,
                        },
                      })
                    }
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  {label}
                </label>
              ))}
            </div>
            <p className="text-[11px] text-fg-muted">
              必须为第一步；时间窗由定时任务注入，手动运行时在执行对话框中选择。
            </p>
          </div>
        ) : null}

        {step.type === "write-diary" ? (
          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor={`pipeline-step-${index}-heading`}
              className="shrink-0 text-[11px] text-fg-secondary"
            >
              日记小节标题
            </label>
            <input
              id={`pipeline-step-${index}-heading`}
              type="text"
              value={step.heading ?? WRITE_DIARY_DEFAULT_HEADING}
              disabled={disabled}
              onChange={(event) => {
                const value = event.target.value.trim();
                onUpdate({
                  type: "write-diary",
                  heading: value === "" || value === WRITE_DIARY_DEFAULT_HEADING ? undefined : value,
                });
              }}
              placeholder={WRITE_DIARY_DEFAULT_HEADING}
              aria-label="日记小节标题"
              className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none disabled:opacity-50"
            />
            <span className="shrink-0 text-[10px] text-fg-muted">
              写入 `## 标题` 小节；已有该节则整节替换，不动用户原文
            </span>
          </div>
        ) : null}

        {step.type === "create-note" ? (
          <div className="space-y-2">
            <div
              role="group"
              aria-label="笔记类型"
              className="inline-flex rounded-md border border-border bg-subtle p-0.5"
            >
              {(Object.keys(KIND_LABELS) as NoteKind[]).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  disabled={disabled}
                  onClick={() => onUpdate({ type: "create-note", kind, tags: step.tags })}
                  className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                    step.kind === kind
                      ? "bg-elevated text-fg shadow-sm"
                      : "text-fg-muted hover:text-fg"
                  }`}
                >
                  {KIND_LABELS[kind]}
                </button>
              ))}
            </div>
            <div className="rounded-md border border-border-subtle bg-elevated px-2.5 py-1.5">
              <TagInput
                tags={step.tags ?? []}
                onTagsChange={(tags) =>
                  onUpdate({
                    type: "create-note",
                    kind: step.kind,
                    tags: normalizeTags(tags),
                  })
                }
                draft={tagDraft}
                onDraftChange={setTagDraft}
              />
              <p className="mt-1 text-[10px] text-fg-muted">留空则继承模板自带标签</p>
            </div>
          </div>
        ) : null}

        {error ? (
          <p className="text-[11px] text-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </li>
  );
}

/**
 * 管道编排编辑器（弹层骨架参照 ImportNotesDialog）：
 * 名称输入 + 步骤列表（行内参数、上移/下移/删除）+「添加步骤」下拉（RailMenu 同款交互）
 * + 客户端校验（与后端同规则）+ 保存（重名 -2 由后端处理）。
 */
export function PipelineBuilderDialog({
  isOpen,
  editing,
  onClose,
  onSaved,
}: PipelineBuilderDialogProps): JSX.Element | null {
  const titleId = useId();
  const saveMutation = useSavePipeline();
  const templatesQuery = useTemplates(isOpen);
  const templates = templatesQuery.data ?? [];
  /** 焦点管理：打开时移入弹层、关闭时归还（与 ConfirmDialog 同款） */
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const [name, setName] = useState("");
  const [steps, setSteps] = useState<PipelineStep[]>([]);
  const [nameError, setNameError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const addMenuRef = useRef<HTMLDivElement>(null);
  /** 打开瞬间捕获的编辑来源（避免后台 refetch 的新对象重置编辑中状态） */
  const editingRef = useRef<PipelineDef | null>(editing);
  editingRef.current = editing;

  // 每次打开重置：editing 仅在打开瞬间读取
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const source = editingRef.current;
    setName(source?.name ?? "");
    setSteps(source ? source.steps.map((step) => ({ ...step })) : []);
    setNameError(null);
    setRowErrors({});
    setFormError(null);
    setAddMenuOpen(false);
  }, [isOpen]);

  // 「添加步骤」下拉：Esc / 点击外部关闭（RailMenu 同款模式）
  useEffect(() => {
    if (!addMenuOpen) {
      return;
    }
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        addMenuRef.current &&
        event.target instanceof Node &&
        !addMenuRef.current.contains(event.target)
      ) {
        setAddMenuOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setAddMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleOutsideClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [addMenuOpen]);

  // Esc 关闭弹层（保存中不响应）
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saveMutation.isPending) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, saveMutation.isPending, onClose]);

  if (!isOpen) {
    return null;
  }

  const isPending = saveMutation.isPending;

  const updateStep = (index: number, next: PipelineStep) => {
    setSteps((prev) => prev.map((step, i) => (i === index ? next : step)));
    setRowErrors((prev) => {
      if (!(index in prev)) {
        return prev;
      }
      const nextErrors = { ...prev };
      delete nextErrors[index];
      return nextErrors;
    });
  };

  const moveStep = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= steps.length) {
      return;
    }
    setSteps((prev) => {
      const next = [...prev];
      const moved = next.splice(index, 1)[0];
      if (moved === undefined) {
        return prev;
      }
      next.splice(target, 0, moved);
      return next;
    });
    setRowErrors({});
    setFormError(null);
  };

  const removeStep = (index: number) => {
    setSteps((prev) => prev.filter((_, i) => i !== index));
    setRowErrors({});
    setFormError(null);
  };

  const addStep = (type: PipelineStep["type"]) => {
    setAddMenuOpen(false);
    setSteps((prev) => [...prev, createDefaultStep(type)]);
    setRowErrors({});
    setFormError(null);
  };

  const handleSave = async () => {
    const trimmedName = name.trim();
    if (isPending) {
      return;
    }
    if (trimmedName === "") {
      setNameError("请输入管道名称");
      return;
    }
    setNameError(null);
    setFormError(null);
    if (steps.length === 0) {
      setFormError("管道至少需要一个步骤——请从「添加步骤」开始编排");
      return;
    }
    const errors = validateSteps(steps);
    if (Object.keys(errors).length > 0) {
      setRowErrors(errors);
      setFormError("存在需要修正的步骤参数（见行内提示）");
      return;
    }
    try {
      // 编辑已有管道必须回传 id（缺省会被后端当作新建）
      const saved = await saveMutation.mutateAsync({
        id: editingRef.current?.id,
        name: trimmedName,
        steps,
      });
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "保存管道失败");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-black/45 backdrop-blur-[1px]"
        onClick={isPending ? undefined : onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
      >
        {/* 弹窗头部 */}
        <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-5 py-3.5">
          <div>
            <h2 id={titleId} className="text-base font-semibold text-fg">
              {editing ? "编辑管道" : "新建管道"}
            </h2>
            <p className="mt-0.5 text-xs text-fg-muted">
              按顺序编排步骤；执行时对每个文件逐步运行，单文件失败不影响其余
            </p>
          </div>
          <button
            type="button"
            disabled={isPending}
            onClick={onClose}
            aria-label="关闭管道编辑弹窗"
            title="关闭管道编辑弹窗"
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            <XIcon size={16} />
          </button>
        </div>

        {/* 主体内容 */}
        <div
          className="scrollable flex-1 space-y-4 overflow-y-auto p-5"
          style={{ scrollbarGutter: "stable" }}
        >
          {/* 管道名称 */}
          <div className="flex items-center gap-2">
            <label htmlFor={`${titleId}-name`} className="shrink-0 text-xs font-medium text-fg-secondary">
              管道名称
            </label>
            <input
              id={`${titleId}-name`}
              type="text"
              value={name}
              disabled={isPending}
              onChange={(event) => {
                setName(event.target.value);
                if (nameError !== null) {
                  setNameError(null);
                }
              }}
              placeholder="如：PDF 文献入库"
              aria-label="管道名称"
              aria-invalid={nameError !== null}
              className={`min-w-0 flex-1 rounded-md border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none disabled:opacity-50 ${
                nameError ? "border-danger/50" : "border-border"
              }`}
            />
          </div>
          {nameError ? (
            <p className="text-[11px] text-danger" role="alert">
              {nameError}
            </p>
          ) : null}

          {/* 步骤列表 */}
          {steps.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border bg-canvas p-6 text-center">
              <p className="text-xs font-medium text-fg">还没有步骤</p>
              <p className="mt-1 text-[11px] text-fg-muted">
                从下方「添加步骤」开始编排，例如：原件入库 → PDF 解析 → AI 模板解析 → 生成笔记
              </p>
            </div>
          ) : (
            <ul className="space-y-2">
              {steps.map((step, index) => (
                <StepEditorRow
                  key={`${step.type}-${index}`}
                  step={step}
                  index={index}
                  total={steps.length}
                  templates={templates}
                  error={rowErrors[index] ?? null}
                  disabled={isPending}
                  onUpdate={(next) => updateStep(index, next)}
                  onMove={(direction) => moveStep(index, direction)}
                  onRemove={() => removeStep(index)}
                />
              ))}
            </ul>
          )}

          {/* 添加步骤下拉（RailMenu 同款交互：Esc / 点击外部关闭） */}
          <div ref={addMenuRef} className="relative">
            <button
              type="button"
              disabled={isPending}
              onClick={() => setAddMenuOpen((prev) => !prev)}
              aria-haspopup="menu"
              aria-expanded={addMenuOpen}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs font-medium text-fg shadow-sm transition-colors hover:bg-hover disabled:opacity-50"
            >
              <PlusIcon size={13} />
              <span>添加步骤</span>
              <ChevronDownIcon size={11} className="opacity-70" />
            </button>
            {addMenuOpen ? (
              <div
                role="menu"
                aria-label="步骤类型"
                className="absolute left-0 top-full z-30 mt-1.5 w-64 rounded-lg border border-border bg-elevated p-1 shadow-lg"
              >
                {STEP_TYPES.map((type) => (
                  <button
                    key={type}
                    type="button"
                    role="menuitem"
                    onClick={() => addStep(type)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-hover"
                  >
                    <PipelineStepIcon type={type} size={14} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-fg">
                        {PIPELINE_STEP_LABELS[type]}
                      </span>
                      <span className="block truncate text-[10px] text-fg-muted">
                        {STEP_TYPE_HINTS[type]}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {formError ? (
            <div
              className="flex items-start gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
              role="alert"
            >
              {formError}
            </div>
          ) : null}
        </div>

        {/* 底部操作栏 */}
        <div className="flex shrink-0 items-center justify-between border-t border-border-subtle bg-list/70 px-5 py-3">
          <span className="text-xs text-fg-muted">
            {steps.length > 0 ? `共 ${steps.length} 个步骤` : "请先添加步骤"}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isPending}
              onClick={onClose}
              className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              取消
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {isPending ? (
                <>
                  <SpinnerIcon size={13} />
                  <span>正在保存…</span>
                </>
              ) : (
                <span>保存管道</span>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
