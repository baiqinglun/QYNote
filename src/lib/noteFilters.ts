// 笔记多属性筛选器：类型定义、规则求值、描述文案与持久化结构规范化。
// 零外部依赖，便于前端网格视图与单元测试共用。

import {
  CATEGORY_LABELS,
  STATUS_LABELS,
  type ContentCategory,
  type KindFilter,
  type StatusFilter,
} from "./constants";
import type { NoteStatus } from "./types";

/** 统一可筛选内容条目：兼容卡片、长笔记、表格、画布与流程图。 */
export interface FilterableItem {
  kind: ContentCategory;
  status: NoteStatus;
  tags: string[];
  title: string;
  excerpt: string;
  createdAt: string;
  updatedAt: string;
}

export type FilterField =
  | "kind"
  | "status"
  | "tag"
  | "title"
  | "content"
  | "createdAt"
  | "updatedAt";

export type FilterOperator =
  | "is"
  | "isNot"
  | "contains"
  | "notContains"
  | "equals"
  | "isEmpty"
  | "isNotEmpty"
  | "withinDays"
  | "before"
  | "after";

export type FilterMatchMode = "all" | "any";

export interface FilterRule {
  id: string;
  field: FilterField;
  operator: FilterOperator;
  value: string;
}

export interface SavedFilter {
  id: string;
  name: string;
  matchMode: FilterMatchMode;
  rules: FilterRule[];
  createdAt: string;
  updatedAt: string;
}

export interface FilterFieldMeta {
  field: FilterField;
  label: string;
  operators: FilterOperator[];
  defaultValue: string;
}

export const FILTER_FIELD_OPTIONS: FilterFieldMeta[] = [
  { field: "kind", label: "类型", operators: ["is", "isNot"], defaultValue: "card" },
  { field: "status", label: "状态", operators: ["is", "isNot"], defaultValue: "draft" },
  {
    field: "tag",
    label: "标签",
    operators: ["contains", "notContains", "isEmpty", "isNotEmpty"],
    defaultValue: "",
  },
  {
    field: "title",
    label: "标题",
    operators: ["contains", "notContains", "equals"],
    defaultValue: "",
  },
  {
    field: "content",
    label: "正文",
    operators: ["contains", "notContains", "isEmpty", "isNotEmpty"],
    defaultValue: "",
  },
  {
    field: "createdAt",
    label: "创建时间",
    operators: ["withinDays", "after", "before"],
    defaultValue: "7",
  },
  {
    field: "updatedAt",
    label: "更新时间",
    operators: ["withinDays", "after", "before"],
    defaultValue: "7",
  },
];

export const FILTER_FIELD_META: Record<FilterField, FilterFieldMeta> = {
  kind: FILTER_FIELD_OPTIONS[0]!,
  status: FILTER_FIELD_OPTIONS[1]!,
  tag: FILTER_FIELD_OPTIONS[2]!,
  title: FILTER_FIELD_OPTIONS[3]!,
  content: FILTER_FIELD_OPTIONS[4]!,
  createdAt: FILTER_FIELD_OPTIONS[5]!,
  updatedAt: FILTER_FIELD_OPTIONS[6]!,
};

export const FILTER_OPERATOR_LABELS: Record<FilterOperator, string> = {
  is: "是",
  isNot: "不是",
  contains: "包含",
  notContains: "不包含",
  equals: "等于",
  isEmpty: "为空",
  isNotEmpty: "不为空",
  withinDays: "最近 N 天内",
  after: "晚于日期",
  before: "早于日期",
};

const VALID_FIELDS = new Set<FilterField>(FILTER_FIELD_OPTIONS.map((item) => item.field));
const VALID_OPERATORS = new Set<FilterOperator>(
  Object.keys(FILTER_OPERATOR_LABELS) as FilterOperator[],
);

const MS_PER_DAY = 86_400_000;

/** 生成筛选器或条件 id。 */
export function newFilterId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `flt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** 该操作符是否需要用户输入值（为空 / 不为空无需值）。 */
export function operatorNeedsValue(op: FilterOperator): boolean {
  return op !== "isEmpty" && op !== "isNotEmpty";
}

function todayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** 根据字段与操作符生成合理默认值。 */
export function defaultValueFor(field: FilterField, op: FilterOperator): string {
  if (!operatorNeedsValue(op)) {
    return "";
  }
  if (op === "withinDays") {
    return "7";
  }
  if (op === "after" || op === "before") {
    return todayIsoDate();
  }
  return FILTER_FIELD_META[field].defaultValue;
}

/** 创建一条默认条件规则。 */
export function createDefaultRule(field: FilterField = "kind"): FilterRule {
  const meta = FILTER_FIELD_META[field];
  const operator = meta.operators[0]!;
  return {
    id: newFilterId(),
    field,
    operator,
    value: defaultValueFor(field, operator),
  };
}

function parseLocalDateBoundary(raw: string, endOfDay: boolean): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = endOfDay
    ? new Date(year, month, day, 23, 59, 59, 999)
    : new Date(year, month, day, 0, 0, 0, 0);
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** 单条规则求值（不合法或空检索词按放行处理，避免输入途中列表瞬时清空）。 */
export function matchesFilterRule(
  note: FilterableItem,
  rule: FilterRule,
  nowMs: number = Date.now(),
): boolean {
  const rawValue = rule.value;
  const trimmed = rawValue.trim();
  const lower = trimmed.toLowerCase();

  switch (rule.field) {
    case "kind": {
      if (trimmed === "") {
        return true;
      }
      const eq = note.kind === trimmed;
      return rule.operator === "isNot" ? !eq : eq;
    }
    case "status": {
      if (trimmed === "") {
        return true;
      }
      const eq = note.status === trimmed;
      return rule.operator === "isNot" ? !eq : eq;
    }
    case "tag": {
      if (rule.operator === "isEmpty") {
        return note.tags.length === 0;
      }
      if (rule.operator === "isNotEmpty") {
        return note.tags.length > 0;
      }
      if (lower === "") {
        return true;
      }
      const hit = note.tags.some((tag) => tag.toLowerCase().includes(lower));
      return rule.operator === "notContains" ? !hit : hit;
    }
    case "title": {
      if (lower === "") {
        return true;
      }
      const titleLower = note.title.toLowerCase();
      if (rule.operator === "equals") {
        return titleLower === lower;
      }
      const hit = titleLower.includes(lower);
      return rule.operator === "notContains" ? !hit : hit;
    }
    case "content": {
      const content = note.excerpt.trim();
      if (rule.operator === "isEmpty") {
        return content === "";
      }
      if (rule.operator === "isNotEmpty") {
        return content !== "";
      }
      if (lower === "") {
        return true;
      }
      const hit = content.toLowerCase().includes(lower);
      return rule.operator === "notContains" ? !hit : hit;
    }
    case "createdAt":
    case "updatedAt": {
      const iso = rule.field === "createdAt" ? note.createdAt : note.updatedAt;
      const noteMs = Date.parse(iso);
      if (!Number.isFinite(noteMs)) {
        return false;
      }
      if (rule.operator === "withinDays") {
        const days = Number(trimmed);
        if (!Number.isFinite(days) || days <= 0) {
          return true;
        }
        return nowMs - noteMs <= days * MS_PER_DAY;
      }
      if (rule.operator === "after") {
        const start = parseLocalDateBoundary(trimmed, false);
        return start === null ? true : noteMs >= start;
      }
      if (rule.operator === "before") {
        const end = parseLocalDateBoundary(trimmed, true);
        return end === null ? true : noteMs <= end;
      }
      return true;
    }
  }
}

/** 整组筛选器求值：空规则返回 true；"all" 全部满足，"any" 满足任一。 */
export function matchesSavedFilter(
  note: FilterableItem,
  filter: Pick<SavedFilter, "matchMode" | "rules">,
  nowMs: number = Date.now(),
): boolean {
  if (filter.rules.length === 0) {
    return true;
  }
  if (filter.matchMode === "any") {
    return filter.rules.some((rule) => matchesFilterRule(note, rule, nowMs));
  }
  return filter.rules.every((rule) => matchesFilterRule(note, rule, nowMs));
}

/** 生成简洁可读的条件描述文案（供工具条展示）。 */
export function describeFilterRule(rule: FilterRule): string {
  const fieldLabel = FILTER_FIELD_META[rule.field].label;
  const opLabel = FILTER_OPERATOR_LABELS[rule.operator];
  if (!operatorNeedsValue(rule.operator)) {
    return `${fieldLabel} ${opLabel}`;
  }
  const trimmed = rule.value.trim();
  if (rule.field === "kind") {
    const val =
      trimmed in CATEGORY_LABELS
        ? CATEGORY_LABELS[trimmed as keyof typeof CATEGORY_LABELS]
        : trimmed;
    return `${fieldLabel} ${opLabel} ${val || "未指定"}`;
  }
  if (rule.field === "status") {
    const val =
      trimmed in STATUS_LABELS
        ? STATUS_LABELS[trimmed as keyof typeof STATUS_LABELS]
        : trimmed;
    return `${fieldLabel} ${opLabel} ${val || "未指定"}`;
  }
  if (rule.operator === "withinDays") {
    return `${fieldLabel} 最近 ${trimmed || "?"} 天内`;
  }
  return `${fieldLabel} ${opLabel} ${trimmed || "（空）"}`;
}

/** 对从后端读取的 JSON 数组做容错规范化，剔除脏项并补全合法默认值。 */
export function normalizeSavedFilters(raw: unknown): SavedFilter[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: SavedFilter[] = [];
  const seen = new Set<string>();
  const nowIso = new Date().toISOString();

  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === "string" && rec.id.trim() !== "" ? rec.id.trim() : newFilterId();
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);

    const name =
      typeof rec.name === "string" && rec.name.trim() !== "" ? rec.name.trim() : "未命名筛选器";
    const matchMode: FilterMatchMode = rec.matchMode === "any" ? "any" : "all";
    const rulesRaw = Array.isArray(rec.rules) ? rec.rules : [];
    const rules: FilterRule[] = [];

    for (const r of rulesRaw) {
      if (typeof r !== "object" || r === null) {
        continue;
      }
      const ruleObj = r as Record<string, unknown>;
      const field: FilterField =
        typeof ruleObj.field === "string" && VALID_FIELDS.has(ruleObj.field as FilterField)
          ? (ruleObj.field as FilterField)
          : "kind";
      const meta = FILTER_FIELD_META[field];
      const operator: FilterOperator =
        typeof ruleObj.operator === "string" &&
        VALID_OPERATORS.has(ruleObj.operator as FilterOperator) &&
        meta.operators.includes(ruleObj.operator as FilterOperator)
          ? (ruleObj.operator as FilterOperator)
          : meta.operators[0]!;
      const value =
        typeof ruleObj.value === "string"
          ? ruleObj.value
          : defaultValueFor(field, operator);
      rules.push({
        id:
          typeof ruleObj.id === "string" && ruleObj.id.trim() !== ""
            ? ruleObj.id.trim()
            : newFilterId(),
        field,
        operator,
        value,
      });
    }

    result.push({
      id,
      name,
      matchMode,
      rules,
      createdAt:
        typeof rec.createdAt === "string" && rec.createdAt.trim() !== ""
          ? rec.createdAt
          : nowIso,
      updatedAt:
        typeof rec.updatedAt === "string" && rec.updatedAt.trim() !== ""
          ? rec.updatedAt
          : nowIso,
    });
  }

  return result;
}

/** 从网格当前快速筛选状态种子生成初始规则列表（「存为筛选器」入口用）。 */
export function buildRulesFromQuickFilters(params: {
  kindFilter: KindFilter;
  statusFilter: StatusFilter;
  selectedTag: string | null;
  searchQuery: string;
}): FilterRule[] {
  const rules: FilterRule[] = [];
  if (params.kindFilter !== "all") {
    rules.push({
      id: newFilterId(),
      field: "kind",
      operator: "is",
      value: params.kindFilter,
    });
  }
  if (params.statusFilter !== "all") {
    rules.push({
      id: newFilterId(),
      field: "status",
      operator: "is",
      value: params.statusFilter,
    });
  }
  if (params.selectedTag !== null && params.selectedTag.trim() !== "") {
    rules.push({
      id: newFilterId(),
      field: "tag",
      operator: "contains",
      value: params.selectedTag.trim(),
    });
  }
  const keyword = params.searchQuery.trim();
  if (keyword !== "") {
    rules.push({
      id: newFilterId(),
      field: "title",
      operator: "contains",
      value: keyword,
    });
  }
  return rules;
}
