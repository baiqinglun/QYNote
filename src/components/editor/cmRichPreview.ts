import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, Facet, StateField, type Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { parseMarkdownBlocks } from "../../lib/markdown";
import { MarkdownPreview } from "../MarkdownPreview";
import { MathFormula } from "../MathFormula";
import { collectCodeLikeRanges, collectMathDecorations, type OffsetRange } from "./cmDecorations";
import { blockSpacing } from "./cmBlockSpacing";
import type { NoteSummary, ResourceItem } from "../../lib/types";

export interface RichNavigation {
  notesById: Map<string, NoteSummary>;
  resourcesById?: Map<string, ResourceItem>;
  onNavigateNote: (id: string) => void;
  onNavigateResource?: (id: string) => void;
}
export const richNavigation = Facet.define<() => RichNavigation, (() => RichNavigation) | null>({ combine: (values) => values[0] ?? null });

type PreviewKind = "callout" | "blockquote" | "code" | "inline-math" | "block-math";

class RichPreviewWidget extends WidgetType {
  private root?: Root;
  constructor(readonly kind: PreviewKind, readonly source: string, readonly from: number, readonly footnoteSource: string, readonly gap: string) { super(); }
  eq(other: RichPreviewWidget): boolean { return this.kind === other.kind && this.source === other.source && this.from === other.from && this.footnoteSource === other.footnoteSource && this.gap === other.gap; }
  toDOM(view: EditorView): HTMLElement {
    const element = document.createElement(this.kind === "inline-math" ? "span" : "div");
    element.className = `cm-rich-preview cm-rich-preview--${this.kind}`;
    if (this.gap) element.style.paddingTop = this.gap;
    element.title = "点击编辑源码";
    element.addEventListener("mousedown", (event) => {
      if (event.target instanceof Element && event.target.closest('button, [role="button"]')) {
        event.stopPropagation();
        return;
      }
      if (event instanceof MouseEvent && (event.ctrlKey || event.metaKey) && event.target instanceof Element && event.target.closest("a")) {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      view.dispatch({ selection: { anchor: this.from }, scrollIntoView: true });
      view.focus();
    });
    this.root = createRoot(element);
    if (this.kind === "callout" || this.kind === "blockquote" || this.kind === "code") {
      const navigation = view.state.facet(richNavigation)?.();
      this.root.render(createElement(MarkdownPreview, { content: this.source, footnoteSource: this.footnoteSource, notesById: navigation?.notesById ?? new Map(), onNavigateNote: navigation?.onNavigateNote ?? (() => {}), resourcesById: navigation?.resourcesById, onNavigateResource: navigation?.onNavigateResource }));
    } else {
      const delimiter = this.kind === "inline-math" ? 1 : 2;
      this.root.render(createElement(MathFormula, { tex: this.source.trim().slice(delimiter, -delimiter).trim(), display: this.kind === "block-math" }));
    }
    return element;
  }
  ignoreEvent(): boolean { return false; }
  destroy(): void { this.root?.unmount(); this.root = undefined; }
}

export function richPreviewDecorations(state: EditorState): DecorationSet {
  const tree = ensureSyntaxTree(state, state.doc.length, 100);
  if (!tree) return Decoration.none;
  if (cachedDoc !== state.doc || cachedTree !== tree) {
    cachedDoc = state.doc;
    cachedTree = tree;
    cachedCandidates = collectCandidates(state, tree);
  }
  const decorations: ReturnType<Decoration["range"]>[] = [];
  const footnoteSource = state.doc.toString();
  const spacing = blockSpacing(state.doc, tree);
  for (const candidate of cachedCandidates) {
    const selected = state.selection.ranges.some((range) => range.from <= candidate.activeTo && range.to >= candidate.activeFrom);
    if (!selected) decorations.push(Decoration.replace({ widget: new RichPreviewWidget(candidate.kind, candidate.source, candidate.from, candidate.source.includes("[^") ? footnoteSource : "", candidate.kind === "inline-math" ? "" : spacing.beforeBlocks.get(candidate.from) ?? ""), block: candidate.kind !== "inline-math" }).range(candidate.from, candidate.to));
  }
  return Decoration.set(decorations, true);
}

interface PreviewCandidate { kind: PreviewKind; source: string; from: number; to: number; activeFrom: number; activeTo: number }
let cachedDoc: Text | undefined;
let cachedTree: Tree | undefined;
let cachedCandidates: PreviewCandidate[] = [];

function collectCandidates(state: EditorState, tree: Tree): PreviewCandidate[] {
  const excluded: OffsetRange[] = collectCodeLikeRanges(tree, 0, state.doc.length);
  const candidates: PreviewCandidate[] = [];
  tree.iterate({ enter(node) {
    if (node.name === "Table") {
      excluded.push({ from: node.from, to: node.to });
      return false;
    }
    if (node.name !== "Blockquote" && node.name !== "FencedCode") return;
    const from = state.doc.lineAt(node.from).from;
    const to = state.doc.lineAt(node.to).to;
    const source = state.sliceDoc(from, to);
    const block = parseMarkdownBlocks(source)[0];
    if (!block || (block.type !== "callout" && block.type !== "blockquote" && block.type !== "code" && block.type !== "mermaid")) return;
    excluded.push({ from, to });
    const kind = block.type === "callout" ? "callout" : block.type === "blockquote" ? "blockquote" : "code";
    candidates.push({ kind, source, from, to, activeFrom: from, activeTo: to });
    return false;
  } });
  for (const spec of collectMathDecorations({ doc: state.doc.toString(), excludedRanges: excluded })) {
    const firstLine = state.doc.lineAt(spec.from);
    const lastLine = state.doc.lineAt(spec.to);
    const source = state.sliceDoc(spec.from, spec.to);
    const kind = spec.kind === "inline" ? "inline-math" : "block-math";
    candidates.push({ kind, source, from: spec.from, to: spec.to, activeFrom: firstLine.from, activeTo: lastLine.to });
  }
  return candidates;
}

export const cmRichPreview = StateField.define<DecorationSet>({
  create: richPreviewDecorations,
  update(value, transaction) {
    return transaction.docChanged || transaction.selection ? richPreviewDecorations(transaction.state) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});
