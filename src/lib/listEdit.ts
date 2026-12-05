/**
 * 列表编辑纯函数层：选中行 ↔ 列表标识切换、列表行回车续写。
 * 无 DOM 依赖，供 NoteEditor 的工具栏按钮与 Enter 拦截调用。
 */

/** 列表类别 */
export type ListKind = "unordered" | "ordered";

/** 文本变换结果：新全文与恢复后的光标/选区 */
export interface ListEditResult {
  text: string;
  selStart: number;
  selEnd: number;
}

/** 列表续写结果：新全文与恢复后的光标 */
export interface ListContinuationResult {
  text: string;
  caret: number;
}

/** 行区间（start 含、end 不含） */
export interface ListRange {
  start: number;
  end: number;
}

/** 列表标识匹配结果 */
interface ListMarkerMatch {
  kind: ListKind;
  /** 标识主体（如 "-"、"12."） */
  marker: string;
  /** 标识主体 + 其后空白，到内容或行尾为止的总长度 */
  length: number;
  /** 有序列表的数字（无序为 null） */
  number: number | null;
}

/** 单行解析结果 */
interface ParsedLine {
  line: string;
  indent: string;
  /** 去除缩进后的行内容 */
  rest: string;
  /** 命中的列表标识（未命中为 null） */
  marker: ListMarkerMatch | null;
  /** 标识之后的内容（空项为 ""） */
  content: string;
}

/**
 * 匹配行首（已去缩进）列表标识：无序 `-`/`*`/`+`，有序 `数字.`。
 * 标识后需跟空白；标识后直接到行尾（空项）也算命中——`-abc` 这类无空白的不是列表。
 */
function matchListMarker(rest: string): ListMarkerMatch | null {
  const patterns: { kind: ListKind; re: RegExp }[] = [
    { kind: "unordered", re: /^[-*+][ \t]+|^[-*+][ \t]*$/ },
    { kind: "ordered", re: /^\d+\.[ \t]+|^\d+\.[ \t]*$/ },
  ];
  for (const pattern of patterns) {
    const matched = pattern.re.exec(rest);
    if (matched !== null) {
      return {
        kind: pattern.kind,
        marker: matched[0].trimEnd(),
        length: matched[0].length,
        number:
          pattern.kind === "ordered" ? Number.parseInt(matched[0], 10) : null,
      };
    }
  }
  return null;
}

/** 解析单行：缩进、列表标识与标识后内容 */
function parseLine(line: string): ParsedLine {
  const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
  const rest = line.slice(indent.length);
  const marker = matchListMarker(rest);
  return {
    line,
    indent,
    rest,
    marker,
    content: marker === null ? rest : rest.slice(marker.length),
  };
}

/**
 * 把光标/选区扩展到所在整行区间（跨行选中含首尾行）。
 * 选区末端恰好压在行首（选中了上一行的换行符）时，不把下一行纳入。
 */
export function expandToLines(text: string, start: number, end: number): ListRange {
  const from = Math.max(0, Math.min(start, text.length));
  let to = Math.max(from, Math.min(end, text.length));
  if (to > from && text[to - 1] === "\n") {
    to -= 1;
  }
  const lineStart = text.lastIndexOf("\n", from - 1) + 1;
  const newlineAt = text.indexOf("\n", to);
  const lineEnd = newlineAt === -1 ? text.length : newlineAt;
  return { start: lineStart, end: lineEnd };
}

/**
 * 选中行 ↔ 列表标识切换（Typora/VSCode 语义）：
 * - 光标/选区自动扩展到整行；无选中（纯光标）只处理光标所在行
 * - 所有非空行都已是该类列表 → 移除标识；否则 → 添加
 *   （无序统一 `- `，已带 `-`/`*`/`+` 或有序标识的行一并替换避免双标识；
 *     有序按行序从 1 开始重编号）
 * - 空行（trim 后为空）跳过：不加也不移除；保留行首既有缩进
 * - 返回新全文与恢复后的选区：有选区保持选中行范围（整块重选），
 *   纯光标随所在行增量平移（缩进内的光标原位不动）
 */
export function toggleList(
  text: string,
  selStart: number,
  selEnd: number,
  kind: ListKind,
): ListEditResult {
  const from = Math.max(0, Math.min(selStart, text.length));
  const to = Math.max(from, Math.min(selEnd, text.length));
  const region = expandToLines(text, from, to);
  const regionText = text.slice(region.start, region.end);
  const parsedLines = regionText.split("\n").map(parseLine);
  // 空行（trim 后为空）不参与判定与改写
  const actionable = parsedLines.filter((item) => item.line.trim() !== "");
  if (actionable.length === 0) {
    return { text, selStart: from, selEnd: to };
  }
  // 所有非空行都已是该类列表 → 移除；否则 → 添加/统一
  const isRemoving = actionable.every(
    (item) => item.marker !== null && item.marker.kind === kind,
  );

  let orderedIndex = 0;
  const nextLines = parsedLines.map((item) => {
    if (item.line.trim() === "") {
      return item.line; // 空行跳过：不加也不移除
    }
    if (isRemoving) {
      // 移除该类标识，保留缩进与内容（标识后的空白一并去除）
      return item.marker !== null ? item.indent + item.content : item.rest;
    }
    // 添加：已有其他列表标识的行一并替换，避免双标识
    const body = item.marker !== null ? item.content : item.rest;
    if (kind === "unordered") {
      return `${item.indent}- ${body}`;
    }
    orderedIndex += 1;
    return `${item.indent}${orderedIndex}. ${body}`;
  });
  const nextRegion = nextLines.join("\n");
  const nextText = text.slice(0, region.start) + nextRegion + text.slice(region.end);

  if (to > from) {
    // 有选区：保持选中行范围（整块重选）
    return {
      text: nextText,
      selStart: region.start,
      selEnd: region.start + nextRegion.length,
    };
  }
  // 纯光标：region 即光标所在单行（不含换行符），按该行增量平移光标
  const caretLine = parseLine(regionText);
  const offset = from - region.start;
  const nextOffset =
    offset < caretLine.indent.length
      ? offset
      : Math.max(
          0,
          Math.min(
            offset + (nextRegion.length - caretLine.line.length),
            nextRegion.length,
          ),
        );
  const caret = region.start + nextOffset;
  return { text: nextText, selStart: caret, selEnd: caret };
}

/**
 * 列表行回车续写（标准 markdown 编辑器语义）：
 * - 光标所在行匹配无序 `-`/`*`/`+` 或有序 `数字.`：
 *   - 空项（光标前只有标识，标识后无内容）→ 移除该行标识（该行清为空行，光标落其行尾，退出列表）
 *   - 其余 → 插入换行 + 续写标识（无序沿用该行符号；有序 = 当前数字 +1），
 *     光标至行尾的剩余文本随换行带走
 * - 光标停在行首缩进或标识主体之内 → 返回 null（走默认换行）
 * - 非列表行 → 返回 null（调用方走默认 Enter 行为，不 preventDefault）
 */
export function listContinuation(
  text: string,
  caret: number,
): ListContinuationResult | null {
  if (caret < 0 || caret > text.length) {
    return null;
  }
  const lineStart = text.lastIndexOf("\n", caret - 1) + 1;
  const newlineAt = text.indexOf("\n", caret);
  const lineEnd = newlineAt === -1 ? text.length : newlineAt;
  const parsed = parseLine(text.slice(lineStart, lineEnd));
  if (parsed.marker === null) {
    return null;
  }
  const marker = parsed.marker;
  const caretOffset = caret - lineStart;
  if (caretOffset < parsed.indent.length + marker.marker.length) {
    return null; // 光标在缩进或标识主体之内，不续写
  }
  const prefixLength = parsed.indent.length + marker.length;
  // 空项：光标前只有标识 → 移除标识，该行清为空行、光标落在其行尾（退出列表，
  // 与 Typora/VSCode 一致：回车由「清空标识行」吸收，不再额外插入换行以免多出空行）
  if (caretOffset >= prefixLength && parsed.content.trim() === "") {
    const nextText = text.slice(0, lineStart) + parsed.indent + text.slice(lineEnd);
    return { text: nextText, caret: lineStart + parsed.indent.length };
  }
  // 行中/行尾回车：换行 + 续写标识，光标至行尾的剩余文本随换行带走
  const before = parsed.line.slice(0, caretOffset);
  const after = parsed.line.slice(caretOffset);
  // 光标还压在原标识的空白上时，换行后残留的空白由新标识顶替
  const carried = caretOffset <= prefixLength ? after.replace(/^[ \t]+/, "") : after;
  const nextMarker =
    marker.kind === "unordered"
      ? `${marker.marker} `
      : `${(marker.number ?? 0) + 1}. `;
  const nextText =
    text.slice(0, lineStart) +
    before +
    "\n" +
    parsed.indent +
    nextMarker +
    carried +
    text.slice(lineEnd);
  const nextCaret =
    lineStart + before.length + 1 + parsed.indent.length + nextMarker.length;
  return { text: nextText, caret: nextCaret };
}

/**
 * 区域内每一非空行是否都是列表行（空行不参与判定，恒可跳过）。
 * 多行选区混有非列表行时返回 false，调用方走默认 Tab 行为（与 Typora 一致：
 * 缩进只对「整段都是列表」的选区生效，避免误改普通段落）。
 */
function allLinesAreListItems(lines: ParsedLine[]): boolean {
  return lines.every((item) => item.line.trim() === "" || item.marker !== null);
}

/** 区域内是否还有非空行（整段全空行时无缩进语义，返回 null 走默认） */
function hasActionableLine(lines: ParsedLine[]): boolean {
  return lines.some((item) => item.line.trim() !== "");
}

/**
 * 列表行缩进（三期 R10）：选中行 / 光标所在行行首加 2 空格。
 * - 多行选区逐行缩进（空行跳过）；要求区域内全部非空行都是列表行，
 *   否则返回 null 由调用方走默认行为（非列表行不吞 Tab）
 * - 选区保持选中行范围（整块重选）；纯光标随缩进量右移
 */
export function indentListLines(
  text: string,
  selStart: number,
  selEnd: number,
): ListEditResult | null {
  const from = Math.max(0, Math.min(selStart, text.length));
  const to = Math.max(from, Math.min(selEnd, text.length));
  const region = expandToLines(text, from, to);
  const regionText = text.slice(region.start, region.end);
  const parsedLines = regionText.split("\n").map(parseLine);
  if (!allLinesAreListItems(parsedLines) || !hasActionableLine(parsedLines)) {
    return null;
  }
  const nextRegion = parsedLines
    .map((item) => (item.line.trim() === "" ? item.line : `  ${item.line}`))
    .join("\n");
  const nextText = text.slice(0, region.start) + nextRegion + text.slice(region.end);
  if (to > from) {
    return {
      text: nextText,
      selStart: region.start,
      selEnd: region.start + nextRegion.length,
    };
  }
  // 纯光标：光标随行首插入的 2 空格整体右移
  return { text: nextText, selStart: from + 2, selEnd: from + 2 };
}

/**
 * 列表行反缩进（三期 R10）：选中行 / 光标所在行行首移除至多 2 空格。
 * - 要求区域内全部非空行都是列表行，否则返回 null 由调用方走默认行为
 * - 行首不足 2 空格时移除实际存在的空格数；纯光标随移除量左移（clamp 到行首）
 */
export function outdentListLines(
  text: string,
  selStart: number,
  selEnd: number,
): ListEditResult | null {
  const from = Math.max(0, Math.min(selStart, text.length));
  const to = Math.max(from, Math.min(selEnd, text.length));
  const region = expandToLines(text, from, to);
  const regionText = text.slice(region.start, region.end);
  const parsedLines = regionText.split("\n").map(parseLine);
  if (!allLinesAreListItems(parsedLines) || !hasActionableLine(parsedLines)) {
    return null;
  }
  const nextRegion = parsedLines
    .map((item) => {
      if (item.line.trim() === "") {
        return item.line;
      }
      // 只移除空格（至多 2 个），制表符不动
      let removed = 0;
      while (removed < 2 && item.indent[removed] === " ") {
        removed += 1;
      }
      return item.indent.slice(removed) + item.rest;
    })
    .join("\n");
  const nextText = text.slice(0, region.start) + nextRegion + text.slice(region.end);
  if (to > from) {
    return {
      text: nextText,
      selStart: region.start,
      selEnd: region.start + nextRegion.length,
    };
  }
  // 纯光标：随所在行的移除量左移，clamp 到行首
  const firstLine = parsedLines[0];
  const removedOnCaretLine = (() => {
    if (firstLine === undefined || firstLine.line.trim() === "") {
      return 0;
    }
    let removed = 0;
    while (removed < 2 && firstLine.indent[removed] === " ") {
      removed += 1;
    }
    return removed;
  })();
  const caretOffset = Math.max(0, from - region.start);
  const nextOffset = Math.max(0, caretOffset - removedOnCaretLine);
  return { text: nextText, selStart: region.start + nextOffset, selEnd: region.start + nextOffset };
}
