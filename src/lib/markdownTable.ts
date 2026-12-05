/** Markdown 表格的可编辑文本模型。单元格保留行内 Markdown 与转义。 */
export interface MarkdownTable { header: string[]; separators: string[]; rows: string[][] }

function splitRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !/(?:^|[^\\])(?:\\\\)*\\\|$/.test(value)) value = value.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let codeTicks = 0;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i] ?? "";
    if (char === "\\" && i + 1 < value.length) { current += char + value[++i]; continue; }
    if (char === "`") {
      let end = i;
      while (value[end] === "`") end += 1;
      const count = end - i;
      if (codeTicks === 0) codeTicks = count;
      else if (codeTicks === count) codeTicks = 0;
      current += value.slice(i, end);
      i = end - 1;
      continue;
    }
    if (char === "|" && codeTicks === 0) { cells.push(current.trim()); current = ""; }
    else current += char;
  }
  cells.push(current.trim());
  return cells;
}

export function parseEditableTable(source: string): MarkdownTable | null {
  const lines = source.split("\n");
  if (lines.length < 2) return null;
  const header = splitRow(lines[0] ?? "");
  const separators = splitRow(lines[1] ?? "");
  if (!separators.length || !separators.every((cell) => /^:?-{3,}:?$/.test(cell))) return null;
  const rows = lines.slice(2).map(splitRow);
  const columns = Math.max(header.length, separators.length, ...rows.map((row) => row.length));
  const pad = (row: string[], fallback = "") => Array.from({ length: columns }, (_, i) => row[i] ?? fallback);
  return { header: pad(header), separators: pad(separators, "---"), rows: rows.map((row) => pad(row)) };
}

/** 输入的竖线需转义；已有转义和行内代码中的竖线保留原样。 */
export function escapeTableCell(value: string): string {
  let out = "";
  let ticks = 0;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i] ?? "";
    if (char === "\\" && i + 1 < value.length) { out += char + value[++i]; continue; }
    if (char === "`") {
      let end = i;
      while (value[end] === "`") end += 1;
      const count = end - i;
      if (ticks === 0) ticks = count; else if (ticks === count) ticks = 0;
      out += value.slice(i, end); i = end - 1; continue;
    }
    out += char === "|" && ticks === 0 ? "\\|" : char === "\n" || char === "\r" ? " " : char;
  }
  return out;
}

export function serializeEditableTable(table: MarkdownTable): string {
  const row = (cells: string[]) => `| ${cells.map(escapeTableCell).join(" | ")} |`;
  return [row(table.header), row(table.separators), ...table.rows.map(row)].join("\n");
}

/** 行号为数据行索引，表头不可移动或删除。 */
export function moveTableRow(table: MarkdownTable, from: number, to: number): MarkdownTable {
  if (from < 0 || to < 0 || from >= table.rows.length || to >= table.rows.length || from === to) return table;
  const rows = table.rows.slice();
  const [row] = rows.splice(from, 1);
  if (!row) return table;
  rows.splice(to, 0, row);
  return { ...table, rows };
}

export function insertTableRow(table: MarkdownTable, index: number): MarkdownTable {
  const rows = table.rows.slice();
  rows.splice(Math.max(0, Math.min(index, rows.length)), 0, Array(table.header.length).fill(""));
  return { ...table, rows };
}

export function deleteTableRow(table: MarkdownTable, index: number): MarkdownTable {
  if (index < 0 || index >= table.rows.length) return table;
  return { ...table, rows: table.rows.filter((_, row) => row !== index) };
}

export function appendTableColumn(table: MarkdownTable): MarkdownTable {
  return { header: [...table.header, ""], separators: [...table.separators, "---"], rows: table.rows.map((row) => [...row, ""]) };
}

export function setTableCell(table: MarkdownTable, row: number, col: number, value: string): MarkdownTable {
  const previous = row === -1 ? table.header : table.rows[row];
  if (!previous || col < 0 || col >= previous.length || previous[col] === value) return table;
  const updated = [...previous];
  updated[col] = value;
  if (row === -1) return { ...table, header: updated };
  const rows = table.rows.slice();
  rows[row] = updated;
  return { ...table, rows };
}
