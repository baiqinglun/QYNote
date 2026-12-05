import type { TableColumn, TableFilterOperator, TableFilterRule, TableRow } from "./tableDoc";

export const FILTER_OPERATORS: Record<TableFilterOperator, string> = {
  contains: "包含", equals: "等于", not_equals: "不等于", greater: "大于 / 晚于", less: "小于 / 早于", is_empty: "为空", is_not_empty: "不为空",
};

export function operatorsForColumn(column: TableColumn): TableFilterOperator[] {
  const empty: TableFilterOperator[] = ["is_empty", "is_not_empty"];
  if (column.type === "checkbox") return ["equals"];
  if (column.type === "number" || column.type === "date") return ["equals", "not_equals", "greater", "less", ...empty];
  if (column.type === "select" || column.type === "multiSelect") return ["equals", "not_equals", ...empty];
  return ["contains", "equals", "not_equals", ...empty];
}

export function matchesTableFilter(row: TableRow, columns: readonly TableColumn[], rules: readonly TableFilterRule[], textForCell: (row: TableRow, column: TableColumn) => string): boolean {
  return rules.every((rule) => {
    const column = columns.find((entry) => entry.id === rule.columnId);
    if (!column || !operatorsForColumn(column).includes(rule.operator)) return false;
    const raw = row.cells[column.id];
    const empty = raw == null || raw === "" || (Array.isArray(raw) && raw.length === 0);
    if (rule.operator === "is_empty") return empty;
    if (rule.operator === "is_not_empty") return !empty;
    if (empty) return false;
    if (column.type === "select" || column.type === "multiSelect") {
      const equal = Array.isArray(raw) ? raw.includes(rule.value) : raw === rule.value;
      return rule.operator === "equals" ? equal : !equal;
    }
    if (column.type === "checkbox") return String(raw === true) === rule.value;
    if (column.type === "number") {
      if (rule.value.trim() === "" || !Number.isFinite(Number(rule.value)) || typeof raw !== "number") return false;
      const value = Number(rule.value);
      if (rule.operator === "greater") return raw > value;
      if (rule.operator === "less") return raw < value;
      return rule.operator === "equals" ? raw === value : raw !== value;
    }
    const text = textForCell(row, column).toLocaleLowerCase();
    const value = rule.value.toLocaleLowerCase();
    if (rule.operator === "contains") return text.includes(value);
    if (rule.operator === "greater") return text > value;
    if (rule.operator === "less") return text < value;
    return rule.operator === "equals" ? text === value : text !== value;
  });
}
