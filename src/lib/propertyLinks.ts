import { parseInlineLink, type InlineLink } from "./markdown";

// Match Markdown links first so their destinations are not treated as separate URLs.
const PROPERTY_LINK = /\[([^\]\n]+)\]\(([^\s)]+)(?:\s+"[^"]*")?\)|\.\/[a-f0-9-]{36}\.md\b|(?:\b[a-z][a-z0-9+.-]*:\/\/|\bmailto:)(?:[^\s<>"，。；！、()[\]]|\([^()\s]*\))+/gi;

export function splitPropertyLinks(value: string): (string | InlineLink)[] {
  const parts: (string | InlineLink)[] = [];
  let offset = 0;
  for (const match of value.matchAll(PROPERTY_LINK)) {
    const [raw, label, destination] = match;
    const href = destination ?? (raw === value.trim() ? raw : raw.replace(/[.,;!?]+$/, ""));
    const link = parseInlineLink(label ?? href, href);
    if (!link || (link.type === "link" && /^(?:file|resource):/i.test(link.href))) continue;

    if (offset < match.index) parts.push(value.slice(offset, match.index));
    parts.push(link);
    offset = match.index + (destination === undefined ? href.length : raw.length);
  }
  if (offset < value.length) parts.push(value.slice(offset));
  return parts;
}
