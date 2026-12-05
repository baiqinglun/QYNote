// 弹层焦点管理（统一 helper，参照 ConfirmDialog 的既有实现）：
// - 打开时把焦点移入弹层（优先首个可聚焦控件，其次弹层容器本身）；
// - 关闭时把焦点还给打开前的元素（键盘用户不丢失位置）；
// - 不接管 Esc / 遮罩关闭——那部分由各弹层自身的业务语义决定（保存中、
//   二次确认弹层打开时不应直接关闭）。
//
// 用法：`const ref = useDialogFocus<HTMLDivElement>(isOpen);` 再把 ref 挂到
// 弹层内容容器上（`role="dialog"` 下一层的内容壳）。
// 内容延迟渲染的弹层（如「存为模板」要等来源快照就位）传 `isOpen && ready`，
// 以便容器挂载后重新执行一次聚焦。

import { useEffect, useRef, type RefObject } from "react";

/** 弹层内可聚焦控件选择器（表单控件 + 可点击元素 + 带 tabindex 的元素） */
const FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "[href]",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/**
 * 弹层焦点管理：激活时聚焦首个可聚焦控件，失活时归还焦点。
 *
 * @param active 焦点管理是否生效（弹层已打开且内容容器已挂载）
 * @returns 挂到弹层内容容器的 ref
 */
export function useDialogFocus<T extends HTMLElement>(active: boolean): RefObject<T> {
  const containerRef = useRef<T>(null);

  useEffect(() => {
    if (!active) {
      return;
    }
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const container = containerRef.current;
    if (container) {
      const first = container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      if (first) {
        first.focus();
      } else {
        container.focus();
      }
    }
    return () => {
      // 元素可能已从 DOM 卸载：先确认仍在文档中再归还
      if (previousFocus && document.contains(previousFocus)) {
        previousFocus.focus();
      }
    };
  }, [active]);

  return containerRef;
}
