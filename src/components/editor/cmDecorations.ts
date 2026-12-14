import { parseImageOptions, type ImageAlignment } from "../../lib/imageOptions";
/**
 * CM6 实时渲染装饰（二期 + 三期，Typora 观感，默认开启）：
 * - R5 行内语法样式：标题 H1–H4 分级行样式 + @lezer/highlight 令牌样式（见 cmTheme.ts）
 * - R6 图片内嵌 widget：外链直连 img、resource:// 复用现有预览通道（模块级按资源 id
 *   缓存解析结果）、`|尺寸` 约束宽高、懒加载（loading=lazy + 仅可视区建 widget）、
 *   加载失败占位框 + alt 文本、`#page=N` 降级为占位条（纯展示，无点击行为）
 * - R7 非当前行隐藏语法标记：粗斜体/行内码/删除线/高亮/链接/标题标记在光标与选区
 *   之外的行隐藏，只留内容；光标所在行整体恢复源码（该行图片也恢复源码形态）
 * - R8 围栏代码块整块底色、表格保持源码形态仅表头行加粗（语言标签着色走 highlight）
 * - R13 数学（三期）：正则装饰独立于语法树——inline `$…$` 同行配对 chip、
 *   block `$$…$$` 整块底色；配对语义与预览侧 markdown.ts 对齐（$ 后无空白、
 *   闭合 $ 后无数字，`$5 和 $10` 不误识别），代码上下文排除
 * - R14 打磨（三期）：列表标记着色 + 一级列表行悬挂缩进、引用块左竖线
 *
 * 约束：装饰只读不改文档——插件不派发任何 changes 事务（round-trip 安全，
 * 不影响列表命令/latex 补全/粘贴/插入信号）；计算核心
 * collectMarkdownDecorations / collectMathDecorations 是纯函数
 * （只依赖 lezer Tree + 文档字符串），可脱离 CM 环境独立断言；
 * 树装饰仅处理可视区（viewport），数学配对整文档扫描后按可视区过滤。
 *
 * `==高亮==`（stretch，已实现）：经 lang-markdown 扩展 API 注入自定义 inline
 * parser（mdHighlightExtension，见下方；不引新包），parser 产出
 * Highlight/HighlightMark 节点后与内建标记同路处理。
 * 图页 #page=N 的 widget 不做 PDF 嵌入渲染（维持二期限制）。
 */
import { syntaxTree, syntaxHighlighting } from "@codemirror/language";
import { EditorState, RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  WidgetType,
  type ViewUpdate,
} from "@codemirror/view";
import type { Tree } from "@lezer/common";
// 仅类型导入（编译期擦除，不产生对传递依赖的运行时引用）：
// MarkdownExtension/InlineContext 是 @codemirror/lang-markdown 的扩展 API 入参类型
import type { InlineContext, MarkdownExtension } from "@lezer/markdown";
import { api } from "../../lib/api";
import { collectFootnotes } from "../../lib/footnotes";
import { blockSpacing } from "./cmBlockSpacing";
import { cmLivePreviewTheme, cmMarkdownHighlight } from "./cmTheme";

// ---------------------------------------------------------------------------
// 纯数据规格：装饰计算结果与 CM 类型解耦，可独立测试
// ---------------------------------------------------------------------------

/** 文档偏移闭区间 [from, to]（to 含最后一个字符） */
export interface OffsetRange {
  from: number;
  to: number;
}

export type HeadingLevel = 1 | 2 | 3 | 4;

/** 图片 widget 的渲染信息（来源分类 + 展示参数） */
export type MdImageSpec =
  | { type: "external"; src: string; alt: string; width?: number; height?: number; widthPercent?: number; align?: ImageAlignment }
  | { type: "resource"; resourceId: string; alt: string; width?: number; height?: number; widthPercent?: number; align?: ImageAlignment }
  | { type: "page"; resourceId: string; page: number; alt: string; width?: number; height?: number; widthPercent?: number; align?: ImageAlignment };

/**
 * 单条装饰规格（纯数据）：
 * - replace：隐藏该区间文本（R7 标记隐藏；区段必为单行内非空区间）
 * - image：整段替换为图片 widget（R6；仅非活跃行）
 * - style：行内 mark 样式类（R5 行内代码 chip、R13 数学 chip、R14 列表标记/
 *   高亮内容；活跃行也保留）
 * - heading-line / code-line / table-header-line / math-line / blockquote-line /
 *   list-line：行级装饰类（R5/R8/R13/R14；活跃行也保留，同一行多种类合并）
 */
export type MdDecorationSpec =
  | { kind: "replace"; from: number; to: number }
  | { kind: "bullet"; from: number; to: number }
  | { kind: "ordered-marker"; from: number; to: number; number: number }
  | { kind: "footnote"; from: number; to: number; number: number; text: string; definition: boolean }
  | { kind: "image"; from: number; to: number; image: MdImageSpec; active?: boolean }
  | { kind: "style"; from: number; to: number; cls: string }
  | { kind: "heading-line"; from: number; to: number; level: HeadingLevel }
  | { kind: "code-line"; from: number; to: number; lineNumber?: number }
  | { kind: "table-header-line"; from: number; to: number }
  | { kind: "math-line"; from: number; to: number }
  | { kind: "blockquote-line"; from: number; to: number }
  | { kind: "list-line"; from: number; to: number };

/** 与 lib/markdown.ts 的 RESOURCE_LINK_HREF_RE 等价（该文件只读，这里按同形正则复刻） */
const RESOURCE_HREF_RE = /^resource:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
/** 图页后缀：resource://<uuid>#page=N（与 lib/markdown.ts 同形） */
const PAGE_SUFFIX_RE = /#page=([1-9]\d{0,6})$/;
const EXTERNAL_HTTP_SRC_RE = /^https?:\/\//i;
const DATA_IMAGE_SRC_RE = /^data:image\//i;
const DATA_SVG_SRC_RE = /^data:image\/svg\+xml/i;

/** lezer 节点名 → 标题分级（本应用解析器只支持 H1–H4，H5/H6 无分级行样式） */
const HEADING_LEVEL_BY_NODE: Record<string, HeadingLevel> = {
  ATXHeading1: 1,
  ATXHeading2: 2,
  ATXHeading3: 3,
  ATXHeading4: 4,
};

const INLINE_CODE_CLASS = "cm-md-inlinecode";
/** R13 行内公式 chip（mono + accent，正则装饰来源） */
const MATH_INLINE_CLASS = "cm-md-math-inline";
/** R14 stretch：`==高亮==` 内容 chip（预览侧 bg-highlight/85 对齐） */
const HIGHLIGHT_CLASS = "cm-md-inlinehighlight";
/** 行内 HTML 下划线 `<u>`/`<ins>` 内容样式（预览侧 <u> 对齐） */
const UNDERLINE_CLASS = "cm-md-underline";
/** R14 列表标记（bullet/序号）着色 */
const LIST_MARK_CLASS = "cm-md-listmark";

/**
 * 按文档字符串求 pos 所在行边界（不含换行符）。以 indexOf/lastIndexOf 实现，
 * 复杂度 O(所在行长度)，不做全文档扫描。
 */
function lineBoundsAt(doc: string, pos: number): OffsetRange {
  const bounded = Math.max(0, Math.min(pos, doc.length));
  const from = doc.lastIndexOf("\n", bounded - 1) + 1;
  const newline = doc.indexOf("\n", bounded);
  return { from, to: newline === -1 ? doc.length : newline };
}

/** 区间 [from, to) 是否落在单行内（跨行构造整体降级为源码形态） */
function isSingleLine(doc: string, from: number, to: number): boolean {
  if (to <= from) {
    return true;
  }
  return to - 1 <= lineBoundsAt(doc, from).to;
}

/** 节点区间 [from, to) 是否与活跃行（光标/选区所在行）相交 */
function touchesActiveRange(
  from: number,
  to: number,
  activeLineRanges: readonly OffsetRange[],
): boolean {
  for (const range of activeLineRanges) {
    if (from <= range.to && to > range.from) {
      return true;
    }
  }
  return false;
}

/**
 * 解析图片 URL 与 alt 标签 → widget 渲染信息。
 * 分类语义对齐 lib/markdown.ts 的 parseInline：
 * resource://（可带 #page=N）→ resource/page；http(s):// 与 data:image/*（非 svg）
 * → external；其余（相对路径/其它协议/带页码的外链）→ null（保持源码形态）。
 */
export function classifyImage(urlText: string, rawLabel: string): MdImageSpec | null {
  const { alt, width, height, widthPercent, align } = parseImageOptions(rawLabel);

  const pageMatch = PAGE_SUFFIX_RE.exec(urlText);
  const base = pageMatch ? urlText.slice(0, pageMatch.index) : urlText;
  const resourceMatch = RESOURCE_HREF_RE.exec(base);
  const resourceId = resourceMatch?.[1];
  if (resourceId !== undefined) {
    const id = resourceId.toLowerCase();
    if (pageMatch) {
      const page = Number(pageMatch[1]);
      if (Number.isFinite(page)) {
        return { type: "page", resourceId: id, page, alt, width, height, widthPercent, align };
      }
    }
    return { type: "resource", resourceId: id, alt, width, height, widthPercent, align };
  }
  if (pageMatch !== null) {
    return null; // 图页后缀仅对 resource:// 生效（与解析器语义一致）
  }
  if (EXTERNAL_HTTP_SRC_RE.test(urlText)) {
    return { type: "external", src: urlText, alt, width, height, widthPercent, align };
  }
  if (DATA_IMAGE_SRC_RE.test(urlText) && !DATA_SVG_SRC_RE.test(urlText)) {
    return { type: "external", src: urlText, alt, width, height, widthPercent, align };
  }
  return null;
}

// ---------------------------------------------------------------------------
// `==高亮==` 内联解析扩展（三期 R14 stretch）：lang-markdown 扩展 API，
// 不引新包。delimiters 机制与 lezer-markdown 官方 GFM 删除线示例同构——
// 解析后 Highlight / HighlightMark 成为真实语法树节点，由下方树遍历与
// 内建标记（EmphasisMark 等）同路处理（隐藏 + chip）。
// ---------------------------------------------------------------------------

/** `==` 定界符：两枚标记之间的内容 resolve 为 Highlight，标记本体 HighlightMark */
const HIGHLIGHT_DELIM = { resolve: "Highlight", mark: "HighlightMark" };

export const mdHighlightExtension: MarkdownExtension = {
  defineNodes: [{ name: "Highlight" }, { name: "HighlightMark" }],
  parseInline: [
    {
      name: "Highlight",
      parse(cx: InlineContext, next: number, pos: number): number {
        if (next !== 61 /* '=' */ || cx.char(pos + 1) !== 61) {
          return -1;
        }
        return cx.addDelimiter(HIGHLIGHT_DELIM, pos, pos + 2, true, true);
      },
      after: "Emphasis",
    },
  ],
};

// ---------------------------------------------------------------------------
// 纯计算核心：语法树 + 文档字符串 → 装饰规格（可独立断言）
// ---------------------------------------------------------------------------

/**
 * 计算可视区 [from, to) 的装饰规格（R5–R8）。
 * 纯函数：不改文档、不依赖编辑器实例。活跃行（光标/选区所在行）上的隐藏类
 * 装饰被抑制（恢复源码），行级与 mark 样式类保留（编辑时观感不跳变）。
 */
export function collectMarkdownDecorations(params: {
  tree: Tree;
  doc: string;
  from: number;
  to: number;
  activeLineRanges: readonly OffsetRange[];
  selectionRanges?: readonly OffsetRange[];
}): MdDecorationSpec[] {
  const specs: MdDecorationSpec[] = [];
  const orderedNumbers = new Map<number, number>();
  const { doc, activeLineRanges } = params;
  const from = Math.max(0, params.from);
  const to = Math.min(doc.length, params.to);
  if (from >= to) {
    return specs;
  }

  const pushReplace = (specFrom: number, specTo: number): void => {
    if (specTo > specFrom) {
      specs.push({ kind: "replace", from: specFrom, to: specTo });
    }
  };

  params.tree.iterate({
    from,
    to,
    enter: (nodeRef) => {
      const name = nodeRef.name;

      if (name === "OrderedList") {
        let number = 0;
        let previousEnd = -1;
        for (let item = nodeRef.node.firstChild; item; item = item.nextSibling) {
          if (item.name !== "ListItem") continue;
          if (previousEnd >= 0 && /\n[ \t]*\n/.test(doc.slice(previousEnd, item.from))) number = 0;
          number += 1;
          const marker = item.firstChild;
          if (marker?.name === "ListMark") orderedNumbers.set(marker.from, number);
          previousEnd = item.to;
        }
      }

      // R5：标题 H1–H4 分级行样式（行级，光标行也保留）
      const level = HEADING_LEVEL_BY_NODE[name];
      if (level !== undefined) {
        const line = lineBoundsAt(doc, nodeRef.from);
        specs.push({ kind: "heading-line", from: line.from, to: line.to, level });
        return;
      }

      // R7：标题 # 标记隐藏（含 H5/H6 与 Setext 下划线；光标行恢复可见）
      if (name === "HeaderMark") {
        if (touchesActiveRange(nodeRef.from, nodeRef.to, activeLineRanges)) {
          return;
        }
        // 连带吞掉 # 后的空白，观感与预览一致（标记与内容间不留空档）；带上限防长空白
        let end = nodeRef.to;
        while (end < doc.length && end - nodeRef.to < 16 && (doc[end] === " " || doc[end] === "\t")) {
          end += 1;
        }
        pushReplace(nodeRef.from, end);
        return;
      }

      // R8：围栏代码块整块底色（含围栏行）；子节点 CodeMark 不隐藏（保持源码形态）
      if (name === "FencedCode") {
        const last = nodeRef.to - 1;
        let pos = nodeRef.from;
        let codeLineNumber = 0;
        while (pos <= last) {
          const line = lineBoundsAt(doc, pos);
          const isOpening = pos === nodeRef.from;
          const isClosing = line.to >= last && /^\s*(`{3,}|~{3,})\s*$/.test(doc.slice(line.from, line.to));
          if (!isOpening && !isClosing) codeLineNumber += 1;
          specs.push({ kind: "code-line", from: line.from, to: line.to, lineNumber: !isOpening && !isClosing ? codeLineNumber : undefined });
          if (line.to >= last) {
            break;
          }
          pos = line.to + 1;
        }
        return;
      }

      // R14：引用块整块左竖线（Blockquote 多行逐行加行类；子节点继续遍历，
      // 引用内的标题等仍会产出各自行类，行类合并见装饰构建）
      if (name === "Blockquote") {
        const last = nodeRef.to - 1;
        let pos = nodeRef.from;
        while (pos <= last) {
          const line = lineBoundsAt(doc, pos);
          specs.push({ kind: "blockquote-line", from: line.from, to: line.to });
          if (line.to >= last) {
            break;
          }
          pos = line.to + 1;
        }
        return;
      }

      if (name === "QuoteMark" && !touchesActiveRange(nodeRef.from, nodeRef.to, activeLineRanges)) {
        let end = nodeRef.to;
        if (doc[end] === " ") end += 1;
        pushReplace(nodeRef.from, end);
        return;
      }

      // R8：表头行加粗着色（表格其余行保持源码形态，不误伤）
      if (name === "TableHeader") {
        const line = lineBoundsAt(doc, nodeRef.from);
        specs.push({ kind: "table-header-line", from: line.from, to: line.to });
        return;
      }

      // R14：列表标记（bullet/序号）着色 + 一级列表行悬挂缩进
      //（标记顶格时整行加 list-line 类，续行经 CSS 2ch 对齐到内容起点）
      if (name === "ListMark") {
        const marker = doc.slice(nodeRef.from, nodeRef.to);
        if (/^[-+*]$/.test(marker) && !touchesActiveRange(nodeRef.from, nodeRef.to, activeLineRanges)) {
          specs.push({ kind: "bullet", from: nodeRef.from, to: nodeRef.to });
        } else if (/^\d+\.$/.test(marker) && nodeRef.node.parent?.parent?.name === "OrderedList" && !(params.selectionRanges ?? activeLineRanges).some((range) => range.from <= nodeRef.to && range.to >= nodeRef.from)) {
          const number = orderedNumbers.get(nodeRef.from) ?? 1;
          specs.push({ kind: "ordered-marker", from: nodeRef.from, to: nodeRef.to, number });
        } else {
          specs.push({ kind: "style", cls: LIST_MARK_CLASS, from: nodeRef.from, to: nodeRef.to });
        }
        const line = lineBoundsAt(doc, nodeRef.from);
        if (nodeRef.from === line.from) {
          specs.push({ kind: "list-line", from: line.from, to: line.to });
        }
        return;
      }

      // R7：粗体/斜体/删除线/高亮标记隐藏（EmphasisMark 同时覆盖 * 与 **；
      // HighlightMark 为 mdHighlightExtension 注入的 == 标记）
      if (name === "EmphasisMark" || name === "StrikethroughMark" || name === "HighlightMark") {
        if (!touchesActiveRange(nodeRef.from, nodeRef.to, activeLineRanges)) {
          pushReplace(nodeRef.from, nodeRef.to);
        }
        return;
      }

      // R7：行内代码反引号隐藏——仅 InlineCode 内的 CodeMark（围栏 ``` 必须保留）
      if (name === "CodeMark") {
        if (nodeRef.node.parent?.name !== "InlineCode") {
          return;
        }
        if (!touchesActiveRange(nodeRef.from, nodeRef.to, activeLineRanges)) {
          pushReplace(nodeRef.from, nodeRef.to);
        }
        return;
      }

      // R5：行内代码内容底色 chip（样式类，光标行也保留，避免编辑跳变）
      if (name === "InlineCode") {
        const node = nodeRef.node;
        let firstMarkTo = -1;
        let lastMarkFrom = -1;
        for (let child = node.firstChild; child !== null; child = child.nextSibling) {
          if (child.name === "CodeMark") {
            if (firstMarkTo === -1) {
              firstMarkTo = child.to;
            }
            lastMarkFrom = child.from;
          }
        }
        if (firstMarkTo !== -1 && lastMarkFrom > firstMarkTo) {
          specs.push({ kind: "style", cls: INLINE_CODE_CLASS, from: firstMarkTo, to: lastMarkFrom });
        }
        return;
      }

      // R14 stretch：`==高亮==` 内容底色 chip（样式只套两枚 == 之间的内容，
      // 标记本体走 R7 隐藏；光标行也保留，避免编辑跳变）
      if (name === "Highlight") {
        const node = nodeRef.node;
        let firstMarkTo = -1;
        let lastMarkFrom = -1;
        for (let child = node.firstChild; child !== null; child = child.nextSibling) {
          if (child.name === "HighlightMark") {
            if (firstMarkTo === -1) {
              firstMarkTo = child.to;
            }
            lastMarkFrom = child.from;
          }
        }
        if (firstMarkTo !== -1 && lastMarkFrom > firstMarkTo) {
          specs.push({ kind: "style", cls: HIGHLIGHT_CLASS, from: firstMarkTo, to: lastMarkFrom });
        }
        return;
      }

      // R7：链接只留 label——隐藏 LinkMark 与 URL/LinkTitle（label 之间的文本保留）
      if (name === "Link") {
        // Lezer 可能将相邻脚注识别为一个跨文本的引用链接，不能隐藏其括号，
        // 否则会与脚注自身的替换装饰重叠，导致编号残留或消失。
        if (collectFootnotes(doc).references.some((ref) => ref.from >= nodeRef.from && ref.to <= nodeRef.to)) return false;
        const node = nodeRef.node;
        let firstMarkTo = -1;
        let secondMarkFrom = -1;
        const hideRanges: OffsetRange[] = [];
        for (let child = node.firstChild; child !== null; child = child.nextSibling) {
          if (child.name === "LinkMark") {
            hideRanges.push({ from: child.from, to: child.to });
            if (firstMarkTo === -1) {
              firstMarkTo = child.to;
              continue;
            }
            if (secondMarkFrom === -1) {
              secondMarkFrom = child.from;
            }
          } else if (child.name === "URL" || child.name === "LinkTitle") {
            hideRanges.push({ from: child.from, to: child.to });
          }
        }
        // 无 label 的形态不隐藏，避免整段内容消失（Autolink/裸 URL 不是 Link 节点，
        // 天然不进本分支）
        const selections = params.selectionRanges ?? activeLineRanges;
        const linkIsActive = selections.some((range) => range.from === range.to
          ? range.from >= nodeRef.from && range.from < nodeRef.to
          : range.from < nodeRef.to && range.to > nodeRef.from);
        if (secondMarkFrom > firstMarkTo && !linkIsActive) {
          for (const range of hideRanges) {
            pushReplace(range.from, range.to);
          }
        }
        return;
      }

      // R6：图片 widget（非活跃行 + 单行 + 可渲染来源；活跃行图片恢复源码形态）
      if (name === "Image") {
        if (!isSingleLine(doc, nodeRef.from, nodeRef.to)) {
          return;
        }
        const node = nodeRef.node;
        let firstMarkTo = -1;
        let secondMarkFrom = -1;
        let urlText: string | null = null;
        for (let child = node.firstChild; child !== null; child = child.nextSibling) {
          if (child.name === "LinkMark") {
            if (firstMarkTo === -1) {
              firstMarkTo = child.to;
              continue;
            }
            if (secondMarkFrom === -1) {
              secondMarkFrom = child.from;
            }
          } else if (child.name === "URL") {
            urlText = doc.slice(child.from, child.to);
          }
        }
        if (urlText === null || firstMarkTo === -1 || secondMarkFrom < firstMarkTo) {
          return;
        }
        const image = classifyImage(urlText, doc.slice(firstMarkTo, secondMarkFrom));
        if (image !== null) {
          const selections = params.selectionRanges ?? activeLineRanges;
          const active = selections.some((range) => range.from === range.to
            ? range.from >= nodeRef.from && range.from <= nodeRef.to
            : range.from < nodeRef.to && range.to > nodeRef.from);
          specs.push({ kind: "image", from: nodeRef.from, to: nodeRef.to, image, active });
        }
        return;
      }
    },
  });

  const underlineExcluded: OffsetRange[] = [];
  params.tree.iterate({
    from,
    to,
    enter: (nodeRef) => {
      if (nodeRef.name === "InlineCode" || nodeRef.name === "FencedCode" || nodeRef.name === "CodeBlock") {
        underlineExcluded.push({ from: nodeRef.from, to: nodeRef.to });
      }
    },
  });
  specs.push(...collectUnderlineSpecs({ doc, from, to, excluded: underlineExcluded, activeLineRanges }));

  return specs;
}

/**
 * 行内 HTML 下划线（`<u>…</u>` / `<ins>…</ins>`）：隐藏标签并给内容加下划线。
 * 标签文本不是 lezer 语法节点，故按文本配对扫描；行内代码/代码块内跳过；
 * 光标所在行的标签保留可见（与 R7 标记隐藏一致）。
 */
function collectUnderlineSpecs(params: {
  doc: string;
  from: number;
  to: number;
  excluded: readonly OffsetRange[];
  activeLineRanges: readonly OffsetRange[];
}): MdDecorationSpec[] {
  const specs: MdDecorationSpec[] = [];
  const { doc, from, to, excluded, activeLineRanges } = params;
  const slice = doc.slice(from, to);
  const tokenRe = /<(\/?)(u|ins)>/gi;
  const stack: { name: string; start: number; end: number }[] = [];
  let match: RegExpExecArray | null = null;
  while ((match = tokenRe.exec(slice)) !== null) {
    const start = from + match.index;
    const end = start + match[0].length;
    if (overlapsAny({ from: start, to: end }, excluded)) {
      continue;
    }
    const name = (match[2] ?? "").toLowerCase();
    if (match[1] === "") {
      stack.push({ name, start, end });
      continue;
    }
    let openIndex = -1;
    for (let index = stack.length - 1; index >= 0; index -= 1) {
      if (stack[index]?.name === name) {
        openIndex = index;
        break;
      }
    }
    const open = openIndex >= 0 ? stack.splice(openIndex, 1)[0] : undefined;
    if (open === undefined) {
      continue;
    }
    if (open.end < start) {
      specs.push({ kind: "style", cls: UNDERLINE_CLASS, from: open.end, to: start });
    }
    if (!touchesActiveRange(open.start, open.end, activeLineRanges)) {
      specs.push({ kind: "replace", from: open.start, to: open.end });
    }
    if (!touchesActiveRange(start, end, activeLineRanges)) {
      specs.push({ kind: "replace", from: start, to: end });
    }
  }
  return specs;
}

// ---------------------------------------------------------------------------
// 数学装饰纯计算（三期 R13）：正则识别 inline `$…$` / block `$$…$$`，
// 独立于语法树（与二期树装饰来源不同、区间不重叠校验见构建层）。
// 纯函数可独立断言；整文档配对，调用方按可视区过滤。
// ---------------------------------------------------------------------------

/** 数学区间规格：inline 同行配对 chip / block 整块行区间（`$$` 开行至闭行） */
export interface MdMathSpec {
  kind: "inline" | "block";
  from: number;
  to: number;
}

/**
 * 行内公式配对（与 lib/markdown.ts 预览侧同语义）：
 * - `$` 后必须紧跟非空白且非 `$`（` 价格 $5` 与 `$$` 块标记不误识别）
 * - 闭合 `$` 后不能紧跟数字（Pandoc 规则：`$5 和 $10` 的首个 `$` 不作闭合）
 * - 配对不跨行；`\$` 转义不参与
 */
const INLINE_MATH_RE = /\$([^\s$][^$\n]*?)\$(?!\d)/g;

/** 数学识别需跳过的语法树节点（围栏/缩进代码块、行内码、HTML 块与注释） */
const MATH_EXCLUDED_NODES = new Set([
  "FencedCode",
  "CodeBlock",
  "InlineCode",
  "HTMLBlock",
  "Comment",
]);

function overlapsAny(range: OffsetRange, ranges: readonly OffsetRange[]): boolean {
  for (const other of ranges) {
    if (range.from < other.to && range.to > other.from) {
      return true;
    }
  }
  return false;
}

/** 收集树中应排除数学识别的节点区间（代码/行内码/HTML），供 collectMathDecorations 用 */
export function collectCodeLikeRanges(
  tree: Tree,
  from: number,
  to: number,
): OffsetRange[] {
  const ranges: OffsetRange[] = [];
  tree.iterate({
    from,
    to,
    enter: (nodeRef) => {
      if (MATH_EXCLUDED_NODES.has(nodeRef.name)) {
        ranges.push({ from: nodeRef.from, to: nodeRef.to });
      }
    },
  });
  return ranges;
}

/** `$$` 开行配对闭行：同行闭合（`$$ x $$`）或其后首个 trim 后恰为 `$$` 的行；未闭合不成块 */
function matchMathBlock(lines: string[], openIndex: number): { closeIndex: number } | null {
  const open = lines[openIndex]?.trim() ?? "";
  const rest = open.slice(2);
  const sameLineClose = rest.indexOf("$$");
  if (sameLineClose !== -1) {
    // `$$$$`（空块）不视为成块内容，降级为无装饰
    return rest.slice(0, sameLineClose).trim() !== "" ? { closeIndex: openIndex } : null;
  }
  for (let k = openIndex + 1; k < lines.length; k += 1) {
    if (lines[k]?.trim() === "$$") {
      return { closeIndex: k };
    }
  }
  return null;
}

/**
 * 整文档扫描数学区间（三期 R13）。纯函数：输入文档字符串 + 代码类排除区间，
 * 输出 inline/block 规格。块内行与代码上下文中的 `$` 不识别；转义 `\$` 跳过。
 */
export function collectMathDecorations(params: {
  doc: string;
  excludedRanges?: readonly OffsetRange[];
}): MdMathSpec[] {
  const lines = params.doc.split("\n");
  const excluded = params.excludedRanges ?? [];
  const specs: MdMathSpec[] = [];
  // 各行起始偏移（用于块闭合行定位）
  const lineStarts: number[] = [];
  {
    let pos = 0;
    for (const line of lines) {
      lineStarts.push(pos);
      pos += line.length + 1;
    }
  }
  let consumedUntil = -1; // 块公式已覆盖到的行号（含），其间不做 inline 识别
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) {
      continue;
    }
    if (index <= consumedUntil) {
      continue;
    }
    const trimmed = line.trim();
    if (trimmed.startsWith("$$")) {
      const block = matchMathBlock(lines, index);
      if (block !== null) {
        const closeLine = lines[block.closeIndex] ?? "";
        const from = lineStarts[index] ?? 0;
        const to = (lineStarts[block.closeIndex] ?? 0) + closeLine.length;
        if (!overlapsAny({ from, to }, excluded)) {
          specs.push({ kind: "block", from, to });
        }
        consumedUntil = block.closeIndex;
        continue;
      }
      // 未闭合：该行继续走 inline 扫描（`$$` 形态天然不会被 inline 正则命中）
    }
    INLINE_MATH_RE.lastIndex = 0;
    let match = INLINE_MATH_RE.exec(line);
    while (match !== null) {
      const from = (lineStarts[index] ?? 0) + match.index;
      const to = from + match[0].length;
      const escaped = from > 0 && params.doc[from - 1] === "\\";
      if (!escaped && !overlapsAny({ from, to }, excluded)) {
        specs.push({ kind: "inline", from, to });
      }
      match = INLINE_MATH_RE.exec(line);
    }
  }
  return specs;
}

// ---------------------------------------------------------------------------
// resource:// 预览解析（R6）：promise 形式调同一 api，模块级按资源 id 缓存
// ---------------------------------------------------------------------------

const resourceImageSrcCache = new Map<string, Promise<string | null>>();

function loadResourceImageSrc(resourceId: string): Promise<string | null> {
  const cached = resourceImageSrcCache.get(resourceId);
  if (cached) {
    return cached;
  }
  const promise = api
    .readResourcePreview(resourceId)
    .then((preview) => {
      // 与 MarkdownPreview ResourceMarkdownImage 同一解析方式：优先流式 URL，
      // 否则 base64 → data URL；非 image 分类（如占位引用了 pdf 资源）返回 null
      if (preview.kind !== "image") {
        return null;
      }
      if (preview.previewUrl !== undefined && preview.previewUrl !== "") {
        return preview.previewUrl;
      }
      return preview.dataBase64 !== undefined && preview.dataBase64 !== ""
        ? `data:${preview.mimeType};base64,${preview.dataBase64}`
        : null;
    })
    .catch(() => {
      // 资料缺失/读取失败：占位框展示（缓存本次结果，避免反复发起 IPC）
      return null;
    });
  resourceImageSrcCache.set(resourceId, promise);
  return promise;
}

// ---------------------------------------------------------------------------
// 图片 widget（R6）：纯 DOM，不可编辑；eq 避免无谓重建
// ---------------------------------------------------------------------------

function imageSpecEquals(a: MdImageSpec, b: MdImageSpec): boolean {
  if (a.type !== b.type || a.alt !== b.alt || a.width !== b.width || a.height !== b.height || a.widthPercent !== b.widthPercent || a.align !== b.align) {
    return false;
  }
  if (a.type === "external" && b.type === "external") {
    return a.src === b.src;
  }
  if ((a.type === "resource" || a.type === "page") && (b.type === "resource" || b.type === "page")) {
    return (
      a.resourceId === b.resourceId &&
      (a.type !== "page" || b.type !== "page" || a.page === b.page)
    );
  }
  return false;
}

/** 加载中/失败占位框（失败态红描边 + alt 文本） */
function buildImagePlaceholder(image: MdImageSpec, failed: boolean): HTMLElement {
  const box = document.createElement("span");
  box.className = failed
    ? "cm-md-image-placeholder cm-md-image-placeholder--failed"
    : "cm-md-image-placeholder";
  const label =
    image.alt !== ""
      ? image.alt
      : image.type === "external"
        ? image.src
        : image.resourceId;
  box.textContent = failed ? `图片加载失败（${label}）` : `正在加载图片…（${label}）`;
  return box;
}

/** 图页占位条（#page=N 纯展示；编辑态不做 PDF 嵌入，点击行为不做） */
function buildPageBar(page: number, alt: string): HTMLElement {
  const bar = document.createElement("span");
  bar.className = "cm-md-page";
  bar.textContent = alt !== "" ? `📄 第 ${page} 页 · ${alt}` : `📄 第 ${page} 页`;
  return bar;
}

function buildImageElement(image: MdImageSpec, src: string): HTMLImageElement {
  const img = document.createElement("img");
  img.src = src;
  img.alt = image.alt;
  img.title = image.alt || (image.type === "external" ? image.src : `resource://${image.resourceId}`);
  img.style.cursor = "zoom-in";
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  img.setAttribute("aria-label", `放大图片 ${img.title}`);
  img.addEventListener("mousedown", (event) => { if (event.button === 0) { event.preventDefault(); event.stopPropagation(); } });
  img.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); img.click(); }
  });
  img.loading = "lazy"; // 懒加载（配合仅可视区建 widget，视口外不发起解析）
  img.draggable = false;
  if (image.widthPercent !== undefined) img.style.width = "100%";
  img.referrerPolicy = "no-referrer"; // 对齐预览的防蹭链设置
  if (image.width !== undefined) {
    img.width = image.width;
  }
  if (image.height !== undefined) {
    img.height = image.height;
  }
  img.addEventListener("error", () => {
    // 外链加载失败：就地换占位框（resource 失败在解析 promise 里处理）
    img.replaceWith(buildImagePlaceholder(image, true));
  });
  return img;
}

class MdImageWidget extends WidgetType {
  constructor(readonly image: MdImageSpec, readonly active = false) {
    super();
  }

  /** 规格不变即复用既有 DOM（避免选区移动反复重建/重新解析） */
  eq(other: WidgetType): boolean {
    return other instanceof MdImageWidget && imageSpecEquals(this.image, other.image) && this.active === other.active;
  }

  toDOM(_view: EditorView): HTMLElement {
    const image = this.image;
    const wrap = document.createElement("span");
    wrap.className = this.active ? "cm-md-image cm-md-image--active" : "cm-md-image";
    // 交互保护：widget 节点不可编辑（R6）
    wrap.setAttribute("contenteditable", "false");
    if (image.widthPercent !== undefined) wrap.style.width = `${image.widthPercent}%`;
    if (image.align !== undefined) {
      wrap.style.display = "block";
      wrap.style.width = image.widthPercent !== undefined ? `${image.widthPercent}%` : "fit-content";
      wrap.style.marginLeft = image.align === "left" ? "0" : "auto";
      wrap.style.marginRight = image.align === "right" ? "0" : "auto";
    }

    if (image.type === "page") {
      wrap.appendChild(buildPageBar(image.page, image.alt));
      return wrap;
    }
    if (image.type === "external") {
      wrap.appendChild(buildImageElement(image, image.src));
      return wrap;
    }

    // resource://：先挂加载占位，异步解析成功换 img、失败换失败占位
    const placeholder = buildImagePlaceholder(image, false);
    wrap.appendChild(placeholder);
    let disposed = false;
    this.dispose = () => {
      disposed = true;
    };
    void loadResourceImageSrc(image.resourceId).then((src) => {
      if (disposed || !wrap.isConnected) {
        return; // widget 已销毁：不触碰游离 DOM
      }
      placeholder.replaceWith(
        src !== null ? buildImageElement(image, src) : buildImagePlaceholder(image, true),
      );
    });
    return wrap;
  }

  destroy(): void {
    this.dispose?.();
    this.dispose = undefined;
  }

  private dispose?: () => void;
}

// ---------------------------------------------------------------------------
// ViewPlugin：可视区装饰构建与增量更新（R7 核心）
// ---------------------------------------------------------------------------

/** 主选区/多选区覆盖到的所有行（行边界闭区间）；装饰随选区恢复源码 */
function collectActiveLineRanges(state: EditorState): OffsetRange[] {
  const doc = state.doc;
  const ranges: OffsetRange[] = [];
  for (const selection of state.selection.ranges) {
    const lo = Math.min(selection.from, selection.to);
    const hi = Math.max(selection.from, selection.to);
    const first = doc.lineAt(lo);
    const last = doc.lineAt(hi);
    if (first.number === last.number) {
      ranges.push({ from: first.from, to: first.to });
      continue;
    }
    for (let lineNo = first.number; lineNo <= last.number; lineNo += 1) {
      const line = doc.line(lineNo);
      ranges.push({ from: line.from, to: line.to });
    }
  }
  return ranges;
}

/** 内容装饰子集（replace/image/style）——行级装饰在构建层先行按行合并 */
type MdContentSpec = Extract<
  MdDecorationSpec,
  { kind: "replace" | "image" | "style" | "bullet" | "ordered-marker" | "footnote" }
>;

class MdBulletWidget extends WidgetType {
  toDOM(): HTMLElement {
    const bullet = document.createElement("span");
    bullet.className = "cm-md-listmark";
    bullet.textContent = "•";
    bullet.setAttribute("aria-hidden", "true");
    return bullet;
  }
}

class MdOrderedMarkerWidget extends WidgetType {
  constructor(readonly number: number) { super(); }
  eq(other: MdOrderedMarkerWidget): boolean { return this.number === other.number; }
  toDOM(): HTMLElement {
    const marker = document.createElement("span");
    marker.className = "cm-md-listmark";
    marker.textContent = `${this.number}.`;
    return marker;
  }
}

class MdFootnoteWidget extends WidgetType {
  constructor(readonly number: number, readonly text: string, readonly definition: boolean) { super(); }
  eq(other: MdFootnoteWidget): boolean { return this.number === other.number && this.text === other.text && this.definition === other.definition; }
  toDOM(): HTMLElement {
    const wrapper = document.createElement("span");
    wrapper.className = "footnote-reference cm-footnote-reference";
    const label = document.createElement(this.definition ? "span" : "sup");
    label.textContent = `[${this.number}]${this.definition ? ":" : ""}`;
    wrapper.appendChild(label);
    if (!this.definition) {
      const tooltip = document.createElement("span");
      tooltip.className = "footnote-tooltip";
      tooltip.setAttribute("role", "tooltip");
      tooltip.textContent = this.text;
      wrapper.appendChild(tooltip);
      wrapper.setAttribute("aria-label", `脚注 ${this.number}：${this.text}`);
      wrapper.tabIndex = 0;
    }
    return wrapper;
  }
}

/**
 * 内容装饰（replace/image/style）插入顺序须与 CM startSide 排序一致：
 * replace(5e8-1) → mark(5e8)。行级装饰不再走此排序——它们先按行合并成
 * 单条多类 line 装饰，再与内容装饰按 (from, side) 归并流插入（见下）。
 */
function specOrder(spec: MdContentSpec): 1 | 2 {
  switch (spec.kind) {
    case "replace":
    case "image":
    case "bullet":
    case "ordered-marker":
    case "footnote":
      return 1;
    case "style":
      return 2;
  }
}

function compareSpecs(a: MdContentSpec, b: MdContentSpec): number {
  const aFrom = a.kind === "image" && a.active ? a.to : a.from;
  const bFrom = b.kind === "image" && b.active ? b.to : b.from;
  if (aFrom !== bFrom) {
    return aFrom - bFrom;
  }
  const orderDiff = specOrder(a) - specOrder(b);
  if (orderDiff !== 0) {
    return orderDiff;
  }
  return a.to - b.to;
}

/** 遍历 [from, to] 覆盖的每一行（行边界闭区间，不含换行符） */
function forEachLineIn(
  doc: string,
  from: number,
  to: number,
  visit: (range: OffsetRange) => void,
): void {
  let pos = from;
  while (pos <= to) {
    const line = lineBoundsAt(doc, pos);
    visit(line);
    if (line.to >= to) {
      return;
    }
    pos = line.to + 1;
  }
}

/** 数学块/引用块等整块区间展开为逐行区间 */
function expandLines(doc: string, from: number, to: number): OffsetRange[] {
  const ranges: OffsetRange[] = [];
  forEachLineIn(doc, from, to, (line) => {
    ranges.push(line);
  });
  return ranges;
}

/**
 * 整可视区重算（design §3.5：允许整可视区重算——树装饰只对 visibleRanges
 * 与语法树可视部分 iterate；三期数学正则装饰整文档配对后按可视区过滤）。
 * 行级类按行合并（同一行可同时命中引用块+标题等），replace 互斥防护不变。
 */
function buildLivePreviewDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const docText = view.state.doc.toString(); // 单次提取，纯核心按 offset 切片
  const tree = syntaxTree(view.state); // 语法树读取缓存化：单次获取（CM 内部增量缓存）
  const activeLineRanges = collectActiveLineRanges(view.state);

  const specs: MdDecorationSpec[] = [];
  if (footnoteCacheText !== docText) { footnoteCacheText = docText; footnoteCache = collectFootnotes(docText); }
  const definitions = new Map<string, (typeof footnoteCache.definitions)[number]>();
  for (const item of footnoteCache.definitions) if (!definitions.has(item.id)) definitions.set(item.id, item);
  for (const ref of footnoteCache.references) {
    if (view.visibleRanges.some((range) => ref.from < range.to && ref.to > range.from)) {
      specs.push({ kind: "footnote", from: ref.from, to: ref.to, number: ref.number, text: definitions.get(ref.id)?.text ?? "", definition: false });
    }
  }
  for (const def of footnoteCache.definitions) {
    const number = footnoteCache.numbers.get(def.id);
    if (number !== undefined && !touchesActiveRange(def.markerFrom, def.markerTo, activeLineRanges) && view.visibleRanges.some((range) => def.markerFrom < range.to && def.markerTo > range.from)) {
      specs.push({ kind: "footnote", from: def.markerFrom, to: def.markerTo, number, text: def.text, definition: true });
    }
  }
  for (const visible of view.visibleRanges) {
    for (const spec of collectMarkdownDecorations({
      tree,
      doc: docText,
      from: visible.from,
      to: visible.to,
      activeLineRanges,
      selectionRanges: view.state.selection.ranges.map((range) => ({ from: range.from, to: range.to })),
    })) {
      specs.push(spec);
    }
  }

  // R13 数学装饰：代码类上下文排除区间来自语法树可视部分；配对整文档扫描，
  // 只保留与可视区相交的规格（块规格的越视口部分一并产出，滚动时无闪烁）
  const firstVisible = view.visibleRanges[0];
  const lastVisible = view.visibleRanges[view.visibleRanges.length - 1];
  if (firstVisible !== undefined && lastVisible !== undefined) {
    const excluded = collectCodeLikeRanges(tree, firstVisible.from, lastVisible.to);
    for (const math of collectMathDecorations({ doc: docText, excludedRanges: excluded })) {
      const intersects = view.visibleRanges.some(
        (visible) => math.from <= visible.to && math.to > visible.from,
      );
      if (!intersects) {
        continue;
      }
      if (math.kind === "inline") {
        specs.push({ kind: "style", cls: MATH_INLINE_CLASS, from: math.from, to: math.to });
      } else {
        specs.push({ kind: "math-line", from: math.from, to: math.to });
      }
    }
  }

  // 行级类按行合并（同 from 的多类合为一条 line 装饰），内容装饰独立排序
  const lineClasses = new Map<number, Set<string>>();
  const codeLineNumbers = new Map<number, number>();
  const lineStyles = new Map<number, string>();
  const addLineClass = (from: number, cls: string): void => {
    const bucket = lineClasses.get(from);
    if (bucket) {
      bucket.add(cls);
    } else {
      lineClasses.set(from, new Set([cls]));
    }
  };
  const contentSpecs: MdContentSpec[] = [];
  const spacing = blockSpacing(view.state.doc, tree);
  for (const visible of view.visibleRanges) {
    let line = view.state.doc.lineAt(visible.from);
    while (line.from <= visible.to) {
      const gap = spacing.emptyLines.get(line.from);
      if (gap) {
        addLineClass(line.from, "cm-md-block-gap");
        lineStyles.set(line.from, `line-height:${gap}`);
      }
      const before = spacing.beforeBlocks.get(line.from);
      if (before) { addLineClass(line.from, "cm-md-block-start"); lineStyles.set(line.from, `padding-top:${before}`); }
      if (line.number >= view.state.doc.lines) break;
      line = view.state.doc.line(line.number + 1);
    }
  }
  for (const spec of specs) {
    switch (spec.kind) {
      case "heading-line":
        addLineClass(spec.from, `cm-md-h${spec.level}`);
        break;
      case "code-line":
        addLineClass(spec.from, "cm-md-codeline");
        if (spec.lineNumber !== undefined) codeLineNumbers.set(spec.from, spec.lineNumber);
        break;
      case "table-header-line":
        addLineClass(spec.from, "cm-md-tableheader");
        break;
      case "blockquote-line":
        addLineClass(spec.from, "cm-md-blockquote");
        break;
      case "list-line":
        addLineClass(spec.from, "cm-md-listline");
        break;
      case "math-line":
        for (const line of expandLines(docText, spec.from, spec.to)) {
          addLineClass(line.from, "cm-md-mathline");
        }
        break;
      default:
        contentSpecs.push(spec);
    }
  }
  contentSpecs.sort(compareSpecs);

  // 归并插入流：行级（side 最低）按 from 升序，先于同 from 的内容装饰；
  // 内容装饰按 (from, startSide) 升序——满足 RangeSetBuilder 全局有序要求
  const lineEntries = [...lineClasses.entries()].sort((a, b) => a[0] - b[0]);
  let lineIndex = 0;
  let lastReplaceTo = -1;
  const flushLinesBefore = (from: number): void => {
    while (lineIndex < lineEntries.length) {
      const entry = lineEntries[lineIndex];
      if (entry === undefined || entry[0] > from) {
        return;
      }
      const classes = [...entry[1]].join(" ");
      const number = codeLineNumbers.get(entry[0]);
      const style = lineStyles.get(entry[0]);
      const attributes: Record<string, string> = {};
      if (number !== undefined) attributes["data-code-line"] = String(number);
      if (style) attributes.style = style.startsWith("padding-top:") && entry[1].has("cm-md-listline") ? `padding-top:calc(${style.slice(12)} + var(--markdown-list-item-gap) / 2)` : style;
      builder.add(entry[0], entry[0], Decoration.line({ class: classes, attributes }));
      lineIndex += 1;
    }
  };
  for (const spec of contentSpecs) {
    flushLinesBefore(spec.kind === "image" && spec.active ? spec.to : spec.from);
    switch (spec.kind) {
      case "replace": {
        if (spec.from < lastReplaceTo) {
          break; // 嵌套结构下 replace 不得重叠（安全网）
        }
        lastReplaceTo = spec.to;
        builder.add(spec.from, spec.to, Decoration.replace({}));
        break;
      }
      case "image": {
        if (spec.active) {
          builder.add(spec.to, spec.to, Decoration.widget({ widget: new MdImageWidget(spec.image, true), side: 1 }));
          break;
        }
        if (spec.from < lastReplaceTo) {
          break;
        }
        lastReplaceTo = spec.to;
        builder.add(spec.from, spec.to, Decoration.replace({ widget: new MdImageWidget(spec.image) }));
        break;
      }
      case "bullet": {
        if (spec.from < lastReplaceTo) break;
        lastReplaceTo = spec.to;
        builder.add(spec.from, spec.to, Decoration.replace({ widget: new MdBulletWidget() }));
        break;
      }
      case "ordered-marker": {
        if (spec.from < lastReplaceTo) break;
        lastReplaceTo = spec.to;
        builder.add(spec.from, spec.to, Decoration.replace({ widget: new MdOrderedMarkerWidget(spec.number) }));
        break;
      }
      case "footnote": {
        if (spec.from < lastReplaceTo) break;
        lastReplaceTo = spec.to;
        builder.add(spec.from, spec.to, Decoration.replace({ widget: new MdFootnoteWidget(spec.number, spec.text, spec.definition) }));
        break;
      }
      case "style": {
        builder.add(spec.from, spec.to, Decoration.mark({ class: spec.cls }));
        break;
      }
    }
  }
  flushLinesBefore(Number.MAX_SAFE_INTEGER);
  return builder.finish();
}

let footnoteCacheText = "";
let footnoteCache = collectFootnotes("");

const livePreviewPlugin = ViewPlugin.fromClass(
  class LivePreviewPlugin {
    decorations: DecorationSet;
    private pendingRebuild = true;

    constructor(view: EditorView) {
      this.decorations = buildLivePreviewDecorations(view);
    }

    update(update: ViewUpdate): void {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.pendingRebuild = true;
      }
      if (update.view.composing) {
        // IME 组合期间不重建装饰（观感稳定，与一期 R3 同源约束）：
        // 仅按变更平移既有区间，保证 RangeSet 位置合法不越界
        if (update.docChanged) {
          this.decorations = this.decorations.map(update.changes);
        }
        return;
      }
      if (this.pendingRebuild) {
        this.pendingRebuild = false;
        this.decorations = buildLivePreviewDecorations(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

// ---------------------------------------------------------------------------
// 对外扩展：装饰插件 + 令牌高亮 + 观感主题（默认开启）
// ---------------------------------------------------------------------------

export const cmLivePreview: Extension = [
  livePreviewPlugin,
  syntaxHighlighting(cmMarkdownHighlight),
  cmLivePreviewTheme,
  EditorView.atomicRanges.of((view) => Decoration.set(
    collectFootnotes(view.state.doc.toString()).references.map((ref) => Decoration.mark({}).range(ref.from, ref.to)),
    true,
  )),
];
