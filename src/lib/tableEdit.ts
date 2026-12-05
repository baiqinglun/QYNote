/**
 * 表格编辑纯函数层（三期 R11）：表格行回车续写骨架 / 空行退出、插入表格模板。
 * 无 DOM 依赖，供 cmListCommands 的 Enter 命令与 NoteEditor 工具栏按钮调用。
 */

/** 表格续写结果：新全文与恢复后的光标 */
export interface TableContinuationResult {
  text: string;
  caret: number;
}

/** 表格行：`|` 包裹且中间至少有一个字符（`^\s*\|.+\|\s*$`） */
function matchTableRow(line: string): boolean {
  return /^\s*\|.+\|\s*$/.test(line);
}

/** 单元格切分：去掉首尾 `|` 后按 `|` 切（`| a | b |` → [" a ", " b "]） */
function splitTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|") || trimmed.length < 2) {
    return null;
  }
  return trimmed.slice(1, -1).split("|");
}

/** 分隔行：表格行且每个单元格都是 `---` / `:---:` 形态（至少一列） */
function matchTableSeparatorRow(line: string): boolean {
  const cells = splitTableCells(line);
  if (cells === null || cells.length === 0) {
    return false;
  }
  return cells.every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/**
 * 光标所在行是否处于表格块（三期 R11）：光标本身在 `|---|` 分隔行 → 在表格
 * （分隔行存在即表格）；否则自上一行向上逐行检查——上一行同为表格行则继续
 * 向上，途中遇到分隔行即在表格块内（等价于「上方存在表头+分隔」或
 * 「上一行同为表格行」两条判定的合并）；遇到空行或非表格行则不在。
 */
function isInTableBlock(lines: string[], lineIndex: number): boolean {
  const current = lines[lineIndex];
  if (current !== undefined && matchTableSeparatorRow(current)) {
    return true;
  }
  for (let i = lineIndex - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === undefined) {
      return false;
    }
    if (matchTableSeparatorRow(line)) {
      return true;
    }
    if (matchTableRow(line)) {
      continue;
    }
    return false;
  }
  return false;
}

/** 按列数生成空骨架行：2 列 → `|  |  |`（每格 2 空格） */
function buildEmptyRow(columns: number): string {
  return `|${"  |".repeat(columns)}`;
}

/**
 * 表格行回车续写（三期 R11，与列表续写对称）：
 * - 光标所在行是表格行且处于表格块：
 *   - 该行所有单元格为空（如 `|  |  |`）→ 移除该行（保留行首缩进），光标落
 *     该行行尾——退出表格，与列表空项退出同语义（回车被「清空表格行」吸收）
 *   - 其余 → 在该行之后插入换行 + 同列数空骨架行，光标落骨架首格内
 *     （列数取当前行的单元格数；光标至行尾的剩余文本留在当前行不带走）
 * - 非表格行 / 不在表格块 / IME 之外的越界 caret → 返回 null（调用方走默认换行）
 */
export function tableRowContinuation(
  text: string,
  caret: number,
): TableContinuationResult | null {
  if (caret < 0 || caret > text.length) {
    return null;
  }
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const newlineAt = text.indexOf("\n", caret);
  const lineEnd = newlineAt === -1 ? text.length : newlineAt;
  const line = text.slice(lineStart, lineEnd);
  if (!matchTableRow(line)) {
    return null;
  }
  // 行号 = 前缀里的换行数（lineStart 即前缀结束处，prefix 为空说明在第 0 行）
  const lines = text.split("\n");
  const lineIndex = text.slice(0, lineStart).split("\n").length - 1;
  if (!isInTableBlock(lines, lineIndex)) {
    return null;
  }

  const cells = splitTableCells(line);
  if (cells === null || cells.length <= 0) {
    return null;
  }
  const columns = cells.length;
  const rowEmpty = cells.every((cell) => cell.trim() === "");
  if (rowEmpty) {
    // 退出表格：移除该行内容（保留缩进），光标落其行尾（即清空后的行尾）
    const indent = /^\s*/.exec(line)?.[0] ?? "";
    const nextText = text.slice(0, lineStart) + indent + text.slice(lineEnd);
    return { text: nextText, caret: lineStart + indent.length };
  }

  // 续骨架：当前行保持不动，其后插入换行 + 空骨架；光标落骨架首格（第 2 个字符后）
  const skeleton = buildEmptyRow(columns);
  const nextText =
    text.slice(0, lineEnd) + "\n" + skeleton + text.slice(lineEnd);
  const skeletonStart = lineEnd + 1;
  return { text: nextText, caret: skeletonStart + 2 };
}

/** 工具栏「插入表格」模板：三列表头 + 分隔行 + 空行（含收尾换行的空行） */
export const TABLE_INSERT_TEMPLATE = "| 列1 | 列2 | 列3 |\n| --- | --- | --- |\n\n";
