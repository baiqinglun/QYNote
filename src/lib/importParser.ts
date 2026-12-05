import { normalizeTags } from "./format";
import type { NoteKind } from "./types";

export type ImportKindMode = "card" | "long" | "auto";
export type PasteSplitMode = "divider" | "heading" | "single";

export interface DraftImportItem {
  key: string;
  title: string;
  kind: NoteKind;
  content: string;
  tags: string[];
  sourceLabel: string;
  selected: boolean;
}

export interface ParsedFrontmatter {
  title?: string;
  kind?: NoteKind;
  tags: string[];
  body: string;
}

const MAX_TEXT_IMPORT_BYTES = 10 * 1024 * 1024;
const AUTO_CARD_CHAR_LIMIT = 500;

let nextDraftSeq = 1;

function createDraftKey(): string {
  const key = `import-${Date.now()}-${nextDraftSeq}`;
  nextDraftSeq += 1;
  return key;
}

function stripBomAndNormalize(text: string): string {
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  return withoutBom.replace(/\r\n/g, "\n");
}

function unquoteYaml(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseKindValue(raw: string): NoteKind | undefined {
  const normalized = unquoteYaml(raw).toLowerCase();
  if (normalized === "card" || normalized === "卡片") {
    return "card";
  }
  if (normalized === "long" || normalized === "长笔记" || normalized === "note") {
    return "long";
  }
  return undefined;
}

function parseInlineTagList(raw: string): string[] {
  const trimmed = raw.trim();
  const inner =
    trimmed.startsWith("[") && trimmed.endsWith("]")
      ? trimmed.slice(1, -1)
      : trimmed;
  return normalizeTags(
    inner.split(/[,，]/).map((part) => unquoteYaml(part)),
  );
}

/** 解析文本开头的 YAML Frontmatter（支持 title / kind / tags）。 */
export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const normalized = stripBomAndNormalize(raw);
  if (!normalized.startsWith("---\n")) {
    return { tags: [], body: normalized };
  }
  const endMarker = normalized.indexOf("\n---", 4);
  if (endMarker === -1) {
    return { tags: [], body: normalized };
  }

  const afterEnd = endMarker + 4;
  const restChar = normalized[afterEnd];
  if (restChar !== undefined && restChar !== "\n") {
    return { tags: [], body: normalized };
  }

  const headerLines = normalized.slice(4, endMarker).split("\n");
  const body = normalized.slice(afterEnd).replace(/^\n+/, "");

  let title: string | undefined;
  let kind: NoteKind | undefined;
  const tags: string[] = [];
  let readingTagsList = false;

  for (const line of headerLines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    if (readingTagsList && trimmed.startsWith("-")) {
      const item = unquoteYaml(trimmed.slice(1));
      if (item !== "") {
        tags.push(item);
      }
      continue;
    }
    readingTagsList = false;

    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) {
      continue;
    }
    const key = line.slice(0, colonIndex).trim().toLowerCase();
    const rawValue = line.slice(colonIndex + 1).trim();

    if (key === "title") {
      const parsedTitle = unquoteYaml(rawValue);
      if (parsedTitle !== "") {
        title = parsedTitle;
      }
    } else if (key === "kind" || key === "type") {
      kind = parseKindValue(rawValue);
    } else if (key === "tags" || key === "tag") {
      if (rawValue === "") {
        readingTagsList = true;
      } else {
        tags.push(...parseInlineTagList(rawValue));
      }
    }
  }

  return {
    title,
    kind,
    tags: normalizeTags(tags),
    body,
  };
}

/** 按模式决定目标类型：固定模式优先，智能模式看 Frontmatter 或篇幅（<= 500 字为卡片）。 */
export function resolveNoteKind(
  mode: ImportKindMode,
  explicitKind: NoteKind | undefined,
  body: string,
): NoteKind {
  if (mode === "card") {
    return "card";
  }
  if (mode === "long") {
    return "long";
  }
  if (explicitKind) {
    return explicitKind;
  }
  const compactLength = body.replace(/\s+/g, "").length;
  return compactLength <= AUTO_CARD_CHAR_LIMIT ? "card" : "long";
}

function stripFileExtension(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) {
    return base.trim();
  }
  return base.slice(0, dot).trim();
}

/** 推导标题：Frontmatter title -> 首个一级标题 -> 文件名 -> 首行截断 -> 默认标题。 */
export function deriveTitle(
  explicitTitle: string | undefined,
  body: string,
  fallbackFileName: string | undefined,
  kind: NoteKind,
): string {
  if (explicitTitle && explicitTitle.trim() !== "") {
    return explicitTitle.trim();
  }

  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") {
      continue;
    }
    const h1Match = /^#\s+(.+)$/.exec(trimmed);
    if (h1Match && h1Match[1]) {
      return h1Match[1].trim();
    }
    break;
  }

  if (fallbackFileName) {
    const fromName = stripFileExtension(fallbackFileName);
    if (fromName !== "") {
      return fromName;
    }
  }

  for (const line of body.split("\n")) {
    const cleaned = line
      .trim()
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+>\s]+/, "")
      .trim();
    if (cleaned !== "") {
      return cleaned.length > 40 ? `${cleaned.slice(0, 40)}…` : cleaned;
    }
  }

  return kind === "card" ? "未命名卡片" : "未命名长笔记";
}

function parseJsonNoteObject(
  rawItem: unknown,
  mode: ImportKindMode,
  sourceLabel: string,
): DraftImportItem | null {
  if (typeof rawItem !== "object" || rawItem === null) {
    return null;
  }
  const record = rawItem as Record<string, unknown>;
  const content = typeof record.content === "string" ? stripBomAndNormalize(record.content) : "";
  const rawTitle = typeof record.title === "string" ? record.title.trim() : undefined;
  const rawKind = typeof record.kind === "string" ? parseKindValue(record.kind) : undefined;
  const tags: string[] = [];
  if (Array.isArray(record.tags)) {
    for (const entry of record.tags) {
      if (typeof entry === "string") {
        tags.push(entry);
      }
    }
  }

  const kind = resolveNoteKind(mode, rawKind, content);
  const title = deriveTitle(rawTitle, content, undefined, kind);
  if (title === "" && content.trim() === "") {
    return null;
  }

  return {
    key: createDraftKey(),
    title,
    kind,
    content,
    tags: normalizeTags(tags),
    sourceLabel,
    selected: true,
  };
}

/** 解析导入文件（支持 .md / .markdown / .txt / .json）。 */
export async function parseImportFile(
  file: File,
  mode: ImportKindMode,
): Promise<{ items: DraftImportItem[]; warnings: string[] }> {
  if (file.size > MAX_TEXT_IMPORT_BYTES) {
    return {
      items: [],
      warnings: [`「${file.name}」超过 10 MB 文本导入上限，已跳过`],
    };
  }

  const lowerName = file.name.toLowerCase();
  const isJson = lowerName.endsWith(".json");
  const isText =
    isJson ||
    lowerName.endsWith(".md") ||
    lowerName.endsWith(".markdown") ||
    lowerName.endsWith(".txt") ||
    file.type.startsWith("text/");

  if (!isText) {
    return {
      items: [],
      warnings: [`「${file.name}」不是支持的 .md / .txt / .json 笔记格式（二进制文件请放入资料库）`],
    };
  }

  const rawText = await file.text();
  if (isJson) {
    try {
      const parsed: unknown = JSON.parse(stripBomAndNormalize(rawText));
      const rawList = Array.isArray(parsed)
        ? parsed
        : typeof parsed === "object" &&
            parsed !== null &&
            "notes" in parsed &&
            Array.isArray((parsed as { notes: unknown }).notes)
          ? (parsed as { notes: unknown[] }).notes
          : null;

      if (!rawList) {
        return {
          items: [],
          warnings: [`「${file.name}」JSON 结构须为数组或 { "notes": [...] }`],
        };
      }

      const items: DraftImportItem[] = [];
      for (let i = 0; i < rawList.length; i += 1) {
        const draft = parseJsonNoteObject(rawList[i], mode, `${file.name} #${i + 1}`);
        if (draft) {
          items.push(draft);
        }
      }
      if (items.length === 0) {
        return {
          items: [],
          warnings: [`「${file.name}」中没有解析到有效笔记条目`],
        };
      }
      return { items, warnings: [] };
    } catch {
      return {
        items: [],
        warnings: [`「${file.name}」JSON 解析失败`],
      };
    }
  }

  const frontmatter = parseFrontmatter(rawText);
  const kind = resolveNoteKind(mode, frontmatter.kind, frontmatter.body);
  const title = deriveTitle(frontmatter.title, frontmatter.body, file.name, kind);

  return {
    items: [
      {
        key: createDraftKey(),
        title,
        kind,
        content: frontmatter.body,
        tags: frontmatter.tags,
        sourceLabel: file.name,
        selected: true,
      },
    ],
    warnings: [],
  };
}

/** 按指定分隔规则将粘贴的长文本拆分为多条待导入笔记/卡片。 */
export function parsePastedText(
  rawText: string,
  splitMode: PasteSplitMode,
  kindMode: ImportKindMode,
): DraftImportItem[] {
  const normalized = stripBomAndNormalize(rawText).trim();
  if (normalized === "") {
    return [];
  }

  let segments: string[];
  switch (splitMode) {
    case "divider": {
      segments = normalized
        .split(/\n\s*---\s*\n/)
        .map((part) => part.trim())
        .filter((part) => part !== "");
      break;
    }
    case "heading": {
      const lines = normalized.split("\n");
      const groups: string[] = [];
      let current: string[] = [];
      for (const line of lines) {
        if (/^#\s+\S/.test(line) && current.some((item) => item.trim() !== "")) {
          groups.push(current.join("\n").trim());
          current = [line];
        } else {
          current.push(line);
        }
      }
      if (current.some((item) => item.trim() !== "")) {
        groups.push(current.join("\n").trim());
      }
      segments = groups;
      break;
    }
    case "single": {
      segments = [normalized];
      break;
    }
  }

  return segments.map((segment, index) => {
    const frontmatter = parseFrontmatter(segment);
    const kind = resolveNoteKind(kindMode, frontmatter.kind, frontmatter.body);
    const title = deriveTitle(frontmatter.title, frontmatter.body, undefined, kind);
    return {
      key: createDraftKey(),
      title,
      kind,
      content: frontmatter.body,
      tags: frontmatter.tags,
      sourceLabel: segments.length > 1 ? `粘贴片段 #${index + 1}` : "粘贴内容",
      selected: true,
    };
  });
}
