import { useEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { hasExitFlushes, runExitFlushes } from "../lib/autoSave";

/**
 * 应用级退出保存（App 挂载一次）：
 * - 窗口关闭请求先拦截，执行全部编辑域的退出保存后再销毁窗口放行关闭；
 * - pagehide（刷新 / webview 卸载）尽力补存，不做可靠保证；
 * - 无任何挂起登记时直接放行，不延迟关闭。
 */
export function useExitSave(): void {
  useEffect(() => {
    const win = getCurrentWindow();
    const closePromise = win.onCloseRequested(async (event) => {
      if (!hasExitFlushes()) return;
      event.preventDefault();
      await runExitFlushes();
      await win.destroy();
    });
    const onPageHide = () => {
      void runExitFlushes();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      void closePromise.then((unlisten) => unlisten());
      window.removeEventListener("pagehide", onPageHide);
    };
  }, []);
}
