export type DocumentTab = { kind: "note" | "canvas" | "flowchart" | "sketch" | "drawio"; id: string };
export const WORKSPACE_TAB = "workspace";
export const documentTabKey = (tab: DocumentTab): string => `${tab.kind}:${tab.id}`;

export function openDocumentTab(tabs: readonly DocumentTab[], tab: DocumentTab): DocumentTab[] {
  return tabs.some((item) => documentTabKey(item) === documentTabKey(tab)) ? [...tabs] : [...tabs, tab];
}

export function closeDocumentTab(tabs: readonly DocumentTab[], active: string, key: string): { tabs: DocumentTab[]; active: string } {
  const index = tabs.findIndex((tab) => documentTabKey(tab) === key);
  if (index < 0) return { tabs: [...tabs], active };
  const next = tabs.filter((_, i) => i !== index);
  if (active !== key) return { tabs: next, active };
  const neighbor = next[Math.max(0, index - 1)];
  return { tabs: next, active: neighbor ? documentTabKey(neighbor) : WORKSPACE_TAB };
}

export function closeDocumentTabs(tabs: readonly DocumentTab[], active: string, keys: readonly string[]): { tabs: DocumentTab[]; active: string } {
  const closing = new Set(keys);
  const next = tabs.filter((tab) => !closing.has(documentTabKey(tab)));
  if (!closing.has(active)) return { tabs: next, active };
  const index = tabs.findIndex((tab) => documentTabKey(tab) === active);
  const neighbor = tabs.slice(0, index).reverse().find((tab) => !closing.has(documentTabKey(tab)))
    ?? tabs.slice(index + 1).find((tab) => !closing.has(documentTabKey(tab)));
  return { tabs: next, active: neighbor ? documentTabKey(neighbor) : WORKSPACE_TAB };
}
