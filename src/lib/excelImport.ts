import { createTableId, type TableDocument } from "./tableDoc";
import type { Worksheet } from "exceljs";

/** Convert the first row to column names and preserve cell text in the remaining rows. */
export function worksheetToTable(sheet: Worksheet): TableDocument {
  let lastRow = 0;
  let lastColumn = 0;
  sheet.eachRow((row, rowNumber) => {
    row.eachCell((cell, columnNumber) => {
      if (cell.value !== null && cell.value !== undefined) {
        lastRow = Math.max(lastRow, rowNumber);
        lastColumn = Math.max(lastColumn, columnNumber);
      }
    });
  });
  if (!lastColumn) throw new Error("工作表为空，无法导入。");
  if (lastRow * lastColumn > 200000) throw new Error("工作表过大，请将数据缩减至 20 万个单元格以内。");
  const columns = Array.from({ length: lastColumn }, (_, index) => ({
    id: createTableId("col"),
    name: sheet.getRow(1).getCell(index + 1).text.trim() || `列 ${index + 1}`,
    type: "text" as const,
    width: 210,
  }));
  const rows = Array.from({ length: Math.max(0, lastRow - 1) }, (_, index) => {
    const row = sheet.getRow(index + 2);
    return {
      id: createTableId("row"),
      cells: Object.fromEntries(columns.map((column, colIndex) => [column.id, row.getCell(colIndex + 1).text])),
    };
  });
  return { version: 1, columns, rows };
}

export async function importExcel(buffer: ArrayBuffer): Promise<TableDocument> {
  const ExcelJS = (await import("exceljs")).default;
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error("文件中没有工作表。");
  return worksheetToTable(sheet);
}
