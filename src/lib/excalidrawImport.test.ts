import { parseExcalidrawImport, titleFromExcalidrawFileName } from "./excalidrawImport";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

// ---------------------------------------------------------------------------
// 合法场景矩阵
// ---------------------------------------------------------------------------
{
  // 官方完整结构（type/version/source/elements/appState/files）
  const full = JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "https://excalidraw.com",
    elements: [{ id: "a", type: "rectangle", x: 0, y: 0 }],
    appState: { viewBackgroundColor: "#f0f0f0", scrollX: 10, zoom: 1.5 },
    files: { "file-1": { id: "file-1", dataURL: "data:image/png;base64,xx" } },
  });
  const fullResult = parseExcalidrawImport(full);
  assert(fullResult.ok, "官方完整场景应放行");
  if (fullResult.ok) {
    assert(fullResult.scene.elements.length === 1, "elements 应透传");
    assert(fullResult.scene.viewBackgroundColor === "#f0f0f0", "背景色应从 appState 提取");
    assert("file-1" in fullResult.scene.files, "files 应透传");
  }

  // 最小结构（只有 elements）
  const minimal = parseExcalidrawImport(JSON.stringify({ elements: [] }));
  assert(minimal.ok, "最小场景应放行");
  if (minimal.ok) {
    assert(minimal.scene.elements.length === 0, "空 elements 应放行");
    assert(minimal.scene.viewBackgroundColor === "#ffffff", "缺背景色应回退默认白");
    assert(Object.keys(minimal.scene.files).length === 0, "缺 files 应回退空对象");
  }

  // appState 为 null（旧版本文件可能出现）
  const nullAppState = parseExcalidrawImport(
    JSON.stringify({ elements: [{ id: "x" }], appState: null }),
  );
  assert(nullAppState.ok, "appState 为 null 应回退默认值");
}

// ---------------------------------------------------------------------------
// 损坏 / 非场景矩阵（明确报错，不产生半成品）
// ---------------------------------------------------------------------------
{
  const badJson = parseExcalidrawImport("{ not json !!!");
  assert(!badJson.ok, "非 JSON 应拒绝");
  assert(badJson.ok === false && badJson.message.includes("JSON"), "报错应提及 JSON");

  const arrayTop = parseExcalidrawImport(JSON.stringify([{ id: "a" }]));
  assert(!arrayTop.ok, "数组顶层应拒绝（与后端语义一致）");

  const nullTop = parseExcalidrawImport("null");
  assert(!nullTop.ok, "null 顶层应拒绝");

  const numberTop = parseExcalidrawImport("42");
  assert(!numberTop.ok, "数字顶层应拒绝");

  const missingElements = parseExcalidrawImport(
    JSON.stringify({ type: "excalidraw", appState: {} }),
  );
  assert(!missingElements.ok, "缺 elements 应拒绝");
  assert(
    missingElements.ok === false && missingElements.message.includes("elements"),
    "报错应提及 elements",
  );

  const elementsNotArray = parseExcalidrawImport(
    JSON.stringify({ elements: { id: "a" } }),
  );
  assert(!elementsNotArray.ok, "elements 非数组应拒绝");
}

// ---------------------------------------------------------------------------
// 文件名 → 标题
// ---------------------------------------------------------------------------
{
  assert(titleFromExcalidrawFileName("草图.excalidraw") === "草图", "应去 .excalidraw 后缀");
  assert(titleFromExcalidrawFileName("plain.json") === "plain.json", "其他后缀原样保留");
  assert(titleFromExcalidrawFileName("  ") === "导入手绘", "空名回退默认标题");
}

console.log("excalidrawImport 测试通过");
