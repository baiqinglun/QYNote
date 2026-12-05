import ExcelJS from "exceljs";
import { importExcel, worksheetToTable } from "./excelImport";

const workbook = new ExcelJS.Workbook();
const sheet = workbook.addWorksheet("数据");
sheet.addRow(["名称", "", "数量"]);
sheet.addRow(["苹果", "保留文本", 12]);
sheet.addRow([]);
sheet.addRow(["梨", null, { formula: "1+1", result: 2 }]);
workbook.addWorksheet("其他").addRow(["不应导入"]);
const data = await workbook.xlsx.writeBuffer();
const table = await importExcel(data as ArrayBuffer);
if (table.columns.map((col) => col.name).join(",") !== "名称,列 2,数量") throw new Error("应保留空表头并生成列名");
if (table.rows.length !== 3) throw new Error("应保留中间空行");
const [first, , last] = table.rows;
const quantityId = table.columns[2]?.id ?? "";
if (first?.cells[quantityId] !== "12" || last?.cells[quantityId] !== "2") throw new Error("应导入数值和公式的缓存结果");
let rejected = false;
try { worksheetToTable(new ExcelJS.Workbook().addWorksheet("空")); } catch { rejected = true; }
if (!rejected) throw new Error("空工作表应拒绝导入");
console.log("Excel 导入测试通过");
