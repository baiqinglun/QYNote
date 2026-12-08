/**
 * 退出保存（auto-save on exit）：
 * - 编辑域不再按 5 秒定时落盘，只在「退出 / 关闭」时机统一保存；
 * - 各编辑域用 `markAutoSavePending` 维护挂起标记，并把 flush 注册进全局注册表；
 * - 窗口关闭请求（useExitSave）与 pagehide 时依次执行注册表。
 */

/** 单个编辑域的退出保存回调（内部应自行判断是否确有挂起改动）。 */
export type ExitFlush = () => Promise<void> | void;

const exitFlushes = new Set<ExitFlush>();

/** 登记退出保存回调，返回注销函数（组件卸载时调用）。 */
export function registerExitFlush(flush: ExitFlush): () => void {
  exitFlushes.add(flush);
  return () => {
    exitFlushes.delete(flush);
  };
}

/** 是否存在已登记的退出保存（决定窗口关闭是否需要拦截等待）。 */
export function hasExitFlushes(): boolean {
  return exitFlushes.size > 0;
}

/** 依次执行全部退出保存；单个失败不阻断其余（退出时尽力而为）。 */
export async function runExitFlushes(): Promise<void> {
  for (const flush of [...exitFlushes]) {
    try {
      await flush();
    } catch {
      // 退出保存尽力而为：失败不阻断其余回调与关闭流程
    }
  }
}

/** 标记存在未保存改动（原定时器槽位改为纯挂起标记，供 flush 判断与清除）。 */
export function markAutoSavePending(timer: { current: number | null }): void {
  if (timer.current === null) {
    timer.current = 0;
  }
}
