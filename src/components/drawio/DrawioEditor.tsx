// drawio 离线编辑器：iframe 加载 public/drawio（scripts/fetch_drawio.py 产物）
// embed 模式，经 postMessage 与宿主双向通信（协议封装在 lib/drawioEmbed.ts）：
// - 收 {event:"init"} → 发 {action:"load", xml}（xml = 装载快照，仅 init 后可 load）；
// - 收 {event:"autosave"|"save", xml} → 记录最新 xml 并 800ms 防抖调 onSave
//   （与后端 drawio_save 整文件覆写）；保存基线去重：内容未变绝不落盘；
// - 收 {event:"exit", xml?} → flush 挂起保存后回调 onExit 回列表；
// - 挂起保存注册进 registerExitFlush（窗口关闭兜底，同其他编辑域）；
//   组件卸载 flush。消息源校验：只接受本 iframe contentWindow 的 message。

import { useCallback, useEffect, useRef } from "react";
import type { MutableRefObject } from "react";
import { registerExitFlush } from "../../lib/autoSave";
import {
  buildDrawioExportAction,
  buildDrawioLoadAction,
  createDrawioSaveDebouncer,
  DRAWIO_EMBED_URL,
  encodeDrawioMessage,
  isDrawioFrameMessage,
  parseDrawioEmbedEvent,
} from "../../lib/drawioEmbed";

/** autosave / save → drawio_save 的防抖窗口（与手绘防抖保存同节奏） */
const SAVE_DEBOUNCE_MS = 800;
/** 缩略图 export 请求超时（超时放弃本轮，不阻塞任何链路） */
const THUMB_EXPORT_TIMEOUT_MS = 1500;

interface DrawioEditorProps {
  /** 打开的文件名（key 由调用方按文件名控制，改名即重挂载） */
  fileName: string;
  /** 装载时的 XML 快照（init 后经 load 动作灌入编辑器） */
  initialXml: string;
  /** 防抖窗口走完 / flush 的持久化入口（宿主调 drawio_save） */
  onSave: (xml: string) => Promise<void>;
  /** drawio 发 exit（退出编辑器）并完成 flush 后回调 */
  onExit: () => void;
  /**
   * 缩略图回传：xml 落盘成功后向编辑器请求 export，收到 dataURL 时回调
   * （宿主写伴随元数据；缺省则完全不请求导出）。
   */
  onThumb?: (dataUrl: string) => void;
  /**
   * 实例级 flush 通道（宿主在返回列表前 await，镜像 SketchView flushHandleRef；
   * 缺省时宿主依赖卸载 flush 静默保存）。
   */
  flushHandleRef?: MutableRefObject<(() => Promise<void>) | null>;
}

export function DrawioEditor({
  fileName,
  initialXml,
  onSave,
  onExit,
  onThumb,
  flushHandleRef,
}: DrawioEditorProps): JSX.Element {
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const initialXmlRef = useRef(initialXml);
  /** 保存基线：上次成功落盘的 xml（装载即设为初始内容，打开未编辑不落盘） */
  const latestXmlRef = useRef(initialXml);
  const savedXmlRef = useRef(initialXml);
  /** 在途保存串行化 */
  const savingRef = useRef<Promise<void> | null>(null);

  // props 经 ref 读取，避免消息回调 / 防抖闭包读到过期身份
  const onSaveRef = useRef(onSave);
  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);
  const onExitRef = useRef(onExit);
  useEffect(() => {
    onExitRef.current = onExit;
  }, [onExit]);
  const onThumbRef = useRef(onThumb);
  useEffect(() => {
    onThumbRef.current = onThumb;
  }, [onThumb]);

  /** 持久化一次 xml：基线相同跳过；在途保存完成后串行执行 */
  const persistXml = useCallback((xml: string): Promise<void> => {
    const run = async () => {
      if (savingRef.current !== null) {
        try {
          await savingRef.current;
        } catch {
          // 前序保存失败不阻断本次
        }
      }
      if (xml === savedXmlRef.current) {
        return;
      }
      await onSaveRef.current(xml);
      savedXmlRef.current = xml;
    };
    const next = run();
    savingRef.current = next;
    void next.finally(() => {
      if (savingRef.current === next) {
        savingRef.current = null;
      }
    }).catch(() => {});
    return next;
  }, []);

  const debouncerRef = useRef<ReturnType<typeof createDrawioSaveDebouncer> | null>(null);

  // 缩略图请求：xml 落盘成功后向编辑器请求 export；代数守卫防旧响应错挂，
  // 超时放弃（xml 已落盘，thumb 只是尽力而为）
  const thumbRequestRef = useRef<{ token: number; timer: number } | null>(null);
  const clearThumbRequest = useCallback(() => {
    const pending = thumbRequestRef.current;
    if (pending !== null) {
      window.clearTimeout(pending.timer);
      thumbRequestRef.current = null;
    }
  }, []);
  const requestThumb = useCallback(() => {
    if (onThumbRef.current === undefined) {
      return;
    }
    clearThumbRequest();
    const token = (thumbRequestRef.current?.token ?? 0) + 1;
    const timer = window.setTimeout(clearThumbRequest, THUMB_EXPORT_TIMEOUT_MS);
    thumbRequestRef.current = { token, timer };
    frameRef.current?.contentWindow?.postMessage(
      encodeDrawioMessage(buildDrawioExportAction("png")),
      "*",
    );
  }, [clearThumbRequest]);

  if (debouncerRef.current === null) {
    debouncerRef.current = createDrawioSaveDebouncer(SAVE_DEBOUNCE_MS, (xml) => {
      void persistXml(xml)
        .then(() => requestThumb())
        .catch(() => {
          // 保存失败：基线未动，后续 autosave / 卸载 flush 会重试
        });
    });
  }

  // 卸载：放弃在途缩略图请求（timer 必须清，防卸载后回调）
  useEffect(() => clearThumbRequest, [clearThumbRequest]);

  /** 取出挂起保存并落盘（exit / 卸载 / 窗口关闭共用） */
  const flushPending = useCallback((): Promise<void> => {
    const debouncer = debouncerRef.current;
    const xml = debouncer !== null ? debouncer.flush() : null;
    return persistXml(xml ?? latestXmlRef.current);
  }, [persistXml]);

  // 退出保存注册表：窗口关闭 / pagehide 时有挂起改动才写盘
  useEffect(() => registerExitFlush(() => flushPending()), [flushPending]);

  // 实例级 flush 通道上提给宿主（返回列表前 await），卸载即注销
  useEffect(() => {
    if (flushHandleRef === undefined) {
      return;
    }
    flushHandleRef.current = flushPending;
    return () => {
      flushHandleRef.current = null;
    };
  }, [flushHandleRef, flushPending]);

  // 卸载时 flush（返回列表 / 切 section 静默保存）
  useEffect(() => {
    const debouncer = debouncerRef.current;
    return () => {
      const xml = debouncer !== null ? debouncer.flush() : null;
      if (xml !== null) {
        void persistXml(xml).catch(() => {});
      }
    };
  }, [persistXml]);

  // postMessage 协议通道
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isDrawioFrameMessage(event, frameRef.current)) {
        return;
      }
      const parsed = parseDrawioEmbedEvent(event.data);
      if (parsed === null) {
        return;
      }
      switch (parsed.event) {
        case "init": {
          // 编辑器就绪：灌入装载快照（init 前不能 load；autosave=1 见 lib 注释；
          // 消息必须为 JSON 字符串，裸对象会被 drawio JSON.parse 静默丢弃）
          frameRef.current?.contentWindow?.postMessage(
            encodeDrawioMessage(buildDrawioLoadAction(initialXmlRef.current)),
            "*",
          );
          break;
        }
        case "save":
        case "autosave": {
          latestXmlRef.current = parsed.xml;
          debouncerRef.current?.schedule(parsed.xml);
          break;
        }
        case "exit": {
          void flushPending().then(() => onExitRef.current()).catch(() => {});
          break;
        }
        case "export": {
          // 缩略图响应：仅采纳与在途请求同代的响应，过期/无请求一律丢弃
          const pending = thumbRequestRef.current;
          if (pending === null || parsed.format !== "png" || typeof parsed.data !== "string" || !parsed.data.startsWith("data:image")) {
            break;
          }
          clearThumbRequest();
          onThumbRef.current?.(parsed.data);
          break;
        }
      }
    };
    window.addEventListener("message", handleMessage);
    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, [flushPending]);

  return (
    <iframe
      ref={frameRef}
      key={fileName}
      src={DRAWIO_EMBED_URL}
      title="DrawIO 编辑器"
      className="h-full w-full border-0 bg-canvas"
    />
  );
}
