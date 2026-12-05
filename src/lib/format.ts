function padTwo(value: number): string {
  return String(value).padStart(2, "0");
}

function parseIsoDate(iso: string): Date | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date;
}

/** 转为本地时间 `YYYY-MM-DD HH:mm`，用于 tooltip 与元数据。 */
export function formatFullLocalTime(iso: string): string {
  const date = parseIsoDate(iso);
  if (!date) {
    return iso;
  }
  const year = date.getFullYear();
  const month = padTwo(date.getMonth() + 1);
  const day = padTwo(date.getDate());
  const hours = padTwo(date.getHours());
  const minutes = padTwo(date.getMinutes());
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

/** 转为易读的本地相对时间（刚刚 / N 分钟前 / 今天 HH:mm / 昨天 HH:mm / M月D日）。 */
export function formatRelativeTime(iso: string): string {
  const date = parseIsoDate(iso);
  if (!date) {
    return iso;
  }

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  if (diffMs >= 0 && diffMs < 60_000) {
    return "刚刚";
  }
  if (diffMs >= 0 && diffMs < 3_600_000) {
    const minutes = Math.floor(diffMs / 60_000);
    return `${minutes} 分钟前`;
  }

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfTarget = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dayDiff = Math.round((startOfToday.getTime() - startOfTarget.getTime()) / 86_400_000);
  const timePart = `${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`;

  if (dayDiff === 0) {
    return `今天 ${timePart}`;
  }
  if (dayDiff === 1) {
    return `昨天 ${timePart}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

/** 标签数组规范化：去空白、去空项、保序去重。 */
export function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const trimmed = tag.trim();
    if (trimmed === "" || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** 解析逗号分隔标签文本（兼容中英文逗号）。 */
export function parseTags(raw: string): string[] {
  return normalizeTags(raw.split(/[,，]/));
}

/** 统计非空白字符数与行数。 */
export function countTextStats(content: string): { chars: number; lines: number } {
  const chars = content.replace(/\s+/g, "").length;
  const lines = content === "" ? 0 : content.split(/\r?\n/).length;
  return { chars, lines };
}

/** 比较两个字符串数组内容及顺序是否完全一致。 */
export function areStringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/** 将字节数格式化为易读的文件大小。 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  }
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

/** 将浏览器 File 读取为纯 Base64 字符串（不含 data URL 前缀）。 */
export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("读取文件内容失败"));
        return;
      }
      const commaIndex = result.indexOf(",");
      if (commaIndex === -1) {
        reject(new Error("文件编码格式异常"));
        return;
      }
      resolve(result.slice(commaIndex + 1));
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error("读取文件失败"));
    };
    reader.readAsDataURL(file);
  });
}
