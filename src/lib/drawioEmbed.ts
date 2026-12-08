// drawio iframe embed 协议封装（纯函数 + 类型，无 React 依赖）：
// - iframe 加载 public/drawio/（scripts/fetch_drawio.py 产物）的 embed 模式；
// - 协议形态（v32.8.2 app.min.js + 实机 postMessage 实证）：**双向均为 JSON 字符串**
//   ——drawio → 宿主 postMessage 的是 `JSON.stringify({event:"init"|"save"|"autosave"|"exit", xml?})`，
//   宿主 → drawio 也必须 postMessage 字符串（裸对象会被 drawio 的 JSON.parse 静默丢弃，
//   症状即「init 收到但 load 不生效，画布空白」）；
// - drawio 以 targetOrigin:"*" 广播，宿主必须按 event.source === iframe.contentWindow
//   过滤（isDrawioFrameMessage）；宿主回发同样用 iframe.contentWindow.postMessage。
// 另含 .drawio XML 良构预校验（isWellFormedXml，前端版轻校验，语义与后端
// 保存侧校验一致：能被 XML 解析器接受的文档放行）与保存防抖器。

/** iframe 加载的相对路径（dev=127.0.0.1:5173、prod=tauri.localhost 均同源） */
export const DRAWIO_EMBED_URL =
  "drawio/index.html?embed=1&proto=json&ui=min&noSaveBtn=1&noExitBtn=1";

/** drawio 域文件扩展名 */
export const DRAWIO_FILE_EXTENSION = ".drawio";

// ---------------------------------------------------------------------------
// 消息类型（drawio → 宿主）
// ---------------------------------------------------------------------------

export interface DrawioInitEvent {
  event: "init";
}

export interface DrawioXmlEvent {
  event: "save" | "autosave";
  xml: string;
}

export interface DrawioExitEvent {
  event: "exit";
  /** 点「退出」并携带未保存内容时出现 */
  xml?: string;
}

/** export 动作的响应（实机实证：data 为 dataURL，如 data:image/png;base64,...） */
export interface DrawioExportEvent {
  event: "export";
  format: string;
  /** dataURL（导出失败时可能缺省） */
  data?: string;
}

export type DrawioEmbedEvent =
  | DrawioInitEvent
  | DrawioXmlEvent
  | DrawioExitEvent
  | DrawioExportEvent;

/**
 * 解析 iframe message.data 为 embed 协议事件；不属于本协议的返回 null
 * （宿主只认 init / save / autosave / exit 四种，其余事件忽略）。
 * drawio 实发的是 JSON 字符串（v32.8.2 实证），裸对象兼容保留。
 */
export function parseDrawioEmbedEvent(data: unknown): DrawioEmbedEvent | null {
  let record: unknown = data;
  if (typeof data === "string") {
    try {
      record = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (typeof record !== "object" || record === null) {
    return null;
  }
  const obj = record as { event?: unknown; xml?: unknown; format?: unknown; data?: unknown };
  switch (obj.event) {
    case "init":
      return { event: "init" };
    case "save":
    case "autosave":
      return typeof obj.xml === "string" ? { event: obj.event, xml: obj.xml } : null;
    case "exit":
      return typeof obj.xml === "string"
        ? { event: "exit", xml: obj.xml }
        : { event: "exit" };
    case "export":
      return typeof obj.format === "string"
        ? {
            event: "export",
            format: obj.format,
            data: typeof obj.data === "string" ? obj.data : undefined,
          }
        : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// 消息构造（宿主 → drawio）
// ---------------------------------------------------------------------------

export interface DrawioLoadAction {
  action: "load";
  xml: string;
  /**
   * embed 协议细节（v32.8.2 app.min.js 实证）：编辑器只在 load 消息携带
   * autosave=1 时注册 model CHANGE 监听并回传 {event:"autosave"}，
   * 缺省则整条防抖保存链路收不到事件——必须显式开启。
   */
  autosave: 1;
}

export interface DrawioExitAction {
  action: "exit";
}

export function buildDrawioLoadAction(xml: string): DrawioLoadAction {
  return { action: "load", xml, autosave: 1 };
}

export function buildDrawioExitAction(): DrawioExitAction {
  return { action: "exit" };
}

export interface DrawioExportAction {
  action: "export";
  format: string;
}

/** 请求编辑器导出当前图（宿主须在收到 init/load 之后发送；实机验证 format:"png" 返回 dataURL） */
export function buildDrawioExportAction(format: "png"): DrawioExportAction {
  return { action: "export", format };
}

/**
 * 宿主 → drawio 的消息必须序列化为 JSON 字符串再 postMessage
 * （裸对象会被 drawio 侧 JSON.parse 静默丢弃，v32.8.2 实证）。
 */
export function encodeDrawioMessage(
  action: DrawioLoadAction | DrawioExitAction | DrawioExportAction,
): string {
  return JSON.stringify(action);
}

/**
 * 消息源校验：只接受来自目标 iframe contentWindow 的 message
 * （drawio 以 "*" 广播，同页面其他 frame / 宿主自身的 postMessage 必须排除）。
 * 入参取结构类型 { source }（MessageEvent 满足），便于纯函数单测。
 */
export function isDrawioFrameMessage(
  event: { source: unknown },
  frame: HTMLIFrameElement | null,
): boolean {
  return (
    frame !== null &&
    frame.contentWindow !== null &&
    event.source === frame.contentWindow
  );
}

// ---------------------------------------------------------------------------
// .drawio XML 良构轻校验（导入预检 + 后端保存同语义）
// ---------------------------------------------------------------------------

interface XmlTagFrame {
  name: string;
}

/**
 * 轻量 XML 良构校验：标签配对、属性引号、注释 / CDATA / PI / DOCTYPE 闭合、
 * 文本中不得出现裸 `<`。不做 DTD / 实体解析（与 quick-xml 默认行为一致，
 * `&entity;` 原样放行）。合法 mxfile / 裸 mxGraphModel 均放行。
 */
export function isWellFormedXml(xml: string): boolean {
  if (typeof xml !== "string") {
    return false;
  }
  // 去掉 BOM 与空白前置（XML 声明前的空白合法）
  const text = xml.replace(/^\uFEFF/, "");
  let index = skipXmlProlog(text, 0);
  const stack: XmlTagFrame[] = [];

  let hasElement = false;
  while (index < text.length) {
    const ch = text[index];
    if (ch !== "<") {
      // 文本段：直到下一个 `<`（裸 < 在文本中才是非法，`>` 合法）
      const nextLt = text.indexOf("<", index);
      if (nextLt === -1) {
        index = text.length;
        continue;
      }
      index = nextLt;
      continue;
    }
    // 标记段
    if (text.startsWith("<!--", index)) {
      const end = text.indexOf("-->", index + 4);
      if (end === -1) {
        return false;
      }
      index = end + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", index)) {
      const end = text.indexOf("]]>", index + 9);
      if (end === -1) {
        return false;
      }
      index = end + 3;
      continue;
    }
    if (text.startsWith("<!", index)) {
      // DOCTYPE（含内部子集的 [ ] 嵌套）
      index = skipDoctype(text, index);
      if (index === -1) {
        return false;
      }
      continue;
    }
    if (text.startsWith("<?", index)) {
      const end = text.indexOf("?>", index + 2);
      if (end === -1) {
        return false;
      }
      index = end + 2;
      continue;
    }
    if (text.startsWith("</", index)) {
      // 闭合标签
      const match = /^<\/\s*([A-Za-z_:][\w.:-]*)\s*(\/?)>/.exec(text.slice(index));
      if (match === null || match[2] === "/") {
        return false;
      }
      const top = stack.pop();
      if (top === undefined || top.name !== match[1]) {
        return false;
      }
      index += match[0].length;
      continue;
    }
    // 开始标签
    const parsed = parseStartTag(text, index);
    if (parsed === null) {
      return false;
    }
    hasElement = true;
    if (!parsed.selfClosing) {
      stack.push({ name: parsed.name });
    }
    index = parsed.end;
  }
  // 良构文档必须有根元素：空串 / 纯空白 / 只有注释都不是合法 XML 文档
  return stack.length === 0 && hasElement;
}

/** 跳过 XML 声明与根元素前的空白 / 注释 / PI，返回起始下标 */
function skipXmlProlog(text: string, start: number): number {
  let index = start;
  for (;;) {
    while (index < text.length && /\s/.test(text.charAt(index))) {
      index += 1;
    }
    if (text.startsWith("<?", index)) {
      const end = text.indexOf("?>", index + 2);
      if (end === -1) {
        return index; // 留给主循环报错
      }
      index = end + 2;
      continue;
    }
    if (text.startsWith("<!--", index)) {
      const end = text.indexOf("-->", index + 4);
      if (end === -1) {
        return index;
      }
      index = end + 3;
      continue;
    }
    return index;
  }
}

/** 跳过 DOCTYPE（含 [ ] 内部子集），返回 `>` 之后下标；未闭合返回 -1 */
function skipDoctype(text: string, start: number): number {
  let index = start + 2;
  let depth = 0;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
    } else if (ch === ">" && depth <= 0) {
      return index + 1;
    }
    index += 1;
  }
  return -1;
}

interface StartTagParse {
  name: string;
  selfClosing: boolean;
  end: number;
}

/** 解析开始标签 `<name attr="v" ...>` / `<name ... />`；失败返回 null */
function parseStartTag(text: string, start: number): StartTagParse | null {
  const nameMatch = /^<\s*([A-Za-z_:][\w.:-]*)/.exec(text.slice(start));
  if (nameMatch === null || nameMatch[1] === undefined) {
    return null;
  }
  const name = nameMatch[1];
  let index = start + nameMatch[0].length;
  for (;;) {
    // 空白
    while (index < text.length && /\s/.test(text.charAt(index))) {
      index += 1;
    }
    if (index >= text.length) {
      return null; // 未闭合
    }
    if (text.charAt(index) === "/" && text.charAt(index + 1) === ">") {
      return { name, selfClosing: true, end: index + 2 };
    }
    if (text.charAt(index) === ">") {
      return { name, selfClosing: false, end: index + 1 };
    }
    // 属性：name = "value" / 'value'
    const attrMatch = /^[A-Za-z_:][\w.:-]*/.exec(text.slice(index));
    if (attrMatch === null) {
      return null;
    }
    index += attrMatch[0].length;
    while (index < text.length && /\s/.test(text.charAt(index))) {
      index += 1;
    }
    if (text.charAt(index) !== "=") {
      return null; // 属性缺 =（HTML 式裸属性在 XML 中非法）
    }
    index += 1;
    while (index < text.length && /\s/.test(text.charAt(index))) {
      index += 1;
    }
    const quote = text.charAt(index);
    if (quote !== '"' && quote !== "'") {
      return null; // 属性值必须带引号
    }
    const valueEnd = text.indexOf(quote, index + 1);
    if (valueEnd === -1) {
      return null; // 引号未闭合
    }
    index = valueEnd + 1;
  }
}

// ---------------------------------------------------------------------------
// 保存防抖器（宿主收到 autosave / save 后 800ms 防抖落盘；退出 / 卸载 flush）
// ---------------------------------------------------------------------------

export interface DrawioSaveDebouncer {
  /** 记录最新 xml 并重置防抖窗口；窗口走完触发 persist */
  schedule(xml: string): void;
  /** 是否存在挂起的保存（定时器在途或 xml 未落盘） */
  hasPending(): boolean;
  /** 读取挂起 xml（不取出） */
  pendingXml(): string | null;
  /** 取消定时器并返回挂起 xml（调用方自行 persist）；无挂起返回 null */
  flush(): string | null;
}

export function createDrawioSaveDebouncer(
  delayMs: number,
  persist: (xml: string) => void,
): DrawioSaveDebouncer {
  let timer: number | null = null;
  let pending: string | null = null;
  return {
    schedule(xml: string): void {
      pending = xml;
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        const xmlToSave = pending;
        pending = null;
        if (xmlToSave !== null) {
          persist(xmlToSave);
        }
      }, delayMs);
    },
    hasPending(): boolean {
      return timer !== null || pending !== null;
    },
    pendingXml(): string | null {
      return pending;
    },
    flush(): string | null {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const xml = pending;
      pending = null;
      return xml;
    },
  };
}

/** .drawio 文件名 → 展示标题（去扩展名） */
export function drawioTitleFromFileName(fileName: string): string {
  return fileName.endsWith(DRAWIO_FILE_EXTENSION)
    ? fileName.slice(0, -DRAWIO_FILE_EXTENSION.length)
    : fileName;
}
