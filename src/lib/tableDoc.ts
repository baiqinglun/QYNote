import { isTagColorKey, TAG_COLOR_OPTIONS, type TagColorKey } from "./tagStyle";

export type TableColumnType =
  | "text"
  | "number"
  | "select"
  | "multiSelect"
  | "tags"
  | "checkbox"
  | "date"
  | "url"
  | "relation";

export interface TableColumnTypeMeta {
  type: TableColumnType;
  label: string;
  defaultWidth: number;
}

export const TABLE_COLUMN_TYPE_OPTIONS: readonly TableColumnTypeMeta[] = [
  { type: "text", label: "文本", defaultWidth: 210 },
  { type: "number", label: "数字", defaultWidth: 120 },
  { type: "select", label: "单选", defaultWidth: 140 },
  { type: "multiSelect", label: "多选", defaultWidth: 190 },
  { type: "tags", label: "标签", defaultWidth: 195 },
  { type: "checkbox", label: "复选框", defaultWidth: 88 },
  { type: "date", label: "日期", defaultWidth: 145 },
  { type: "url", label: "网址", defaultWidth: 210 },
  { type: "relation", label: "关联笔记", defaultWidth: 240 },
];

const VALID_COLUMN_TYPES = new Set<string>(TABLE_COLUMN_TYPE_OPTIONS.map((o) => o.type));

export interface TableSelectOption {
  id: string;
  label: string;
  color: TagColorKey;
}

export interface TableColumn {
  id: string;
  name: string;
  type: TableColumnType;
  width?: number;
  hidden?: boolean;
  options?: TableSelectOption[];
}

export type TableCellValue = string | number | boolean | string[] | null;

export interface TableRow {
  id: string;
  cells: Record<string, TableCellValue>;
}

export interface TableDocument {
  version: 1;
  columns: TableColumn[];
  rows: TableRow[];
  filters?: TableSavedFilter[];
}

export type TableFilterOperator = "contains" | "equals" | "not_equals" | "greater" | "less" | "is_empty" | "is_not_empty";
export interface TableFilterRule { columnId: string; operator: TableFilterOperator; value: string }
export interface TableSavedFilter { id: string; name: string; rules: TableFilterRule[] }

function parseTableFilters(raw: unknown): TableSavedFilter[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const operators = new Set<TableFilterOperator>(["contains", "equals", "not_equals", "greater", "less", "is_empty", "is_not_empty"]);
  return raw.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const filter = entry as Record<string, unknown>;
    if (typeof filter.id !== "string" || typeof filter.name !== "string" || !filter.name.trim() || !Array.isArray(filter.rules)) return [];
    const rules: TableFilterRule[] = filter.rules.flatMap((item: unknown) => {
      if (!item || typeof item !== "object") return [];
      const rule = item as Record<string, unknown>;
      if (typeof rule.columnId !== "string" || typeof rule.operator !== "string" || !operators.has(rule.operator as TableFilterOperator) || typeof rule.value !== "string") return [];
      return [{ columnId: rule.columnId, operator: rule.operator as TableFilterOperator, value: rule.value }];
    });
    if (rules.length === 0 || rules.length !== filter.rules.length) return [];
    return [{ id: filter.id, name: filter.name, rules }];
  });
}

let idCounter = 1;

/** 生成表内唯一 ID（优先使用 Web Crypto UUID）。 */
export function createTableId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
  }
  const next = idCounter;
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${next}`;
}

export function getDefaultColumnWidth(type: TableColumnType): number {
  const found = TABLE_COLUMN_TYPE_OPTIONS.find((item) => item.type === type);
  return found?.defaultWidth ?? 160;
}

export function getColumnTypeLabel(type: TableColumnType): string {
  const found = TABLE_COLUMN_TYPE_OPTIONS.find((item) => item.type === type);
  return found?.label ?? "文本";
}

/** 构造空行数据，确保每个列都有合乎类型的初始值。 */
export function createEmptyRow(columns: readonly TableColumn[]): TableRow {
  const cells: Record<string, TableCellValue> = {};
  for (const col of columns) {
    cells[col.id] = emptyValueForType(col.type);
  }
  return {
    id: createTableId("row"),
    cells,
  };
}

function emptyValueForType(type: TableColumnType): TableCellValue {
  switch (type) {
    case "checkbox":
      return false;
    case "multiSelect":
    case "tags":
    case "relation":
      return [];
    case "number":
      return null;
    default:
      return "";
  }
}

/** 创建新建表格的默认结构：包含 6 种常用列类型与 1 条空起始行。 */
export function createDefaultTableDocument(): TableDocument {
  const colName: TableColumn = { id: "col_name", name: "名称", type: "text", width: 220 };
  const colStatus: TableColumn = {
    id: "col_status",
    name: "状态",
    type: "select",
    width: 135,
    options: [
      { id: "opt_todo", label: "待开始", color: "slate" },
      { id: "opt_doing", label: "进行中", color: "sky" },
      { id: "opt_done", label: "已完成", color: "emerald" },
    ],
  };
  const colTags: TableColumn = {
    id: "col_tags",
    name: "标签",
    type: "tags",
    width: 195,
  };
  const colRelation: TableColumn = {
    id: "col_relation",
    name: "关联笔记",
    type: "relation",
    width: 240,
  };
  const colDate: TableColumn = { id: "col_date", name: "日期", type: "date", width: 145 };
  const colDone: TableColumn = { id: "col_done", name: "完成", type: "checkbox", width: 84 };

  const columns = [colName, colStatus, colTags, colRelation, colDate, colDone];
  return {
    version: 1,
    columns,
    rows: [createEmptyRow(columns)],
  };
}

function sanitizeSelectOptions(raw: unknown): TableSelectOption[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const out: TableSelectOption[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" && rec.id.trim() !== "" ? rec.id : createTableId("opt");
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (label === "") {
      continue;
    }
    const color: TagColorKey = isTagColorKey(rec.color) ? rec.color : "sky";
    out.push({ id, label, color });
  }
  return out;
}

function sanitizeTagList(entries: readonly unknown[]): string[] {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") {
      continue;
    }
    const clean = entry.trim().replace(/^#+/, "").trim();
    if (clean !== "" && !seen.has(clean)) {
      seen.add(clean);
      items.push(clean);
    }
  }
  return items;
}

function sanitizeCellValue(raw: unknown, type: TableColumnType): TableCellValue {
  switch (type) {
    case "checkbox":
      return raw === true;
    case "number": {
      if (typeof raw === "number" && Number.isFinite(raw)) {
        return raw;
      }
      if (typeof raw === "string" && raw.trim() !== "") {
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : null;
      }
      return null;
    }
    case "tags": {
      if (Array.isArray(raw)) {
        return sanitizeTagList(raw);
      }
      if (typeof raw === "string") {
        return sanitizeTagList(raw.split(/[,，\n]/));
      }
      return [];
    }
    case "multiSelect":
    case "relation": {
      if (Array.isArray(raw)) {
        const items: string[] = [];
        const seen = new Set<string>();
        for (const entry of raw) {
          if (typeof entry === "string" && entry.trim() !== "" && !seen.has(entry)) {
            seen.add(entry);
            items.push(entry);
          }
        }
        return items;
      }
      if (typeof raw === "string" && raw.trim() !== "") {
        return [raw.trim()];
      }
      return [];
    }
    default:
      return typeof raw === "string" ? raw : raw == null ? "" : String(raw);
  }
}

/** 解析 JSON 正文为规范化的 TableDocument；空文本或异常输入回退为默认表格。 */
export function parseTableDocument(raw: string): TableDocument {
  if (raw.trim() === "") {
    return createDefaultTableDocument();
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return createDefaultTableDocument();
    }
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.columns) || record.columns.length === 0) {
      return createDefaultTableDocument();
    }

    const columns: TableColumn[] = [];
    for (const item of record.columns) {
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const colRec = item as Record<string, unknown>;
      const id =
        typeof colRec.id === "string" && colRec.id.trim() !== ""
          ? colRec.id
          : createTableId("col");
      const name =
        typeof colRec.name === "string" && colRec.name.trim() !== "" ? colRec.name.trim() : "未命名列";
      const type: TableColumnType =
        typeof colRec.type === "string" && VALID_COLUMN_TYPES.has(colRec.type)
          ? (colRec.type as TableColumnType)
          : "text";
      const width =
        typeof colRec.width === "number" && Number.isFinite(colRec.width) && colRec.width >= 60
          ? Math.round(colRec.width)
          : getDefaultColumnWidth(type);
      const options =
        type === "select" || type === "multiSelect"
          ? sanitizeSelectOptions(colRec.options) ?? []
          : undefined;
      const hidden = colRec.hidden === true ? true : undefined;
      columns.push({ id, name, type, width, hidden, options });
    }

    if (columns.length === 0) {
      return createDefaultTableDocument();
    }
    if (columns.every((col) => col.hidden) && columns[0]) {
      columns[0] = { ...columns[0], hidden: undefined };
    }

    const rows: TableRow[] = [];
    if (Array.isArray(record.rows)) {
      for (const item of record.rows) {
        if (typeof item !== "object" || item === null) {
          continue;
        }
        const rowRec = item as Record<string, unknown>;
        const id =
          typeof rowRec.id === "string" && rowRec.id.trim() !== ""
            ? rowRec.id
            : createTableId("row");
        const rawCells =
          typeof rowRec.cells === "object" && rowRec.cells !== null
            ? (rowRec.cells as Record<string, unknown>)
            : {};
        const cells: Record<string, TableCellValue> = {};
        for (const col of columns) {
          cells[col.id] = sanitizeCellValue(rawCells[col.id], col.type);
        }
        rows.push({ id, cells });
      }
    }

    const filters = parseTableFilters(record.filters);
    return filters ? { version: 1, columns, rows, filters } : { version: 1, columns, rows };
  } catch {
    return createDefaultTableDocument();
  }
}

export function serializeTableDocument(doc: TableDocument): string {
  return JSON.stringify(doc, null, 2);
}

/** 切换列类型时对已有单元格值执行安全、尽量无损的转换。 */
export function coerceCellValue(
  value: TableCellValue | undefined,
  nextType: TableColumnType,
  options: readonly TableSelectOption[] = [],
): TableCellValue {
  if (value === undefined || value === null) {
    return emptyValueForType(nextType);
  }

  switch (nextType) {
    case "checkbox": {
      if (typeof value === "boolean") {
        return value;
      }
      if (typeof value === "number") {
        return value !== 0;
      }
      if (typeof value === "string") {
        const lowered = value.trim().toLowerCase();
        return lowered === "true" || lowered === "1" || lowered === "yes" || lowered === "是";
      }
      return Array.isArray(value) && value.length > 0;
    }
    case "number": {
      if (typeof value === "number") {
        return Number.isFinite(value) ? value : null;
      }
      if (typeof value === "string" && value.trim() !== "") {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
      }
      return null;
    }
    case "select": {
      if (typeof value === "string") {
        return options.length === 0 || options.some((o) => o.id === value) ? value : "";
      }
      if (Array.isArray(value) && value.length > 0) {
        const first = value[0];
        if (typeof first === "string") {
          return options.length === 0 || options.some((o) => o.id === first) ? first : "";
        }
      }
      return "";
    }
    case "multiSelect": {
      if (Array.isArray(value)) {
        return options.length === 0
          ? value
          : value.filter((id) => options.some((o) => o.id === id));
      }
      if (typeof value === "string" && value !== "") {
        return options.length === 0 || options.some((o) => o.id === value) ? [value] : [];
      }
      return [];
    }
    case "tags": {
      if (Array.isArray(value)) {
        const labels = value.map(
          (id) => options.find((opt) => opt.id === id)?.label ?? id,
        );
        return sanitizeTagList(labels);
      }
      if (typeof value === "string" && value.trim() !== "") {
        const resolved = options.find((opt) => opt.id === value)?.label ?? value;
        return sanitizeTagList(resolved.split(/[,，\n]/));
      }
      return [];
    }
    case "relation": {
      return Array.isArray(value) ? value : [];
    }
    case "date": {
      if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) {
        return value.trim();
      }
      return "";
    }
    case "url":
    case "text": {
      if (typeof value === "string") {
        return value;
      }
      if (typeof value === "number") {
        return String(value);
      }
      if (typeof value === "boolean") {
        return value ? "是" : "否";
      }
      if (Array.isArray(value)) {
        const labels = value.map(
          (id) => options.find((opt) => opt.id === id)?.label ?? id,
        );
        return labels.join(", ");
      }
      return "";
    }
  }
}

/** 根据下标顺滑挑选选项颜色。 */
export function pickNextOptionColor(existingCount: number): TagColorKey {
  const palette = TAG_COLOR_OPTIONS;
  const option = palette[(existingCount + 1) % palette.length] ?? palette[0];
  return option.key;
}

/** 校验表格网址列允许打开的安全协议，拒绝 javascript:/data: 等协议。 */
export function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  return (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("zotero://")
  );
}

/** 表格 `relation` 列中区分资料库文件引用的前缀（裸 UUID 为笔记）。 */
export const RESOURCE_RELATION_PREFIX = "resource:";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function toResourceRelationId(resourceId: string): string {
  return `${RESOURCE_RELATION_PREFIX}${resourceId.toLowerCase()}`;
}

export function parseResourceRelationId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith(RESOURCE_RELATION_PREFIX)) {
    return null;
  }
  const candidate = trimmed.slice(RESOURCE_RELATION_PREFIX.length);
  return UUID_RE.test(candidate) ? candidate.toLowerCase() : null;
}
