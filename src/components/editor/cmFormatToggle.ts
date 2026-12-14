import type { EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { collectCodeLikeRanges, collectMathDecorations } from "./cmDecorations";
import { expandToLines } from "../../lib/listEdit";

export type InlineFormat = "bold" | "italic" | "highlight" | "underline" | "code" | "math";
const formats: Record<InlineFormat, { node: string; open: string; close: string; fallback: string }> = {
  bold: { node: "StrongEmphasis", open: "**", close: "**", fallback: "加粗文本" },
  italic: { node: "Emphasis", open: "*", close: "*", fallback: "斜体文本" },
  highlight: { node: "Highlight", open: "==", close: "==", fallback: "高亮文本" },
  // Markdown 无原生下划线，用行内 HTML <u>…</u>（解析器/预览均已支持）
  underline: { node: "", open: "<u>", close: "</u>", fallback: "下划线文本" },
  code: { node: "InlineCode", open: "`", close: "`", fallback: "code" },
  math: { node: "", open: "$", close: "$", fallback: "x" },
};

/** 在选区所在处查找已包裹的 <u>/<ins> 区间（供再次按快捷键时取消）。 */
function findUnderlineSpan(
  doc: string,
  from: number,
  to: number,
): { from: number; to: number; innerFrom: number; innerTo: number } | null {
  const pattern = /<(u|ins)>([\s\S]*?)<\/\1\s*>/gi;
  let match: RegExpExecArray | null;
  let best: { from: number; to: number; innerFrom: number; innerTo: number } | null = null;
  while ((match = pattern.exec(doc)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start > from || end < to) continue;
    const innerStart = start + (match[1] ?? "").length + 2;
    const innerEnd = end - ((match[1] ?? "").length + 3);
    if (best === null || end - start < best.to - best.from) {
      best = { from: start, to: end, innerFrom: innerStart, innerTo: innerEnd };
    }
  }
  return best;
}

/** 保留格式片段外侧的空白，避免产生不能渲染的 Markdown 标记。 */
function formattedFragment(text: string, open: string, close: string): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return match?.[2] ? `${match[1]}${open}${match[2]}${close}${match[3]}` : text;
}

/** 以单个事务切换行内格式，移除时仅影响选中的文字。 */
export function toggleInlineFormat(view: EditorView, format: InlineFormat): void {
  if (view.composing) return;
  const { from, to } = view.state.selection.main;
  const doc = view.state.doc.toString();
  const { node: nodeName, open, close, fallback } = formats[format];
  const tree = syntaxTree(view.state);
  let candidate: { from: number; to: number; innerFrom: number; innerTo: number } | null = null;
  if (from !== to && format === "underline") {
    candidate = findUnderlineSpan(doc, from, to);
  } else if (from !== to && format !== "math") {
    tree.iterate({ from, to, enter(ref) {
      if (ref.name !== nodeName || ref.from > from || ref.to < to) return;
      const first = ref.node.firstChild;
      const last = ref.node.lastChild;
      if (!first || !last || first === last || first.to > last.from) return;
      candidate = { from: ref.from, to: ref.to, innerFrom: first.to, innerTo: last.from };
    } });
  } else if (from !== to) {
    const excludedRanges = collectCodeLikeRanges(tree, 0, doc.length);
    const match = collectMathDecorations({ doc, excludedRanges }).find((spec) => spec.kind === "inline" && spec.from <= from && spec.to >= to);
    if (match) candidate = { from: match.from, to: match.to, innerFrom: match.from + 1, innerTo: match.to - 1 };
  }

  // TS 不追踪 tree.iterate 回调中的赋值，因此通过局部类型明确候选区间。
  const current = candidate as { from: number; to: number; innerFrom: number; innerTo: number } | null;
  if (current) {
    let selectedFrom = Math.max(from, current.innerFrom);
    let selectedTo = Math.min(to, current.innerTo);
    if (selectedFrom < selectedTo) {
      // 完整选中另一层格式的内容时，将该层标记一起移动，保留嵌套格式。
      let expanded = true;
      while (expanded) {
        expanded = false;
        tree.iterate({ from: current.innerFrom, to: current.innerTo, enter(ref) {
          if (ref.from < current.innerFrom || ref.to > current.innerTo || ref.from >= selectedFrom || ref.to <= selectedTo) return;
          if (!["StrongEmphasis", "Emphasis", "Highlight", "InlineCode"].includes(ref.name)) return;
          const first = ref.node.firstChild;
          const last = ref.node.lastChild;
          if (first && last && first.to === selectedFrom && last.from === selectedTo) {
            selectedFrom = ref.from;
            selectedTo = ref.to;
            expanded = true;
          }
        } });
      }
      // 不拆开其他格式的定界符，避免部分选区破坏嵌套 Markdown。
      let cutsNestedFormat = false;
      tree.iterate({ from: current.innerFrom, to: current.innerTo, enter(ref) {
        if (ref.from < current.innerFrom || ref.to > current.innerTo ||
            !["StrongEmphasis", "Emphasis", "Highlight", "InlineCode"].includes(ref.name)) return;
        if ((ref.from < selectedFrom && ref.to > selectedFrom) || (ref.from < selectedTo && ref.to > selectedTo)) cutsNestedFormat = true;
      } });
      if (cutsNestedFormat) return;
      const open = doc.slice(current.from, current.innerFrom);
      const close = doc.slice(current.innerTo, current.to);
      const left = formattedFragment(doc.slice(current.innerFrom, selectedFrom), open, close);
      const selected = doc.slice(selectedFrom, selectedTo);
      const right = formattedFragment(doc.slice(selectedTo, current.innerTo), open, close);
      const selectionStart = current.from + left.length + Math.max(0, from - selectedFrom);
      const selectionEnd = current.from + left.length + Math.min(selected.length, to - selectedFrom);
      view.dispatch({ changes: { from: current.from, to: current.to, insert: left + selected + right }, selection: { anchor: selectionStart, head: selectionEnd }, scrollIntoView: true });
      view.focus();
      return;
    }
  }
  const selected = doc.slice(from, to) || fallback;
  view.dispatch({ changes: { from, to, insert: open + selected + close }, selection: { anchor: from + open.length, head: from + open.length + selected.length }, scrollIntoView: true });
  view.focus();
}

/** 标题和引用作用于完整行，多行全部已有该格式时取消。 */
export function toggleLineFormat(view: EditorView, format: "heading" | "quote"): void {
  if (view.composing) return;
  const { from, to } = view.state.selection.main;
  const doc = view.state.doc.toString();
  const region = expandToLines(doc, from, to);
  const lines = doc.slice(region.start, region.end).split("\n");
  const pattern = format === "heading" ? /^([ \t]{0,3})(#{1,6}[ \t]+)/ : /^([ \t]{0,3})(>[ \t]?)/;
  const isTarget = (line: string) => format === "heading" ? /^ {0,3}##[ \t]+/.test(line) : /^ {0,3}>/.test(line);
  const nonempty = lines.filter((line) => line.trim() !== "");
  const remove = nonempty.length > 0 && nonempty.every(isTarget);
  const changes: { from: number; to: number; insert: string }[] = [];
  let pos = region.start;
  for (const line of lines) {
    if (line.trim() !== "" || lines.length === 1) {
      const match = pattern.exec(line);
      if (remove && match) changes.push({ from: pos + (match[1] ?? "").length, to: pos + match[0].length, insert: "" });
      else if (!remove && !(format === "quote" && match)) {
        const indent = match?.[1] ?? (/^[ \t]{0,3}/.exec(line)?.[0] ?? "");
        changes.push({ from: pos + indent.length, to: pos + (match?.[0].length ?? indent.length), insert: format === "heading" ? "## " : "> " });
      }
    }
    pos += line.length + 1;
  }
  if (changes.length === 0) return;
  const changeSet = view.state.changes(changes);
  const anchor = changeSet.mapPos(from, 1);
  view.dispatch({ changes: changeSet, selection: { anchor, head: from === to ? anchor : changeSet.mapPos(to, -1) }, scrollIntoView: true });
  view.focus();
}
