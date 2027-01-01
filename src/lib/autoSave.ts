/** Editors must reject when their latest changes could not be committed. */
export type ExitFlush = (explicit?: boolean) => Promise<void> | void;

const exitFlushes = new Set<ExitFlush>();
export function registerExitFlush(flush: ExitFlush): () => void {
  exitFlushes.add(flush);
  return () => { exitFlushes.delete(flush); };
}

export function hasExitFlushes(): boolean {
  return exitFlushes.size > 0;
}

// Try every editor, including when an earlier editor failed. Only a fully
// successful pass permits destroying the window or leaving the editor.
export async function runExitFlushes(explicit = false): Promise<boolean> {
  let ok = true;
  for (const flush of [...exitFlushes]) {
    try {
      await flush(explicit);
    } catch {
      ok = false;
    }
  }
  return ok;
}

export const IDLE_SAVE_MS = 2000;
export const MAX_SAVE_MS = 30000;

export function scheduleAutoSave(timer: { current: number | null }, flush: () => Promise<void>): void {
  if (timer.current !== null) window.clearTimeout(timer.current);
  timer.current = window.setTimeout(() => {
    timer.current = null;
    // The editor retains dirty state and exposes errors for retry.
    void flush().catch(() => {});
  }, IDLE_SAVE_MS);
}
