export const workspaceEase = [0.22, 1, 0.36, 1] as const;
export const workspaceExitEase = [0.4, 0, 0.8, 0.2] as const;
export const workspaceEnter = { duration: 0.24, ease: workspaceEase };
export const workspaceExit = { duration: 0.18, ease: workspaceExitEase };

export function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
