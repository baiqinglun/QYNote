import {
  hasExitFlushes,
  registerExitFlush,
  runExitFlushes,
} from "./autoSave";

async function assertAsync(condition: boolean, message: string): Promise<void> {
  if (!condition) throw new Error(message);
}

// 注册表：登记 → 查询 → 执行 → 注销
{
  if (hasExitFlushes()) throw new Error("无登记时不应报告存在退出保存");
  let ran = 0;
  const unregister = registerExitFlush(() => { ran += 1; });
  if (!hasExitFlushes()) throw new Error("登记后应报告存在退出保存");
  await runExitFlushes();
  await assertAsync(ran === 1, "执行应调用已登记回调");
  unregister();
  if (hasExitFlushes()) throw new Error("注销后不应再报告存在退出保存");
  await runExitFlushes();
  await assertAsync(ran === 1, "注销后执行不应再调用");
}

// 执行顺序：按登记顺序依次执行
{
  const order: number[] = [];
  const a = registerExitFlush(() => { order.push(1); });
  const b = registerExitFlush(() => { order.push(2); });
  await runExitFlushes();
  await assertAsync(order.join("") === "12", "应按登记顺序执行");
  a();
  b();
}

// 异步回调等待 + 单个失败不阻断其余
{
  let finished = "";
  const a = registerExitFlush(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    finished += "a";
  });
  const b = registerExitFlush(async () => {
    throw new Error("boom");
  });
  const c = registerExitFlush(() => { finished += "c"; });
  await assertAsync(!(await runExitFlushes()), "保存失败时必须阻止关闭");
  await assertAsync(finished === "ac", `异步回调应被等待且失败不阻断（实际：${finished}）`);
  a();
  b();
  c();
}

console.log("退出保存测试通过");
