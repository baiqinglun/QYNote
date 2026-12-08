/**
 * Ctrl+K 链接快捷键（用户需求：选中文字 → Ctrl+K → `[选中文字](剪贴板链接)`）：
 * - 主选区非空才生效（空选区返回 false 放行默认行为）；IME 组合中不处理
 *   （照 cmListCommands 惯例）；
 * - 剪贴板经 navigator.clipboard.readText 异步读取——按键即用户手势，WebView2
 *   放行；读取失败 / 剪贴板为空 → 退化为 `[选中]()` 并把光标落在括号内，用户
 *   手动 Ctrl+V 补链接。命令本身同步返回 true（已接管），后续异步单 dispatch；
 * - 异步窗口期内选区可能变化：dispatch 前重取最新主选区，为空则放弃；
 * - 单事务回写（changes + selection），CM6 原生 history 一步可撤销（design D3）。
 */
import type { Extension, TransactionSpec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";

/**
 * 纯函数：构造把 `[from, to)` 选区替换为 `[text](url)` 的事务 spec。
 * `url` 为空串 → 光标落在 `(` 之后（`[](` 与 `)` 之间），等待手动补链接；
 * 非空 → 光标落在 `)` 之后（Typora / Obsidian 同款节奏）。
 */
export function linkWrapTransactionSpec(
  text: string,
  from: number,
  to: number,
  url: string,
): TransactionSpec {
  const insert = `[${text}](${url})`;
  const insideParens = from + 1 + text.length + 2; // "[text]" 之后、")" 之前
  const anchor = url === "" ? insideParens : from + insert.length;
  return {
    changes: { from, to, insert },
    selection: { anchor, head: anchor },
  };
}

/** Ctrl+K 命令：接管按键（返回 true）后异步读剪贴板并包链接。 */
function linkFromClipboard(view: EditorView): boolean {
  if (view.composing) {
    return false;
  }
  if (view.state.selection.main.empty) {
    return false; // 无选中：放行（不插入空链接壳）
  }
  const read = typeof navigator !== "undefined" ? navigator.clipboard?.readText() : undefined;
  if (read === undefined) {
    return false; // 环境无剪贴板能力（极端环境）：放行
  }
  void read
    .catch(() => "")
    .then((raw) => {
      const url = raw.trim();
      const main = view.state.selection.main;
      if (main.empty) {
        return; // 异步窗口期内选区已清空：放弃
      }
      const selected = view.state.sliceDoc(main.from, main.to);
      const spec = linkWrapTransactionSpec(selected, main.from, main.to, url);
      view.dispatch({
        changes: spec.changes,
        selection: spec.selection,
        scrollIntoView: true,
      });
    });
  return true;
}

/** Ctrl+K 键映射扩展（CmEditor extensions 组装；置于 defaultKeymap 之前）。 */
export const cmLinkKeymap: Extension = keymap.of([
  { key: "Mod-k", run: linkFromClipboard },
]);
