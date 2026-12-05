/** Maximum time an edit may remain unsaved while automatic saving is enabled. */
export const AUTO_SAVE_INTERVAL_MS = 5_000;

/** Keep the first deadline when further edits arrive. */
export function scheduleAutoSave(timer: { current: number | null }, save: () => void): void {
  if (timer.current !== null) return;
  timer.current = window.setTimeout(() => {
    timer.current = null;
    save();
  }, AUTO_SAVE_INTERVAL_MS);
}
