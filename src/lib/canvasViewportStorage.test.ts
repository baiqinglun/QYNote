import { loadCanvasViewport, saveCanvasViewport } from "./canvasViewportStorage";
import { screenToWorld } from "./canvasMath";

const data = new Map<string, string>();
const storage: Storage = {
  get length() { return data.size; },
  clear: () => data.clear(),
  getItem: (key) => data.get(key) ?? null,
  key: (index) => [...data.keys()][index] ?? null,
  removeItem: (key) => { data.delete(key); },
  setItem: (key, value) => { data.set(key, value); },
};

const original = { x: -200, y: 120, scale: 2 };
saveCanvasViewport(storage, "first", original, { width: 800, height: 600 });
saveCanvasViewport(storage, "second", { x: 50, y: 70, scale: 0.5 }, { width: 800, height: 600 });
const restored = loadCanvasViewport(storage, "first", { width: 1200, height: 900 });
if (!restored || restored.scale !== 2) throw new Error("应恢复画布的缩放比例");
const oldCenter = screenToWorld({ x: 400, y: 300 }, original);
const newCenter = screenToWorld({ x: 600, y: 450 }, restored);
if (oldCenter.x !== newCenter.x || oldCenter.y !== newCenter.y) throw new Error("窗口尺寸变化后应保持画布中心");
if (loadCanvasViewport(storage, "second", { width: 800, height: 600 })?.scale !== 0.5) throw new Error("各画布视口应独立保存");
if (loadCanvasViewport(storage, "missing", { width: 800, height: 600 }) !== null) throw new Error("新画布应使用默认视口");
storage.setItem("qynote-canvas-viewport:first", '{"center":{"x":0,"y":0},"scale":0}');
if (loadCanvasViewport(storage, "first", { width: 800, height: 600 }) !== null) throw new Error("无效视口应被忽略");
storage.setItem("qynote-canvas-viewport:first", "invalid");
if (loadCanvasViewport(storage, "first", { width: 800, height: 600 }) !== null) throw new Error("损坏的记录应被忽略");
console.log("画布视口持久化测试通过");
