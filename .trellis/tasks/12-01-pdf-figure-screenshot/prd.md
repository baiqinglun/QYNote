# 论文 PDF 截图入库与原图页真图渲染

## Goal

在 QYNote 内置 PDF 阅读器中**框选论文中的图片区域**，导出高清 PNG 存入资料库（Image 分类），并可**一键插入当前编辑笔记**光标处；同时把笔记内嵌「关键图与证据」原图页（`resource://<id>#page=N`）从 iframe 原生查看器跳页**替换为 pdf.js 真图片渲染**。（2026-12-01 用户确认范围：区域框选 + 自动插入；不做整页导出）

## Background

- 现阅读器 `ResourcePdfModal.tsx` = iframe 嵌 webview 原生 PDF 查看器：应用层拿不到页面像素与视口状态（当前页码/缩放未知），无法做屏幕坐标 → 页面坐标的可靠映射，也就无法精确裁剪。
- 后端无 PDF 页面光栅化能力（仅 `pdf-extract` 文本/图注页码提取）。Rust 侧光栅化需引入 pdfium/mupdf 原生 DLL——**不采纳**；选 **pdfjs-dist 纯前端渲染**（Tauri webview 与 Vite 打包均常规支持）。
- 笔记中 `![PDF 原图页 · 第 N 页](resource://<id>#page=N)` 当前由 `MarkdownPreview.tsx` 的 `FigurePage` 用 iframe `#page=N&view=Fit` 展示，不是真图片（观感受原生查看器支配，且无法做常规图片操作）。
- 资料库已支持 Image 分类与 `add_resource` 写路径；编辑器为原生 textarea（`selectionStart` 光标插入可行）。

## Decisions（2026-12-01 与用户确认）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 渲染方案 | `pdfjs-dist`（纯前端，无新原生依赖）；worker 经 Vite `?url` 引入；懒加载（仅截图模式 / FigurePage 首次渲染时加载） |
| D2 | 截图交互 | 阅读器工具栏「截图」按钮进入**截图模式**：iframe 区域被 pdf.js 单页视图替换（含上一页/下一页/页码跳转/适应宽度缩放），用户翻到目标页后拖拽框选 → Esc 取消；选区过小（<10×10 屏幕像素）忽略 |
| D3 | 导出精度 | 选区完成后按 2 倍渲染 scale 离屏重渲染该页并按选区比例裁剪，导出 PNG（清晰度优先） |
| D4 | 入库 | PNG 存资料库 **Image 分类**；命名 `<PDF资源名去扩展名>-p<页码>.png`，重名自动追加 `-2`、`-3` 序号；走现有 `add_resource` 写路径 |
| D5 | 插入笔记 | 截图入库成功后弹层两个动作：「插入到当前笔记」（编辑器光标处插入 `![<资源名>](resource://<id>)`；无打开笔记时禁用并说明）与「完成」（仅入库）。App 经 reducer action + 信号 prop 下发插入指令，NoteEditor 在 textarea `selectionStart` 处插入 |
| D6 | 原图页替换 | `FigurePage` 改为 pdf.js 渲染指定页为真图片（懒加载，加载/失败态回退现有文案）；同一 PDF 的 `PDFDocumentProxy` 按资源 id 模块级缓存，避免同笔记多原图页重复解析 |
| D7 | 不做的事 | 整页导出、OS 级截屏、后端光栅化、截图标注/二次编辑、pdf.js 完整替换主阅读器（常规阅读保留原生 iframe 的目录/搜索/选字能力） |

## Requirements

### R1 pdf.js 渲染基建（`src/lib/pdfjs.ts` + 渲染组件）
- `pdfjs-dist` 依赖引入；worker 以 Vite `?url` 静态资源方式配置（不用 CDN）。
- 文档加载：接受 blob URL / 流式预览 URL（`useResolvedPdfSrc` 产物）；`PDFDocumentProxy` 按资源 id 模块级缓存（带简单上限清理）。
- `PdfPageView`：给定 doc + 页码 + 缩放 → canvas 渲染；加载中/失败态；卸载与页码切换时取消进行中的 renderTask，防闪烁与泄漏。

### R2 截图模式（`ResourcePdfModal` 内）
- 工具栏新增「截图」切换按钮（title + aria-label，极简规范）；进入后主区域替换为 pdf.js 页面视图（页码导航 + 适应宽度）。
- 框选遮罩覆盖页面渲染区：按下拖拽出选区（半透明遮罩 + 边框），松开完成；Esc 取消当前选区/再按退出截图模式；最小选区保护。
- 完成 → 离屏 2x 渲染裁剪 → PNG base64 → `api.addResource`（Image 分类、D4 命名）；失败有可读错误提示。

### R3 插入当前笔记
- 入库成功弹层：「插入到当前笔记」（D5 语义）/「完成」；插入经 App reducer action → NoteEditor 信号 prop → 光标处插入 markdown 图片语法，走既有保存协议。

### R4 FigurePage 真图渲染（`MarkdownPreview.tsx`）
- `resource://<id>#page=N` → pdf.js 渲染该页为图片（适配容器宽度、保持比例）；懒加载；失败回退现有「原图页无法预览…」文案。

## Out of Scope

- 整页导出为图片、OS 级屏幕截图、后端 PDF 光栅化
- 截图标注/裁剪后处理、OCR
- 用 pdf.js 替换主阅读器（目录/搜索/选字等原生能力保留）

## Acceptance Criteria

- [ ] 阅读器「截图」→ pdf.js 页面视图翻页/跳页 → 框选区域 → 资料库出现 PNG（Image 分类、命名含页码、重名有序号）
- [ ] 导出 PNG 清晰（2x 渲染裁剪，高 DPI 屏人工验收不糊）
- [ ] Esc 取消选区；过小选区被忽略；模式切换/组件卸载无 canvas/渲染任务泄漏
- [ ] 截图完成弹层「插入到当前笔记」：光标处出现 `![…](resource://…)`，保存协议正常；无打开笔记时按钮禁用有说明
- [ ] 笔记内「关键图与证据」原图页显示为真图片；失败回退提示；同笔记多原图页不重复解析同一 PDF（缓存生效）
- [ ] `npx tsc --noEmit`、`npm run build` 全绿；纯函数（选区↔页面坐标换算、命名/序号规则）抽到 lib 层
