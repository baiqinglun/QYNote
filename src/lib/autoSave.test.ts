import { AUTO_SAVE_INTERVAL_MS, scheduleAutoSave } from "./autoSave";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
let callback: (() => void) | undefined;
let delay = 0;
let scheduled = 0;
Object.defineProperty(globalThis, "window", { configurable: true, value: {
  setTimeout(fn: () => void, ms: number) { callback = fn; delay = ms; return ++scheduled; },
} });
try {
  const timer = { current: null as number | null };
  let saved = 0;
  scheduleAutoSave(timer, () => { saved += 1; });
  scheduleAutoSave(timer, () => { saved += 1; });
  if (scheduled !== 1 || delay !== 5000 || delay !== AUTO_SAVE_INTERVAL_MS) throw new Error("连续修改不能重置五秒保存期限");
  callback?.();
  if (saved !== 1 || timer.current !== null) throw new Error("到期应保存并清除计时器");
  scheduleAutoSave(timer, () => { saved += 1; });
  if (Number(scheduled) !== 2) throw new Error("后续修改应启动新的保存计时");
  callback?.();
  if (Number(saved) !== 2) throw new Error("持续修改应定期保存");
} finally {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
}
console.log("自动保存计时测试通过");
