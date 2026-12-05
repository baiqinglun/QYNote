import { ChangeSet, EditorState } from "@codemirror/state";
import { collectFootnotes } from "../../lib/footnotes";

/** 删除最后一次引用时清理定义，并确保脚注定义位于文末。 */
export const cmFootnoteFooter = EditorState.transactionFilter.of((transaction) => {
  if (!transaction.docChanged || (!transaction.isUserEvent("input") && !transaction.isUserEvent("delete"))) return transaction;
  const previous = collectFootnotes(transaction.startState.doc.toString());
  const next = collectFootnotes(transaction.newDoc.toString());
  const surviving = new Set(next.references.map((ref) => ref.id));
  const removed = new Set<string>();
  transaction.changes.iterChangedRanges((from, to) => {
    for (const ref of previous.references) {
      const intersects = from < ref.to && to > ref.from;
      const fullyRemoved = from <= ref.from && to >= ref.to;
      if (intersects && (transaction.isUserEvent("delete") || fullyRemoved) && !surviving.has(ref.id)) removed.add(ref.id);
    }
  });
  const cleanup = next.definitions.filter((item) => removed.has(item.id)).map((item) => ({ from: item.from, to: item.to, insert: "" }));
  const cleanupSet = ChangeSet.of(cleanup, transaction.newDoc.length);
  const cleanedDoc = cleanupSet.apply(transaction.newDoc);
  const selection = transaction.newSelection.map(cleanupSet);
  const text = cleanedDoc.toString();
  const definitions = collectFootnotes(text).definitions;
  const result = [transaction, ...(cleanup.length ? [{ changes: cleanupSet, sequential: true as const }] : [])];
  if (definitions.length === 0) return result;
  if (selection.ranges.some((range) => definitions.some((item) => range.from < item.to && range.to >= item.from))) return result;
  const displaced = definitions.some((item, index) => {
    const end = definitions[index + 1]?.from ?? text.length;
    return text.slice(item.to, end).trim() !== "";
  });
  if (!displaced) return result;

  const pieces = definitions.map((item) => text.slice(item.from, item.to).replace(/\r?\n$/, ""));
  const body = definitions.reduceRight((current, item) => current.slice(0, item.from) + current.slice(item.to), text);
  const separator = body === "" || body.endsWith("\n\n") ? "" : body.endsWith("\n") ? "\n" : "\n\n";
  const changes = definitions.map((item) => ({ from: item.from, to: item.to, insert: "" }));
  changes.push({ from: text.length, to: text.length, insert: `${separator}${pieces.join("\n")}\n` });
  return [...result, { changes, sequential: true }];
});
