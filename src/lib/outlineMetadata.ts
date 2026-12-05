/** Metadata stays on the node line so tree operations move it with the node. */
export interface OutlineMetadata { icon: string; note: string }
const SUFFIX = /\s*<!-- qynote-node:([A-Za-z0-9%._~!()*'\-]+) -->\s*$/;
export function readOutlineMetadata(line: string): OutlineMetadata {
  const match = SUFFIX.exec(line);
  if (match?.[1]) try {
    const value: unknown = JSON.parse(decodeURIComponent(match[1]));
    if (value && typeof value === "object") {
      const data = value as Record<string, unknown>;
      return { icon: typeof data.icon === "string" ? data.icon : "", note: typeof data.note === "string" ? data.note : "" };
    }
  } catch { /* Preserve malformed comments as ordinary text. */ }
  return { icon: "", note: "" };
}
export function stripOutlineMetadata(line: string): string {
  const match = SUFFIX.exec(line);
  if (!match) return line;
  try { JSON.parse(decodeURIComponent(match[1] ?? "")); return line.slice(0, match.index); } catch { return line; }
}
export function writeOutlineMetadata(line: string, metadata: OutlineMetadata): string {
  const base = stripOutlineMetadata(line);
  return metadata.icon || metadata.note ? `${base} <!-- qynote-node:${encodeURIComponent(JSON.stringify(metadata))} -->` : base;
}
