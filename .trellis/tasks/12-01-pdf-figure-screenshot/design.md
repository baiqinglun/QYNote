# design.md — 论文 PDF 截图入库

## 1. 架构总览

全部改动在**前端**（无后端改动；入库复用现有 `add_resource` 命令）：

```
ResourcePdfModal（阅读弹窗）
 ├─ 常规模式：iframe 原生查看器（现状不动）
 └─ 截图模式：PdfPageView（pdf.js canvas 单页 + 页码导航/适应宽度）
      └─ SelectionOverlay（框选遮罩）→ cropSelectionToPng() → api.addResource
            └─ CaptureResultDialog（插入当前笔记 / 完成）
                  └─ App reducer action "insertIntoNoteEditor" → NoteEditor 信号 prop → textarea selectionStart 插入

MarkdownPreview.FigurePage（resource://#page=N）
 └─ 改用 PdfPageView 真图渲染（共享 lib/pdfjs.ts 的 doc 缓存）
```

## 2. 模块划分

| 位置 | 内容 |
|---|---|
| `src/lib/pdfjs.ts` | pdfjs-dist 懒加载（动态 import）、worker `?url` 配置、`loadPdfDocument(src)`、`PDFDocumentProxy` 按资源 id 的模块级缓存（Map，容量上限 8，LRU 式清理）、纯函数 `pageRectFromSelection` / `selectionName`（D4 命名与序号） |
| `src/components/PdfPageView.tsx` | canvas 单页渲染组件：props `{ doc, pageNumber, fitWidth?, targetWidth? }`；renderTask 生命周期管理（切换页码/卸载 cancel）；加载/失败态 |
| `src/components/ScreenshotMode.tsx` | 截图模式容器：页码导航条 + PdfPageView + SelectionOverlay；对齐 `useResolvedPdfSrc` 的 src 输入 |
| `src/components/ResourcePdfModal.tsx` | 工具栏「截图」切换；常规/截图两态渲染；截图完成回调上抛 |
| `src/components/MarkdownPreview.tsx` | `FigurePage` 重写为 PdfPageView（保留失败回退文案与外框样式） |
| `src/App.tsx` | 新 reducer action `insertIntoNoteEditor`（text+nonce 信号 state）+ 截图入库完成的接线；无打开笔记时禁用「插入」 |
| `src/components/NoteEditor.tsx` | 新可选 prop `insertSignal?: { text: string; nonce: number } \| null`；effect 中在 textarea `selectionStart` 插入并触发既有内容更新路径 |

## 3. 关键设计

### 3.1 pdf.js 接入（D1）
- `pdfjs-dist` 固定版本（写死 package.json 语义化版本）；`import * as pdfjsLib from "pdfjs-dist"` 与 `import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url"`，`GlobalWorkerOptions.workerSrc = workerUrl`。
- **动态 import**：整个 lib/pdfjs.ts 以 `await import()` 方式消费（截图模式/FigurePage 首次用时才拉取，避免主包膨胀——现有 build 已有 >500kB chunk 警告，不许进一步恶化主 chunk）。
- doc 缓存键 = 资源 id；`getDocument(src)` 失败要清缓存条目；blob URL 失效（modal 重开生成新 blob）时按 src 比对决定是否重建。

### 3.2 截图模式与坐标换算（D2/D3）
- 进入截图模式：`useResolvedPdfSrc` 的 src → `loadPdfDocument` → PdfPageView 渲染第 1 页；页码导航（上一页/下一页/`<input type=number>` 跳页）+ 适应宽度缩放（容器宽度/页面原始宽度，resize 监听）。
- 选区：SelectionOverlay 在 canvas 容器上记录 `pointerdown/move/up`（`setPointerCapture`），输出**屏幕像素 rect**；Esc 清除选区，再次 Esc 退出截图模式。
- 裁剪纯函数：`pageRectFromSelection(screenRect, canvasRect, pageViewport, exportScale=2)` → 页面坐标系 rect（pdf.js viewport 尺度换算）；导出时以 `viewport = page.getViewport({ scale: exportScale })` 离屏渲染整页到 canvas，再 `drawImage` 裁剪 rect 对应区域 → `toBlob("image/png")` → base64。
- 页码来源：截图模式内用户所在页（选区所在 canvas 即该页），无需猜测原生查看器状态。

### 3.3 入库与插入（D4/D5）
- 入库走 `api.addResource`（base64 路径），分类 image；命名 `selectionName(pdfResourceName, page, existingNames)`：`<去扩展名>-p<页码>.png`，冲突加 `-2/-3`（existingNames 来自当前资料库列表，前端即可判重）。
- 截图完成弹层（CaptureResultDialog）：显示缩略图 + 资源名 +「插入到当前笔记」「完成」。插入按钮的可用性由 App 下发（`hasOpenNote`）。
- 插入通道：App 新 state `editorInsert: { text: string; nonce: number } | null`，action `insertIntoNoteEditor`；NoteEditor 以 prop 接收，`useEffect([insertSignal?.nonce])` 中取 `textareaRef.current.selectionStart` 做拼接（替换当前选区语义同 textarea 原生行为），经既有 onChange/保存路径落盘；无 textarea（预览模式）时先切回编辑模式再插入。nonce 保证重复插入可触发。

### 3.4 FigurePage 真图（D6）
- 外框/标签样式保留；`iframe` 换为 PdfPageView（targetWidth = 容器宽，`ResizeObserver` 或固定最大宽即可，v1 取容器宽一次性渲染不追 resize）。
- 失败回退：doc 加载失败或页面渲染失败 → 现有「原图页无法预览，请打开 PDF 原文查看。」文案。
- 性能：doc 缓存共享（3.1）；单页渲染 1–3 个实例可接受，不做虚拟化。

## 4. 次序与回滚

- 实现次序：lib/pdfjs.ts 基建 → PdfPageView → 截图模式+入库 → 插入通道 → FigurePage 替换。
- 回滚：移除截图模式入口与 FigurePage 改动即可；pdfjs.ts 为新增文件无侵入；依赖卸载即回。

## 5. 测试策略

- 无前端测试框架（不新引入）：纯函数（坐标换算、命名序号、缓存键清理）抽到 `lib/pdfjs.ts` 并保持无 DOM 依赖，便于后续补测。
- `npx tsc --noEmit` + `npm run build` 全绿；主 chunk 体积不显著恶化（对比 build 输出）。
- 人工验收脚本（PRD AC 逐条）：框选导出/清晰度/Esc/最小选区/插入光标/无笔记禁用/原图页真图/失败回退/多图缓存。
