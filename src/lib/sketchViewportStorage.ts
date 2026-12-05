/**
 * 手绘编辑器视口本地持久化（客户端 localStorage，不进同步文件——
 * .excalidraw 的 appState 只挑持久字段，见 useSketches composeSketchJson）。
 *
 * 独立模块而非泛用化 canvasViewportStorage：两者语义不同——画布存世界坐标
 * 中心（配合尺寸换算，窗口变化后仍居中），手绘存 Excalidraw 原生
 * scrollX/scrollY/zoom（initialData.appState 首帧直读，无需尺寸换算）；
 * 泛用化需要给画布模块加 namespace 参数并改动 CanvasView 调用点，
 * 得不偿失。API 风格（Storage 注入、容错吞异常、读取逐字段校验）与其镜像。
 */

const STORAGE_PREFIX = "qynote-sketch-viewport:";

/** Excalidraw 视口快照：appState.scrollX / scrollY 与 zoom.value */
export interface SketchViewport {
  scrollX: number;
  scrollY: number;
  zoom: number;
}

/** 按手绘 fileName 落盘视口（调用方保证 onChange 节流，不逐帧写）。 */
export function saveSketchViewport(
  storage: Storage,
  fileName: string,
  viewport: SketchViewport,
): void {
  try {
    storage.setItem(STORAGE_PREFIX + fileName, JSON.stringify(viewport));
  } catch {
    // 本地存储不可用时跳过，下次打开走默认视口。
  }
}

/** 读回视口；无记录、损坏或字段非法（非有限数 / zoom ≤ 0）返回 null 走默认。 */
export function loadSketchViewport(
  storage: Storage,
  fileName: string,
): SketchViewport | null {
  try {
    const raw = storage.getItem(STORAGE_PREFIX + fileName);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const record = value as Record<string, unknown>;
    const { scrollX, scrollY, zoom } = record;
    if (typeof scrollX !== "number" || !Number.isFinite(scrollX) ||
        typeof scrollY !== "number" || !Number.isFinite(scrollY) ||
        typeof zoom !== "number" || !Number.isFinite(zoom) ||
        zoom <= 0) return null;
    return { scrollX, scrollY, zoom };
  } catch {
    return null;
  }
}
