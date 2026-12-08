// 定时归纳预设（design.md §9.3）：「每日日报归纳」「每周周报归纳」两个一键预设的
// 常量与纯构造函数。组合链（templates_upsert → pipeline_save → schedule_save →
// 打开 ScheduleDialog）由 PipelinesView 编排；本文件只放不依赖 React 的数据契约。

import type { PipelineStep } from "./types";

export type ReportPresetKind = "daily" | "weekly";

/** 预设管道名（重名检测与 schedule_save 的任务名共用） */
export const PRESET_PIPELINE_NAMES: Record<ReportPresetKind, string> = {
  daily: "每日日报归纳",
  weekly: "每周周报归纳",
};

/** 预设模板名（决定 templates/<名>.md 文件名，ai-template 步骤引用同一名称） */
export const PRESET_TEMPLATE_NAMES: Record<ReportPresetKind, string> = {
  daily: "日报归纳",
  weekly: "周报归纳",
};

/** 日报归纳内置模板（存在即覆盖；中文，输出 Markdown） */
export const DAILY_REPORT_TEMPLATE_CONTENT = `请把输入的「时段内容」归纳成一份中文日报，只输出以下 Markdown 结构，不要附加任何说明：

## 今日概览

（一到两句话概括这一天做了什么）

## 主要进展

- （按重要性列出当天完成的事情）

## 待跟进

- （未完成或需要次日跟进的事项；没有则写「无」）`;

/** 周报归纳内置模板（存在即覆盖；中文，输出 Markdown） */
export const WEEKLY_REPORT_TEMPLATE_CONTENT = `请把输入的「时段内容」（上一个自然周的日记、已完成待办与笔记动态）归纳成一份中文周报，只输出以下 Markdown 结构，不要附加任何说明：

## 本周概览

（两三句话概括这一周的主线工作）

## 每日亮点

- 周一：（当天最有价值的一件事；无内容写「—」）
- 周二：
- 周三：
- 周四：
- 周五：
- 周六：
- 周日：

## 主要成果

- （本周完成的重要事项汇总）

## 下周计划

- （从未完成事项中提炼；没有则写「无」）`;

/** 预设调度默认值（PRD D2/D4：每日 09:00 归纳上一日；每周五 18:00 归纳上一周） */
export const PRESET_SCHEDULE_DEFAULTS: Record<
  ReportPresetKind,
  {
    triggerKind: "daily" | "weekly";
    timeOfDay: string;
    weekday: number | null;
    dayOffset: number;
    catchUp: true;
    enabled: true;
  }
> = {
  daily: { triggerKind: "daily", timeOfDay: "09:00", weekday: null, dayOffset: -1, catchUp: true, enabled: true },
  weekly: { triggerKind: "weekly", timeOfDay: "18:00", weekday: 4, dayOffset: -1, catchUp: true, enabled: true },
};

/** collect-period 的预设来源：三类全开（日记 / 已完成待办 / 笔记动态） */
const PRESET_PERIOD_SOURCES = { diary: true, todos: true, notes: true } as const;

/**
 * 预设管道步骤链（design.md §9.3）：
 * - daily：collect-period → ai-template（日报归纳）→ write-diary；
 * - weekly：collect-period → ai-template（周报归纳）→ create-note（长笔记，标签「周报」）。
 * `templateFileName` 用 templates_upsert 返回的最终文件名（后端可能做去重改名）。
 */
export function presetPipelineSteps(
  kind: ReportPresetKind,
  templateFileName: string,
): PipelineStep[] {
  const collectPeriod: PipelineStep = {
    type: "collect-period",
    sources: { ...PRESET_PERIOD_SOURCES },
  };
  const aiTemplate: PipelineStep = { type: "ai-template", templateFileName };
  if (kind === "daily") {
    return [collectPeriod, aiTemplate, { type: "write-diary", heading: "AI 归纳" }];
  }
  return [collectPeriod, aiTemplate, { type: "create-note", kind: "long", tags: ["周报"] }];
}
