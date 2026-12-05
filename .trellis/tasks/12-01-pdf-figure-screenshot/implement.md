# implement.md — 论文 PDF 截图入库执行清单

## Step 1 基建：pdf.js 接入

- [ ] `npm install pdfjs-dist`（固定版本）；确认 Vite 打包 worker（`?url`）
- [ ] `src/lib/pdfjs.ts`：动态 import 封装、`GlobalWorkerOptions.workerSrc`、`loadPdfDocument` + 按资源 id 缓存（上限 8 清理）、纯函数 `pageRectFromSelection` / `selectionName`
- [ ] `src/components/PdfPageView.tsx`：canvas 单页渲染（renderTask 取消、加载/失败态、适应宽度）

验证：`npx tsc --noEmit`；`npm run build`（主 chunk 体积对比）

## Step 2 截图模式与入库

- [ ] `ScreenshotMode.tsx`：页码导航 + 适应宽度 + `SelectionOverlay`（pointer capture、Esc、最小选区）
- [ ] `ResourcePdfModal.tsx`：工具栏「截图」切换按钮（title+aria）；两态渲染；完成回调
- [ ] 裁剪导出：2x 离屏渲染 + rect 裁剪 → PNG base64 → `api.addResource`（image 分类、D4 命名序号）
- [ ] `CaptureResultDialog`：缩略图 + 插入/完成两动作（插入可用性由 App 下发）

验证：`npx tsc --noEmit` && `npm run build`

## Step 3 插入当前笔记

- [ ] `App.tsx`：action `insertIntoNoteEditor` + `editorInsert` 信号 state；截图弹层接线；`hasOpenNote` 下发
- [ ] `NoteEditor.tsx`：`insertSignal` prop + effect 光标插入（预览模式先切回编辑）

验证：`npx tsc --noEmit` && `npm run build`

## Step 4 FigurePage 真图

- [ ] `MarkdownPreview.tsx`：`FigurePage` 换 PdfPageView，保留失败回退与外框样式

验证：`npx tsc --noEmit` && `npm run build`

## Step 5 全量检查

- [ ] `npm run build` 全绿、主 chunk 对比无显著恶化
- [ ] PRD AC 逐条人工验证（真实 PDF：框选导出/清晰度/Esc/插入/原图页/缓存）
- [ ] trellis-check → 提交

## 人工验收脚本

1. 打开含图论文 PDF → 截图 → 翻到某图页 → 框选图区域 → 资料库核对 PNG（Image 分类、`<名>-p<页>.png`）；同页再截一张核对序号
2. 截图后点「插入到当前笔记」→ 编辑器光标处出现 `![…](resource://…)` → 保存 → 预览可见图
3. 无打开笔记时打开阅读器截图 → 插入按钮禁用且有说明
4. 框选中按 Esc → 选区清除；再按 → 退出截图模式；框选 5px → 忽略
5. 打开含「关键图与证据」的 Zotero 文献笔记 → 原图页渲染为真图片（非 iframe）；断网/坏资源 → 回退文案
