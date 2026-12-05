// resource:// 图片引用的扫描与替换纯函数（PicGo 图床上传共用，无 DOM 依赖）。
// 语法与 lib/markdown.ts 的 resourceImage 规则对齐：`![alt](resource://<uuid>)`
// 与 `![alt|400](resource://<uuid>)` / `![alt|400x300](resource://<uuid>)`；
// `#page=N` 后缀的原图页引用（FigurePage，非普通图片）不在此列。

/** 正文中一处 `![alt|尺寸](resource://<id>)` 图片引用的解析结果 */
export interface ResourceImageRef {
  /** 引用原文串起点（内容偏移，含 `![`） */
  start: number;
  /** 引用原文串终点（不含，内容偏移） */
  end: number;
  /** 引用完整原文串，如 `![截图|400](resource://<id>)` */
  raw: string;
  /** 资源 id（统一小写，与 markdown.ts 解析口径一致） */
  resourceId: string;
}

/** 逐处替换结果：同一原文串的多处出现各自计数 */
export interface ResourceImageRefOutcome {
  /** 该处引用（含精确位置） */
  ref: ResourceImageRef;
  /** 是否被替换（替换表中没有该原文串时为 false，引用原样保留） */
  replaced: boolean;
  /** 替换后的新 src（未替换时缺省） */
  newSrc?: string;
}

// 与 markdown.ts 的图片规则一致：href 不含空白、右括号即结束，因此
// `resource://<id>#page=N` 与外链 src 天然不匹配本正则。
const RESOURCE_IMAGE_REF_SOURCE =
  '!\\[([^\\]]*)\\]\\(resource:\\/\\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\)';

/** 判断一行是否为围栏代码块的开/闭行（与 markdown.ts extractHeadings 的判定一致）。 */
function isFenceLine(line: string): boolean {
  return line.trim().startsWith("```");
}

/**
 * 按出现顺序扫描正文中的全部 resource:// 图片引用。
 * 围栏代码块（```…```）内的文本不是渲染层图片，跳过不计。
 */
export function findResourceImageRefs(content: string): ResourceImageRef[] {
  const refs: ResourceImageRef[] = [];
  const refRegex = new RegExp(RESOURCE_IMAGE_REF_SOURCE, "gi");
  const lines = content.split("\n");
  let lineStart = 0;
  let inFence = false;

  for (const line of lines) {
    if (isFenceLine(line)) {
      inFence = !inFence;
    } else if (!inFence) {
      refRegex.lastIndex = 0;
      let match = refRegex.exec(line);
      while (match !== null) {
        const raw = match[0];
        const resourceId = (match[2] ?? "").toLowerCase();
        const start = lineStart + match.index;
        if (raw !== undefined && resourceId !== "") {
          refs.push({ start, end: start + raw.length, raw, resourceId });
        }
        match = refRegex.exec(line);
      }
    }
    lineStart += line.length + 1;
  }

  return refs;
}

/**
 * 把一处引用的 src 换成新地址：保留 alt 与 `|尺寸` 后缀原文，仅替换
 * 括号内的 `resource://<id>` 部分。ref.raw 末尾必然是 `(resource://…)`。
 */
export function replaceResourceImageRefSrc(
  ref: ResourceImageRef,
  newSrc: string,
): string {
  const marker = "(resource://";
  const markerIndex = ref.raw.lastIndexOf(marker);
  if (markerIndex === -1) {
    return ref.raw;
  }
  return `${ref.raw.slice(0, markerIndex)}(${newSrc})`;
}

/**
 * 在单处位置替换引用 src（供预览悬浮单张上传使用）：在 content 中按
 * ref.start/ref.end 精确切片替换，仅动该处，不影响同图的其他引用。
 */
export function applyResourceImageRefAt(
  content: string,
  ref: ResourceImageRef,
  newSrc: string,
): string {
  return (
    content.slice(0, ref.start) + replaceResourceImageRefSrc(ref, newSrc) + content.slice(ref.end)
  );
}

/**
 * 批量替换：按「原文串 → 新 src」映射表重写正文。
 * 逐处独立判定：映射表未命中的引用原样保留；同原文串的多处出现各自替换
 * （同一张图的多处引用替换为同一云端 URL）。返回新内容与逐处结果。
 */
export function applyResourceImageRefReplacements(
  content: string,
  newSrcByRaw: ReadonlyMap<string, string>,
): { content: string; outcomes: ResourceImageRefOutcome[] } {
  const refs = findResourceImageRefs(content);
  const outcomes: ResourceImageRefOutcome[] = [];
  const segments: string[] = [];
  let cursor = 0;

  for (const ref of refs) {
    const newSrc = newSrcByRaw.get(ref.raw);
    if (newSrc === undefined) {
      outcomes.push({ ref, replaced: false });
      continue;
    }
    segments.push(content.slice(cursor, ref.start), replaceResourceImageRefSrc(ref, newSrc));
    cursor = ref.end;
    outcomes.push({ ref, replaced: true, newSrc });
  }
  segments.push(content.slice(cursor));

  return { content: segments.join(""), outcomes };
}
