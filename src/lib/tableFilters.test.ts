import { matchesTableFilter } from "./tableFilters";
import { parseTableDocument, serializeTableDocument, type TableColumn, type TableDocument, type TableFilterRule, type TableRow } from "./tableDoc";

const columns: TableColumn[] = [{ id: "n", name: "名称", type: "text" }, { id: "v", name: "数量", type: "number" }, { id: "s", name: "状态", type: "select", options: [{ id: "yes", label: "完成", color: "sky" }] }, { id: "b", name: "完成", type: "checkbox" }];
const row: TableRow = { id: "r", cells: { n: "苹果", v: 3, s: "yes", b: false } };
const rules: TableFilterRule[] = [{ columnId: "n", operator: "contains", value: "苹" }, { columnId: "v", operator: "greater", value: "2" }, { columnId: "s", operator: "equals", value: "yes" }, { columnId: "b", operator: "equals", value: "false" }];
const text = (item: TableRow, column: TableColumn) => String(item.cells[column.id] ?? "");
if (!matchesTableFilter(row, columns, rules, text)) throw new Error("多个列条件应同时匹配");
if (matchesTableFilter(row, columns, [...rules, { columnId: "v", operator: "less", value: "2" }], text)) throw new Error("不满足任一条件时应排除");
if (matchesTableFilter(row, columns, [{ columnId: "deleted", operator: "is_empty", value: "" }], text)) throw new Error("缺失列不能误匹配");
if (matchesTableFilter(row, columns, [{ columnId: "v", operator: "greater", value: "" }], text)) throw new Error("空数字不能当作零");
const doc: TableDocument = { version: 1, columns, rows: [row], filters: [{ id: "f", name: "筛选", rules }] };
const restored = parseTableDocument(serializeTableDocument(doc));
if (JSON.stringify(restored.filters) !== JSON.stringify(doc.filters)) throw new Error("筛选器应随表格保存并恢复");
if (parseTableDocument(JSON.stringify({ version: 1, columns, rows: [row] })).filters !== undefined) throw new Error("旧表格无需筛选器字段");
console.log("表格筛选器测试通过");
