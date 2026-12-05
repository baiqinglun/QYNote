import { EditorSelection, Prec, type Extension, type Text } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { cmRichPreview } from "./cmRichPreview";

/** 跨隐藏块造成跳行时，落在相邻源码行；普通视觉行移动仍交给 CodeMirror。 */
export function adjacentLineAfterJump(doc: Text, head: number, destination: number, forward: boolean): number | null {
  const current = doc.lineAt(head);
  const target = doc.lineAt(destination);
  const delta = forward ? 1 : -1;
  if ((target.number - current.number) * delta <= 1) return null;
  const nextNumber = current.number + delta;
  if (nextNumber < 1 || nextNumber > doc.lines) return null;
  const next = doc.line(nextNumber);
  return next.from + Math.min(head - current.from, next.length);
}

function moveAcrossPreview(view: EditorView, forward: boolean, extend: boolean): boolean {
  if (view.composing || view.state.selection.ranges.length !== 1) return false;
  const selection = view.state.selection.main;
  const moved = view.moveVertically(selection, forward);
  const corrected = adjacentLineAfterJump(view.state.doc, selection.head, moved.head, forward);
  if (corrected === null) return false;
  let hasBlock = false;
  const from = Math.min(selection.head, moved.head);
  const to = Math.max(selection.head, moved.head);
  for (const field of [cmRichPreview]) {
    view.state.field(field).between(from, to, (_start, _end, decoration) => {
      if (decoration.spec.block) hasBlock = true;
    });
  }
  if (!hasBlock) return false;
  view.dispatch({ selection: extend ? EditorSelection.range(selection.anchor, corrected) : EditorSelection.cursor(corrected), scrollIntoView: true, userEvent: "select" });
  return true;
}

export const cmPreviewCursorNavigation: Extension = Prec.high(keymap.of([
  { key: "ArrowUp", run: (view) => moveAcrossPreview(view, false, false), shift: (view) => moveAcrossPreview(view, false, true) },
  { key: "ArrowDown", run: (view) => moveAcrossPreview(view, true, false), shift: (view) => moveAcrossPreview(view, true, true) },
]));
