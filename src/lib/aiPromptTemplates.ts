export interface AiPromptTemplate {
  id: string;
  name: string;
  content: string;
}

const PARAMETER = /\{\{\s*([^{}\n]+?)\s*\}\}/g;

export function promptParameters(content: string): string[] {
  return [...new Set(Array.from(content.matchAll(PARAMETER), (match) => (match[1] ?? "").trim()).filter(Boolean))];
}

export function renderPrompt(content: string, values: Record<string, string>): string {
  return content.replace(PARAMETER, (match, key: string) => values[key.trim()] ?? match);
}

const STORAGE_KEY = "qynote-ai-prompt-templates";

export function readPromptTemplates(): AiPromptTemplate[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.filter((item): item is AiPromptTemplate => item !== null && typeof item === "object" && typeof item.id === "string" && typeof item.name === "string" && typeof item.content === "string");
  } catch { return []; }
}

export function clearLegacyPromptTemplates(): void {
  localStorage.removeItem(STORAGE_KEY);
}
