// 管道步骤元数据：类型显示名 + 图标（Builder 与 Run 对话框共用，避免两处漂移）。

import { KIND_LABELS } from "../../lib/constants";
import type { PipelineStep } from "../../lib/types";
import {
  ArchiveIcon,
  DocumentIcon,
  FileTextIcon,
  SparklesIcon,
} from "../Icons";

/** 步骤类型显示名（与后端步骤执行器一一对应） */
export const PIPELINE_STEP_LABELS: Record<PipelineStep["type"], string> = {
  "save-resource": "原件入库",
  "pdf-extract": "PDF 解析",
  "ai-template": "AI 模板解析",
  "create-note": "生成笔记",
};

/** 步骤类型图标（RailMenu / 步骤行共用尺寸语义） */
export function PipelineStepIcon({
  type,
  size = 14,
  className = "text-fg-muted",
}: {
  type: PipelineStep["type"];
  size?: number;
  className?: string;
}): JSX.Element {
  switch (type) {
    case "save-resource":
      return <ArchiveIcon size={size} className={className} />;
    case "pdf-extract":
      return <FileTextIcon size={size} className={className} />;
    case "ai-template":
      return <SparklesIcon size={size} className={className} />;
    case "create-note":
      return <DocumentIcon size={size} className={className} />;
  }
}

/** 生成笔记的产出数量提示（运行记录 okFiles 汇总用不到，仅用于 step 摘要） */
export function describeStepBrief(step: PipelineStep): string {
  switch (step.type) {
    case "save-resource":
      return step.category ? `分类：${step.category}` : "存入资料库";
    case "pdf-extract":
      return "提取 PDF 文本层";
    case "ai-template":
      return step.extraInstruction && step.extraInstruction.trim() !== ""
        ? "模板结构 + 附加指令"
        : "按模板结构填充";
    case "create-note":
      return step.tags && step.tags.length > 0
        ? `${KIND_LABELS[step.kind]} · ${step.tags.length} 个标签`
        : KIND_LABELS[step.kind];
  }
}
