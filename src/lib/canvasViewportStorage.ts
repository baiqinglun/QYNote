import { CANVAS_MAX_SCALE, CANVAS_MIN_SCALE, screenToWorld, type Size, type Viewport } from "./canvasMath";

const STORAGE_PREFIX = "qynote-canvas-viewport:";

/** 保存世界坐标中的视口中心，以适应重新打开时窗口尺寸变化。 */
export function saveCanvasViewport(storage: Storage, canvasId: string, viewport: Viewport, size: Size): void {
  const center = screenToWorld({ x: size.width / 2, y: size.height / 2 }, viewport);
  try {
    storage.setItem(STORAGE_PREFIX + canvasId, JSON.stringify({ center, scale: viewport.scale }));
  } catch {
    // 本地存储不可用时继续使用当前会话的视口。
  }
}

export function loadCanvasViewport(storage: Storage, canvasId: string, size: Size): Viewport | null {
  try {
    const raw = storage.getItem(STORAGE_PREFIX + canvasId);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.center !== "object" || record.center === null) return null;
    const center = record.center as Record<string, unknown>;
    const { scale } = record;
    if (typeof center.x !== "number" || !Number.isFinite(center.x) ||
        typeof center.y !== "number" || !Number.isFinite(center.y) ||
        typeof scale !== "number" || !Number.isFinite(scale) ||
        scale < CANVAS_MIN_SCALE || scale > CANVAS_MAX_SCALE) return null;
    return { x: size.width / 2 - center.x * scale, y: size.height / 2 - center.y * scale, scale };
  } catch {
    return null;
  }
}
