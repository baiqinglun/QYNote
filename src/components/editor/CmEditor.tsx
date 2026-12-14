/**
 * CodeMirror 6 薄封装组件（一期 1a 自包含基建，NoteEditor 接入在 1b）。
 * 职责边界：受控 value/onChange 桥接、选区回调、命令句柄、图片粘贴回调、
 * 扩展注入点。不含业务逻辑：列表命令（cmListCommands）、latex 补全、
 * 图片入库管线都由外部提供。
 */
import {
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import { api } from "../../lib/api";
import { languages } from "@codemirror/language-data";
import { cmEditorTheme } from "./cmTheme";
import { cmLinkKeymap } from "./cmLinkKeymap";
import { toggleInlineFormat, type InlineFormat } from "./cmFormatToggle";
import { shortcutFromEvent, type ShortcutBinding } from "../../lib/shortcutsCore";
import { cmListKeymap } from "./cmListCommands";
import { cmLivePreview, mdHighlightExtension } from "./cmDecorations";
import { htmlAnchorsToMarkdown } from "../../lib/markdown";
import { cmTableAtomicRanges, cmTablePreview } from "./cmTablePreview";
import { cmRichPreview, richNavigation } from "./cmRichPreview";
import type { NoteSummary, ResourceItem } from "../../lib/types";
import { cmPreviewCursorNavigation } from "./cmCursorNavigation";
import { cmFootnoteFooter } from "./cmFootnoteFooter";
import { ImageContextMenu, type ImageMenuTarget } from "./ImageContextMenu";
import { ImagePreview } from "../ImagePreview";
import { useBodyTypography } from "../../hooks/useBodyTypography";

/** 选区（文档偏移量，textarea selectionStart/End 语义） */
export interface CmSelection {
  start: number;
  end: number;
}

/**
 * 命令句柄：NoteEditor 的 insertSignal / 选中文字操作 / 工具栏插入经此操作编辑器。
 * 全部程序化修改都是单事务 dispatch（changes + selection + scrollIntoView），
 * CM6 原生 history 每步可撤销（design D3）。
 */
export interface CmEditorHandle {
  focus(): void;
  getSelection(): CmSelection;
  /** 替换当前选区为 text，光标落位到插入文本末尾（对齐 insertSnippetAtCursor 语义） */
  insertAtCursor(text: string): void;
  /** 替换指定区间，选区由 CM6 按变更自动映射 */
  replaceRange(from: number, to: number, text: string): void;
  /** 设置主选区（越界自动 clamp），并滚动到可见 */
  setSelection(start: number, end: number): void;
  /** 取当前 EditorView（1b 的 dom 事件、装饰插件等扩展点入口） */
  getView(): EditorView | null;
}

export interface CmEditorProps {
  value: string;
  onChange(text: string): void;
  notesById?: Map<string, NoteSummary>;
  resourcesById?: Map<string, ResourceItem>;
  onNavigateNote?(id: string): void;
  onNavigateResource?(id: string): void;
  /** 选区变化（含编辑引起的映射）时上抛，主选区语义 */
  onSelectionChange?(sel: CmSelection): void;
  /** 挂载后填充命令句柄；卸载时置回 null（严格模式双挂载安全） */
  handleRef?: MutableRefObject<CmEditorHandle | null>;
  /**
   * 图片文件接管（粘贴与拖放共用，三期 R12 同一管线）：识别到图片文件时回调；
   * 返回 true 表示业务管线已处理（阻止默认粘贴/拖放落盘），false/未提供 →
   * 放行 CM6 默认行为。
   */
  onPasteImage?(file: File): boolean;
  /**
   * 行内格式快捷键（设置页可改）：每次按键实时按当前配置匹配，
   * 对应 format-bold / format-italic / format-underline / format-highlight / format-code。
   */
  formatShortcuts?: readonly ShortcutBinding[];
  /**
   * Wiki 触发：本次更新刚补全 `[[` / `【【`（edge 触发——插入文本以第二个
   * 括号收尾且其前两字符恰成对）时回调。anchor = 触发对的起始 doc 位置
   * （选中引用后宿主按 [anchor, anchor+2) 替换掉触发字符），caret = 光标
   * 视口坐标（popover 定位用）。
   */
  onWikiTrigger?(
    anchor: number,
    caret: { left: number; top: number },
  ): void;
  /**
   * 追加扩展（latex 补全 keymap、placeholder 等）。仅在挂载时读取一次——
   * 本应用按笔记 key 重挂编辑器（NoteEditorContainer 的 editorKey），
   * 运行期不热替换扩展；需要高优先级时用 Prec.high 包裹。
   */
  extensions?: Extension[];
}

/** 外部 value → 内部 doc 的受控同步决策 */
export type ExternalSyncDecision = "skip" | "replace";

/**
 * 受控 diff 决策（纯函数，可独立测试，design §3.1）：
 * - IME 组合中不做程序化替换（等组合结束后的下一次 prop 变更再对齐）
 * - value 与 doc 字符串相等 → 无需同步
 * - value 恰等于最近一次 onChange 上抛值 → 是自身编辑的受控回声
 *   （React 提交间隙 doc 可能已继续前进），跳过以免旧 value 覆盖新 doc
 * - 其余视为外部变更（冲突回读/恢复/程序化 setContent）→ 整体替换
 */
export function resolveExternalSync(params: {
  value: string;
  docText: string;
  lastEmitted: string | null;
  composing: boolean;
}): ExternalSyncDecision {
  if (params.composing) {
    return "skip";
  }
  if (params.docText === params.value) {
    return "skip";
  }
  if (params.lastEmitted !== null && params.value === params.lastEmitted) {
    return "skip";
  }
  return "replace";
}

/** 主选区 → textarea 语义的 {start, end} */
function getMainSelection(state: EditorState): CmSelection {
  const main = state.selection.main;
  return {
    start: Math.min(main.anchor, main.head),
    end: Math.max(main.anchor, main.head),
  };
}

/** 从剪贴板取首个图片文件（无则 null，放行默认文本粘贴） */
function findClipboardImageFile(data: DataTransfer | null): File | null {
  if (!data) {
    return null;
  }
  const items = data.items;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item === undefined || !item.type.startsWith("image/")) {
      continue;
    }
    const file = item.getAsFile();
    if (file !== null) {
      return file;
    }
  }
  return null;
}

/** 从拖放 dataTransfer 取首个图片文件（无则 null，放行默认拖放行为） */
function findDroppedImageFile(data: DataTransfer | null): File | null {
  const files = data?.files;
  if (!files) {
    return null;
  }
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (file !== undefined && file.type.startsWith("image/")) {
      return file;
    }
  }
  return null;
}

/** dataTransfer 中是否携带图片文件（dragover 判定悬停提示与 drop 接管资格） */
function hasImageFile(data: DataTransfer | null): boolean {
  return findDroppedImageFile(data) !== null;
}

/** 设置页 action id → 行内格式实现（快捷键可配置后解耦存储与实际命令）。 */
const FORMAT_ACTION_FORMATS: Record<string, InlineFormat> = {
  "format-bold": "bold",
  "format-italic": "italic",
  "format-underline": "underline",
  "format-highlight": "highlight",
  "format-code": "code",
};

/**
 * 组装命令句柄：方法内部经 ref 取当前 view，句柄对象跨挂载安全
 * （严格模式双挂载时旧句柄在 cleanup 中置空）。
 */
function buildHandle(viewRef: RefObject<EditorView | null>): CmEditorHandle {
  return {
    focus() {
      viewRef.current?.focus();
    },
    getSelection() {
      const view = viewRef.current;
      if (!view) {
        return { start: 0, end: 0 };
      }
      return getMainSelection(view.state);
    },
    insertAtCursor(text) {
      const view = viewRef.current;
      if (!view || view.composing) {
        return; // IME 组合中不做程序化替换
      }
      const main = view.state.selection.main;
      view.dispatch({
        changes: { from: main.from, to: main.to, insert: text },
        selection: { anchor: main.from + text.length },
        scrollIntoView: true,
      });
    },
    replaceRange(from, to, text) {
      const view = viewRef.current;
      if (!view || view.composing) {
        return; // IME 组合中不做程序化替换
      }
      const length = view.state.doc.length;
      const start = Math.max(0, Math.min(from, length));
      const end = Math.max(start, Math.min(to, length));
      // 只含 changes 的单事务：选区由 CM6 按变更映射，不主动移动光标
      view.dispatch({ changes: { from: start, to: end, insert: text } });
    },
    setSelection(start, end) {
      const view = viewRef.current;
      if (!view) {
        return;
      }
      const length = view.state.doc.length;
      view.dispatch({
        selection: {
          anchor: Math.max(0, Math.min(start, length)),
          head: Math.max(0, Math.min(end, length)),
        },
        scrollIntoView: true,
      });
    },
    getView() {
      return viewRef.current;
    },
  };
}

export function CmEditor(props: CmEditorProps): JSX.Element {
  const typography = useBodyTypography();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [imageMenu, setImageMenu] = useState<ImageMenuTarget | null>(null);
  const [previewImage, setPreviewImage] = useState<{ src: string; label: string } | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  useEffect(() => {
    viewRef.current?.requestMeasure();
    let active = true;
    void document.fonts.ready.then(() => { if (active) viewRef.current?.requestMeasure(); });
    return () => { active = false; };
  }, [typography]);
  /** 最近一次经 onChange 上抛的 doc 全文（受控回声抑制依据） */
  const emittedRef = useRef<string | null>(null);
  /** 最新 props：CM6 回调与 effect 经它读取，扩展不随渲染重建 */
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }
    const initial = propsRef.current;

    const updateListener = EditorView.updateListener.of((update) => {
      const { onChange, onSelectionChange, onWikiTrigger } = propsRef.current;
      if (update.docChanged) {
        // IME 组合期间 CM6 照常产出事务，默认行为即上抛（不拦截 composition）
        const text = update.state.doc.toString();
        emittedRef.current = text;
        onChange(text);
        // Wiki 触发（[[ / 【【）edge 检测：本更新刚补全第二个括号才算
        // （插入文本以括号收尾 + 光标前恰成对），防光标停在成对括号后时每次
        // 击键重复触发。同更新只报首个命中。
        if (onWikiTrigger) {
          let fired = false;
          update.changes.iterChanges(
            (_fromA, _toA, fromB, _toB, inserted) => {
              if (fired || inserted.length === 0) return;
              const insertedText = inserted.toString();
              const last = insertedText.charAt(insertedText.length - 1);
              if (last !== "[" && last !== "【") return;
              const pos = fromB + insertedText.length;
              if (pos < 2) return;
              const prev2 = update.state.doc.sliceString(pos - 2, pos);
              if (prev2 !== "[[" && prev2 !== "【【") return;
              fired = true;
              const coords = update.view.coordsAtPos(pos);
              onWikiTrigger(pos - 2, {
                left: coords ? coords.left : 0,
                top: coords ? coords.bottom : 0,
              });
            },
          );
        }
      }
      if (update.docChanged || update.selectionSet) {
        onSelectionChange?.(getMainSelection(update.state));
      }
    });

    const linkHandler = EditorView.domEventHandlers({
      mousedown: (event, view) => {
        if (event.button !== 0 || !(event.ctrlKey || event.metaKey)) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos === null) return false;
        let node = syntaxTree(view.state).resolveInner(pos, 1);
        while (node && node.name !== "Link" && node.name !== "Autolink") {
          if (node.name === "Image") return false;
          const parent = node.parent;
          if (!parent) return false;
          node = parent;
        }
        if (!node || pos < node.from || pos > node.to) return false;
        let urlNode = node.firstChild;
        while (urlNode && urlNode.name !== "URL") urlNode = urlNode.nextSibling;
        if (!urlNode) return false;
        const href = view.state.doc.sliceString(urlNode.from, urlNode.to);
        const note = /^\.\/([0-9a-f-]{36})\.md$/i.exec(href);
        const resource = /^resource:\/\/([0-9a-f-]{36})$/i.exec(href);
        if (note?.[1]) propsRef.current.onNavigateNote?.(note[1].toLowerCase());
        else if (resource?.[1]) propsRef.current.onNavigateResource?.(resource[1].toLowerCase());
        else if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !/^(?:javascript|vbscript|data|file):/i.test(href)) {
          void api.openExternalLink(href).catch(console.error);
        } else return false;
        event.preventDefault();
        return true;
      },
    });

    // 行内格式快捷键：从设置页配置实时匹配（每次按键读最新 props，无需重挂编辑器）
    const formatShortcutHandler = EditorView.domEventHandlers({
      keydown: (event, view) => {
        if (event.isComposing || event.altKey || !(event.ctrlKey || event.metaKey)) {
          return false;
        }
        const combo = shortcutFromEvent(event);
        if (combo === null) {
          return false;
        }
        const binding = propsRef.current.formatShortcuts?.find((item) => item.combo === combo);
        const format = binding ? FORMAT_ACTION_FORMATS[binding.action] : undefined;
        if (format === undefined) {
          return false;
        }
        event.preventDefault();
        toggleInlineFormat(view, format);
        return true;
      },
    });

    const pasteHandler = EditorView.domEventHandlers({
      paste: (event, view) => {
        const { onPasteImage } = propsRef.current;
        const file = onPasteImage ? findClipboardImageFile(event.clipboardData) : null;
        if (file && onPasteImage) {
          if (!onPasteImage(file)) {
            return false; // 业务放行 → 默认粘贴
          }
          event.preventDefault();
          return true; // 图片已被业务管线处理
        }
        // Zotero 等应用复制的是富文本锚点，粘贴时归一为 Markdown 链接，避免源码里出现 HTML。
        const text = event.clipboardData?.getData("text/plain") ?? "";
        const markdown = htmlAnchorsToMarkdown(text);
        if (markdown !== text) {
          event.preventDefault();
          view.dispatch(view.state.replaceSelection(markdown));
          return true;
        }
        return false;
      },
    });

    // R12 图片拖放：悬停给轻量视觉提示（根类名切换），松手走与粘贴同一管线
    //（onPasteImage 复用既有 prop 语义：入库 + pasteImageMode 上传/保留）。
    // 非图片拖放 / 无业务回调时全部放行默认（文本拖拽移动、浏览器打开文件等）。
    const dropHandler = EditorView.domEventHandlers({
      dragover: (event, view) => {
        if (!hasImageFile(event.dataTransfer) || !propsRef.current.onPasteImage) {
          return false;
        }
        event.preventDefault(); // 允许后续 drop 触发（否则浏览器可能直接打开文件）
        view.dom.classList.add("cm-drop-image-target");
        return false;
      },
      dragleave: (event, view) => {
        // 仅在真正离开编辑器根（目标不在其内）时撤销提示，子元素间移动不闪烁
        const related = event.relatedTarget;
        if (
          event.target === view.dom ||
          !(related instanceof Node && view.dom.contains(related))
        ) {
          view.dom.classList.remove("cm-drop-image-target");
        }
        return false;
      },
      dragend: (_event, view) => {
        view.dom.classList.remove("cm-drop-image-target");
        return false;
      },
      drop: (event, view) => {
        view.dom.classList.remove("cm-drop-image-target");
        const { onPasteImage } = propsRef.current;
        const file = findDroppedImageFile(event.dataTransfer);
        if (!onPasteImage || !file) {
          return false; // 非图片拖放交还默认行为
        }
        event.preventDefault();
        return onPasteImage(file); // 业务接管：与粘贴同一入库/上传管线
      },
    });

    const state = EditorState.create({
      doc: initial.value,
      extensions: [
        // 原生撤销栈（design D3）：所有程序化修改单 dispatch，逐步可撤销
        history(),
        // Enter 列表续写先于 defaultKeymap 的默认换行；顺序调整留 1b（Prec）
        cmListKeymap,
        cmPreviewCursorNavigation,
        cmFootnoteFooter,
        // Ctrl+K：选中文字包 [文字](剪贴板链接)，先于 defaultKeymap 生效
        cmLinkKeymap,
        keymap.of(defaultKeymap),
        keymap.of(historyKeymap),
        EditorView.lineWrapping,
        // 对齐 textarea 的 spellCheck={false}
        EditorView.contentAttributes.of({ spellcheck: "false" }),
        // 三期 stretch：注入 `==高亮==` 内联解析扩展（不引新包），解析出
        // Highlight/HighlightMark 节点后由 cmLivePreview 同路装饰
        markdown({ base: markdownLanguage, codeLanguages: languages, extensions: [mdHighlightExtension] }),
        cmEditorTheme,
        // 二期实时渲染装饰（默认开启，Typora 观感）：R5 令牌/标题分级样式、
        // R6 图片内嵌 widget、R7 非当前行隐藏标记、R8 代码块/表头样式。
        // 纯视觉装饰：不派发 changes 事务、不改选区/文档，round-trip 安全
        cmLivePreview,
        cmTablePreview,
        cmTableAtomicRanges,
        richNavigation.of(() => ({
          notesById: propsRef.current.notesById ?? new Map(),
          resourcesById: propsRef.current.resourcesById,
          onNavigateNote: (id) => propsRef.current.onNavigateNote?.(id),
          onNavigateResource: (id) => propsRef.current.onNavigateResource?.(id),
        })),
        cmRichPreview,
        updateListener,
        linkHandler,
        formatShortcutHandler,
        pasteHandler,
        dropHandler,
        ...(initial.extensions ?? []),
      ],
    });

    const view = new EditorView({ state, parent: host });
    const updateScrollHeight = () => view.dom.style.setProperty("--editor-scroll-height", `${view.scrollDOM.clientHeight}px`);
    updateScrollHeight();
    const scrollSizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateScrollHeight);
    scrollSizeObserver?.observe(view.scrollDOM);
    // 对齐 textarea 的 scrollable 类：Notion 风格自动隐藏滚动条样式依赖它
    view.scrollDOM.classList.add("scrollable");
    viewRef.current = view;
    emittedRef.current = view.state.doc.toString();
    if (initial.handleRef) {
      initial.handleRef.current = buildHandle(viewRef);
    }

    return () => {
      scrollSizeObserver?.disconnect();
      // 句柄指向的仍是本 effect 创建的 view 才置空（严格模式双挂载安全）
      if (initial.handleRef && initial.handleRef.current?.getView() === view) {
        initial.handleRef.current = null;
      }
      view.destroy();
      viewRef.current = null;
    };
    // 挂载只跑一次：view 与扩展集在卸载前不重建（受控同步见下）
  }, []);

  // 外部 value 受控同步（design §3.1）：整体替换 + 光标 clamp。
  // 外部 value 变化（冲突回读/恢复/程序化 setContent）才 dispatch；
  // 自身编辑的回声经 resolveExternalSync 跳过，避免受控循环与光标跳动。
  useEffect(() => {
    const view = viewRef.current;
    if (!view) {
      return;
    }
    const nextValue = props.value;
    const docText = view.state.doc.toString();
    if (
      resolveExternalSync({
        value: nextValue,
        docText,
        lastEmitted: emittedRef.current,
        composing: view.composing,
      }) === "skip"
    ) {
      return;
    }
    const main = view.state.selection.main;
    const nextLength = nextValue.length;
    view.dispatch({
      changes: { from: 0, to: docText.length, insert: nextValue },
      selection: {
        anchor: Math.min(main.anchor, nextLength),
        head: Math.min(main.head, nextLength),
      },
    });
  }, [props.value]);

  // 宿主容器：无背景无边框（观感全部在 cmEditorTheme），尺寸由父级 flex 给
  return <>
    <div ref={hostRef} className="min-h-0 w-full flex-1" onClick={(event) => {
      const image = event.target instanceof HTMLImageElement ? event.target : null;
      if (!image?.closest(".cm-md-image")) return;
      event.stopPropagation();
      setPreviewImage({ src: image.currentSrc || image.src, label: image.alt || image.title });
    }} onContextMenu={(event) => {
      const view = viewRef.current;
      const image = event.target instanceof HTMLImageElement ? event.target : null;
      const widget = image?.closest(".cm-md-image");
      if (!view || !image || !widget) return;
      const position = view.posAtDOM(widget);
      let target: { from: number; to: number } | null = null;
      syntaxTree(view.state).iterate({ from: Math.max(0, position - 1), to: Math.min(view.state.doc.length, position + 1), enter(node) {
        if (node.name === "Image" && node.from <= position && node.to >= position) { target = { from: node.from, to: node.to }; return false; }
      } });
      if (!target) return;
      const { from, to } = target;
      event.preventDefault();
      setImageMenu({ x: event.clientX, y: event.clientY, from, to, raw: view.state.doc.sliceString(from, to), src: image.currentSrc || image.src });
    }} />
    {imageMenu && viewRef.current && <ImageContextMenu key={`${imageMenu.from}:${imageMenu.to}:${imageMenu.raw}`} target={imageMenu} view={viewRef.current} onClose={() => setImageMenu(null)} />}
    {previewImage && <ImagePreview src={previewImage.src} label={previewImage.label} onClose={() => setPreviewImage(null)} />}
  </>;
}
