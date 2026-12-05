import { ensureSyntaxTree } from "@codemirror/language";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EditorState, StateField, type Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { parseEditableTable, serializeEditableTable, type MarkdownTable } from "../../lib/markdownTable";
import { blockSpacing } from "./cmBlockSpacing";
import { InlineMarkdownTable } from "./InlineMarkdownTable";

interface TableHandle { source: string; from: number }

class TableWidget extends WidgetType {
  private root?: Root;
  private handle?: TableHandle;
  constructor(readonly source: string, readonly from: number, readonly footnoteSource: string, readonly gap: string) { super(); }

  eq(other: TableWidget): boolean { return this.source === other.source && this.from === other.from && this.footnoteSource === other.footnoteSource && this.gap === other.gap; }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement("div");
    wrapper.className = "cm-md-table-preview";
    if (this.gap) wrapper.style.paddingTop = this.gap;
    wrapper.setAttribute("contenteditable", "false");
    this.root = createRoot(wrapper);
    this.handle = { source: this.source, from: this.from };
    this.render(view);
    return wrapper;
  }

  updateDOM(dom: HTMLElement, view: EditorView, previous: TableWidget): boolean {
    if (!previous.root || !previous.handle) return false;
    this.root = previous.root;
    this.handle = previous.handle;
    previous.root = undefined;
    previous.handle = undefined;
    this.handle.from = this.from;
    this.handle.source = this.source;
    dom.style.paddingTop = this.gap;
    this.render(view);
    return true;
  }

  private render(view: EditorView): void {
    const handle = this.handle;
    if (!handle) return;
    const mutate = (change: (table: MarkdownTable) => MarkdownTable, event = "input") => {
      if (view.state.sliceDoc(handle.from, handle.from + handle.source.length) !== handle.source) return false;
      const table = parseEditableTable(handle.source);
      if (!table) return false;
      const updated = change(table);
      if (updated === table) return true;
      const next = serializeEditableTable(updated);
      if (next === handle.source) return true;
      const oldLength = handle.source.length;
      handle.source = next;
      view.dispatch({ changes: { from: handle.from, to: handle.from + oldLength, insert: next }, userEvent: event });
      return true;
    };
    this.root?.render(createElement(InlineMarkdownTable, { source: this.source, footnoteSource: this.footnoteSource, mutate }));
  }

  ignoreEvent(): boolean { return true; }
  destroy(): void { this.root?.unmount(); this.root = undefined; this.handle = undefined; }
}

export function tablePreviewDecorations(state: EditorState): DecorationSet {
  const tree = ensureSyntaxTree(state, state.doc.length, 100);
  if (!tree) return Decoration.none;
  if (cachedDoc !== state.doc || cachedTree !== tree) {
    cachedDoc = state.doc;
    cachedTree = tree;
    cachedTables = [];
    tree.iterate({ enter(node) {
      if (node.name !== "Table") return;
      const from = state.doc.lineAt(node.from).from;
      const to = state.doc.lineAt(node.to).to;
      const source = state.sliceDoc(from, to);
      if (parseEditableTable(source)) cachedTables.push({ from, to, source });
      return false;
    } });
  }
  const decorations: ReturnType<Decoration["range"]>[] = [];
  const footnoteSource = state.doc.toString();
  const spacing = blockSpacing(state.doc, tree);
  for (const { from, to, source } of cachedTables) {
    decorations.push(Decoration.replace({ widget: new TableWidget(source, from, source.includes("[^") ? footnoteSource : "", spacing.beforeBlocks.get(from) ?? ""), block: true }).range(from, to));
  }
  return Decoration.set(decorations, true);
}

let cachedDoc: Text | undefined;
let cachedTree: Tree | undefined;
let cachedTables: Array<{ from: number; to: number; source: string }> = [];

export const cmTablePreview = StateField.define<DecorationSet>({
  create: tablePreviewDecorations,
  update(value, transaction) {
    return transaction.docChanged || transaction.selection ? tablePreviewDecorations(transaction.state) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** 方向键跨过整个表格，单元格通过表格控件编辑。 */
export const cmTableAtomicRanges = EditorView.atomicRanges.of((view) => view.state.field(cmTablePreview));
