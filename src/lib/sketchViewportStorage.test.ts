import { loadSketchViewport, saveSketchViewport } from "./sketchViewportStorage";

const data = new Map<string, string>();
const storage: Storage = {
  get length() { return data.size; },
  clear: () => data.clear(),
  getItem: (key) => data.get(key) ?? null,
  key: (index) => [...data.keys()][index] ?? null,
  removeItem: (key) => { data.delete(key); },
  setItem: (key, value) => { data.set(key, value); },
};

saveSketchViewport(storage, "first", { scrollX: -120.5, scrollY: 80, zoom: 1.5 });
saveSketchViewport(storage, "second", { scrollX: 10, scrollY: -20, zoom: 0.5 });
const restored = loadSketchViewport(storage, "first");
if (!restored || restored.scrollX !== -120.5 || restored.scrollY !== 80 || restored.zoom !== 1.5) {
  throw new Error("应完整恢复手绘的滚动与缩放");
}
if (loadSketchViewport(storage, "second")?.zoom !== 0.5) throw new Error("各手绘视口应独立保存");
if (loadSketchViewport(storage, "missing") !== null) throw new Error("新手绘应使用默认视口");
storage.setItem("qynote-sketch-viewport:first", '{"scrollX":0,"scrollY":0,"zoom":0}');
if (loadSketchViewport(storage, "first") !== null) throw new Error("非正缩放应被忽略");
storage.setItem("qynote-sketch-viewport:first", '{"scrollX":"a","scrollY":0,"zoom":1}');
if (loadSketchViewport(storage, "first") !== null) throw new Error("非法滚动应被忽略");
storage.setItem("qynote-sketch-viewport:first", "invalid");
if (loadSketchViewport(storage, "first") !== null) throw new Error("损坏的记录应被忽略");
storage.setItem("qynote-sketch-viewport:first", "[]");
if (loadSketchViewport(storage, "first") !== null) throw new Error("非对象记录应被忽略");
console.log("手绘视口持久化测试通过");
