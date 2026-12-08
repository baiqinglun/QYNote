# Research: 手绘导入 excalidraw + 新增 drawio 域

- Query: SketchView 导入入口 / 文件选择惯例 / sketches 后端与前端域样板 / 静态资源服务 / .excalidraw 与 mxfile 格式
- Scope: internal + external（mxfile/embed 协议部分来自模型知识，仓库无 drawio 资料）
- Date: 2026-12-08

## 坑总览

1. **iframe 相对路径可行但有 origin 差异**：dev origin 是 `http://127.0.0.1:5173`，prod 是 `http://tauri.localhost`（tauri.conf.json:8,10）。相对 src（如 `drawio/index.html`）两者都解析到各自 origin 根；`frontendDist=../dist` 且 vite 默认 publicDir 会把 `public/` 原样拷进 dist。CSP 为 null（tauri.conf.json:22），iframe/postMessage 无 CSP 阻碍。**仓库尚无 public/ 目录，需新建**。
2. **drawio webapp 的 Service Worker**：官方 index.html 会注册 sw.js——打包前建议剥掉 SW 注册脚本，否则 WebView2 里缓存语义不可控（tauri.localhost 属 Chromium 认定的安全上下文，SW 能注册成功）。
3. **体积**：drawio 官方 webapp 全量数十 MB（js + shapes + 全语言包）；裁剪后（core js + zh/en 语言 + 常用 shapes）仍约 20-40MB。vite publicDir 拷贝不影响首屏（iframe 懒加载即 PRD R4 要求）。
4. **excalidraw scene 兼容性低风险**：官方 `.excalidraw` 顶层键（type/version/source/elements/appState/files）与项目存储完全同构（useSketches.ts:39-56），项目扩展键 title/tags/status 是官方 restore 忽略的未知键；后端读取容错已验证官方导出文件可读（store.rs:784-791 测试）。
5. **导入不是"插元素进当前画布"**：PRD R1 是导入即新建文档，**不需要** insertLibraryItem 的元素克隆/ID 重映射链路（SketchView.tsx:88-120 是给素材库拖放用的），直接透传给 `sketches_save`（fileName 留空按标题派生 + `-2` 去重）即可；损坏 JSON 走 store 侧 `InvalidInput` 或前端预检。
6. **postMessage 安全与消息过滤**：drawio 以 `targetOrigin:"*"` 广播，宿主必须按 `event.source === iframe.contentWindow` 过滤；宿主发往 drawio 也用 `iframe.contentWindow.postMessage(msg, "*")`。Init 前不能 load。
7. **sync 未覆盖 drawio**：sync/manifest.rs 显式枚举 sketches 等目录（manifest.rs:126,201-210）——新 drawio 域要么加入清单（meta:None 同 sketches）、要么明确排除，design 需拍板。
8. **仓库没有 tauri-plugin-dialog**（Cargo.toml 无任何 tauri-plugin-*）：文件选择惯例是后端 PowerShell 对话框（Windows）+ 前端 HTML `input[type=file]` 兜底/纯前端读取两条路。
9. **drawio XML 不能复用 sketches 的 save 校验**：store.rs:405-409 拒绝非 JSON——drawio 域需自己的 XML 良构校验。

## Q1 SketchView 现状与导入入口

- 挂载：`React.lazy` 按需加载 `@excalidraw/excalidraw`（SketchView.tsx:43-46），显式 `import "@excalidraw/excalidraw/index.css"`（:18，0.18 ESM 不自动注入样式）；组件 props：`excalidrawAPI`（:335）、`initialData`（:336）、`langCode="zh-CN"`、`theme`、`onChange`（:339-353，取 elements/appState.viewBackgroundColor/files 三件）。字体资产经 `window.EXCALIDRAW_ASSET_PATH="/excalidraw-assets/"`（index.html:6）。
- 数据流：`useSketches(fileName)`（:77）→ `loadedContent`（原始 JSON）→ `parseSketchScene` + localStorage 视口并入 `initialData`（:182-220）；onChange → `sk.updateScene`（:348-352）→ useSketches 防抖 800ms（markAutoSavePending 挂起标记 + flush 模型，useSketches.ts:355-369）→ `composeSketchJson` → `api.sketchesSave`（useSketches.ts:289-307）；基线去重（savedContentRef，:295-298）；卸载/切文档/改名前 flush（:361-390）。
- `composeSketchJson`（useSketches.ts:39-56）：产出 `{type:"excalidraw",version:2,source:"qynote",elements,appState:{viewBackgroundColor},files,title,tags,status}`。`parseSketchScene`（:62-88）：只读 elements/viewBackgroundColor/files，损坏回退空场景。
- **现状无任何文件导入入口**（无 input[type=file]、无 dialog 调用、无粘贴导入）。最近的"外部内容进画布"通道是素材库面板：`ExcalidrawLibraryPanel`（侧栏，官方 libs 搜索下载 + 本地已下载库，ExcalidrawLibraryPanel.tsx:76-103）拖放 → `insertLibraryItem`（SketchView.tsx:88-120）：`restoreElements(item.elements,null,{repairBindings:true})` + 全量重发 id/groupIds/containerId + `editor.addFiles` + `editor.updateScene`。**没有现成"从文件加载为新文档"模式**——但组件 API（initialData/updateScene/ExcalidrawImperativeAPI）足够支撑。

## Q2 文件选择对话框惯例（3 条现成样例）

1. **后端 PowerShell 文件对话框（返回绝对路径）**：`api.pickResourceFiles()`（api.ts:211）→ `pick_resource_files` 命令（commands/resources.rs:69-73，spawn_blocking）→ `pick_resource_files_dialog`（resources/service.rs:1431-1460）：Windows 用 `System.Windows.Forms.OpenFileDialog` + Multiselect（每行一个路径），macOS osascript / Linux zenity。调用方 ResourceLibraryView.tsx:435-446 `handlePickFiles`，失败回退 `input[type=file]`（注释：非 Tauri 浏览器调试）。文件夹版同款：`pick_folder_dialog`（storage/library.rs:461-503，FolderBrowserDialog）。
2. **纯前端 HTML input + FileReader/文件对象读取（拿内容不拿路径）**：ImportNotesDialog.tsx:384-392（`input type="file" multiple accept=".md,.markdown,.txt,.json"` 隐藏 + 按钮 `fileInputRef.current?.click()`），handleFileChange :153-158，handleDrop :160-166，handleFiles :127 起（FileList→File 逐个解析）。AiAttachments.tsx:61 同款。
3. **Tauri webview 级拖放（拿绝对路径）**：`getCurrentWebview().onDragDropEvent`（ResourceLibraryView.tsx:448-468；PipelineRunDialog.tsx:202-221），drop payload.paths 是 OS 绝对路径数组。PipelineRunDialog 无选择按钮，仅拖放。
- **结论**：导入 .excalidraw 若走"前端读内容"路径（import 后内容即存 sketches），第 2 条最省事且零后端改动；若想复用"路径→后端读"，第 1 条有完整可抄实现。

## Q3 sketches 后端域样板（drawio 域镜像清单）

- 目录：`src-tauri/src/sketches/{mod.rs, store.rs}`；命令层 `commands/sketches.rs`（薄锁转发，:29-34 lock_library 惯例）。
- store.rs 函数签名全集：
  - `sanitize_file_name(&str) -> AppResult<String>`（:101-133，禁 `/\:*?"<>|`+控制符、`.`/`..`、CON 等 Windows 保留名，剥 `.excalidraw` 后缀，空回退 DEFAULT_DOC_NAME :24）
  - `list_docs(dir) -> Vec<SketchDocMeta>`（:343-371，仅 `*.excalidraw`，按文件名排序，meta 从 JSON 扩展键宽松读取 lenient_meta :204-218，时间戳取文件系统 :327-340）
  - `get_doc(dir, file_name) -> SketchDoc`（:374-389，content=文件原文；NotFound→`AppError::Storage`）
  - `save_doc(dir, &SaveSketchInput) -> WriteResult`（:395-441，upsert：fileName 有值原名覆盖、空按 title 派生 + unique_file_name `-2` 去重 :154-166；content 非法 JSON 拒绝 :405-409；meta 优先级入参>场景键>磁盘键>默认）
  - `create_doc(dir, title) -> WriteResult`（:444-450，最小合法场景）
  - `update_doc_meta(dir, file_name, tags, status) -> SketchDocMeta`（:453-494）
  - `delete_doc(dir, file_name) -> DeleteResult`（:497-506，幂等 deleted:false）
  - `rename_doc(dir, file_name, new_title) -> WriteResult`（:511-553，写新文件+删旧；大小写改名短路 :524-537）
  - 原子写：`write_doc_with_meta`（:561-576）→ `files::write_tmp_fsync` + `files::replace_file`（storage/files.rs）。
- 命令层 7 个（commands/sketches.rs:38,47,58,77,87,98,109）；**注意 sketches_save/save_update_meta 有 tags 回写 SQLite tags 表的副作用**（:64-71,117-123），drawio 域 PRD R2 无 tags/status，可省。注册点：`mod sketches` lib.rs:17、ensure_dir lib.rs:58-60、invoke_handler lib.rs:232-238。
- paths 注册：LibraryPaths 结构字段（storage/library.rs:24-35）+ `from_root` join（:38-60，sketches_dir :44）+ 测试夹具补一行（:698-699）。drawio 域照此加 `drawio_dir`。

## Q4 前端域样板与接线点清单

- Hook 结构：useSketchesList（列表查询 + create/rename/delete/updateMeta mutations，useSketches.ts:91-174，React Query invalidate + doc 缓存 removeQueries）与 useSketches(单文档)分离；经 hooks/index.ts:82-89 桶导出。api.ts:441-469 七个方法镜像命令契约。
- sketches section 接线点（新增 drawio 逐条对照）：
  - `lib/constants.ts:71`（WorkspaceSection 联合；review 在 :74）
  - App.tsx：`useSketchesList` :112、页签 state `openedSketchFile` :227-228、TabAction `openSketch` :88-89、同步冲突路径映射 :265-266、删除确认 state :317-319、实例级 delete/flush ref :325-328、allCards 手绘条目 :357-375、section 切换重置 :480-489/561-576/606-621、requestAction `openSketch` :591-592、重复打开守卫 :746-750、渲染分支 `activeSection==="sketches" && openedSketchFile` :1299-1315
  - NavigationRail.tsx：props `sketchesCount`/`onCreateSketch` :61-62/75-76、快速新建 :568-571、"全部"计数求和 :617、NavItem :653-660
  - 网格卡片：NoteGridView.tsx:70 导入 SketchGridCard、:970 渲染（主网格即列表，PRD D7）。
- review section（12-08 最新参照，commit a71357a + App 挂载）：仅 5 处——constants.ts:74、Icons.tsx（ReviewIcon，+11 行）、NavigationRail.tsx:719-725（NavItem 无 count）、App.tsx:70（lazy import）、App.tsx:1327-1335（渲染分支）。比 sketches 简单得多：无页签、无 allCards、无后端。drawio 域含文档 CRUD，接线复杂度对齐 sketches 而非 review。

## Q5 静态资源本地服务与 drawio 落点评估

- 配置现状：tauri.conf.json:8 `devUrl=http://127.0.0.1:5173`、:10 `frontendDist=../dist`、:22 `csp:null`；vite.config.ts:34-37 build target chrome105、outDir dist。
- 先例：`viteStaticCopy` 已用于 excalidraw 字体（vite.config.ts:13-20，node_modules → dist/excalidraw-assets，dev+build 均生效；实测 dist/ 下已有该目录）。
- **自定义协议：lib.rs 无任何 `register_uri_scheme_protocol` 先例**（全文 0 命中）；assetProtocol 未配置；唯一本地 HTTP 服务是 ResourcePreviewServer（resources/preview_server.rs:53 绑 `127.0.0.1:0` + token 鉴权，:107 拼 URL，专用于资源流式预览）——为 drawio 起第二个 HTTP 服务没有必要。
- **结论对比**：
  - `public/drawio/`（vite 默认 publicDir 原样拷入 dist；dev 由 vite 静态服务；prod 由 tauri.localhost 服务）：零 Rust 改动、与现有惯例一致；iframe src 用相对路径（`drawio/index.html`）在两种 origin 下都成立。
  - 自定义协议：需新写 Rust handler + 资源定位，仓库无先例，收益仅是路径隔离，不推荐。
- node_modules 确认：**无 drawio/mxgraph 任何包**（仅 @excalidraw 一个图表相关包），符合 PRD"静态拷贝非 npm 包"。
- 附加注意：drawio webapp 内部脚本众多且非 ESM，vite 只原样拷贝不参与打包（publicDir 行为正确）；`build.target=chrome105` 不影响 iframe 内页面（iframe 有自己的文档）；iframe 内 drawio 无法访问 Tauri IPC（postMessage 是唯一通道，恰好符合 embed 协议）。

## Q6 .excalidraw 场景结构 vs 项目存储格式

- 官方 schema（node_modules/@excalidraw/excalidraw/dist/types/excalidraw/data/types.d.ts:24-35 `ImportedDataState`）：`type?/version?/source?/elements?/appState?(Partial<AppState>)/scrollToContent?/libraryItems?/files?` —— **全部可选**。`ExcalidrawInitialDataState`（excalidraw/types.d.ts:398）= Merge<ImportedDataState,…>。
- 项目格式 = 官方结构 + 顶层扩展键 title/tags/status（useSketches.ts:39-56）。**映射结论：elements/appState.viewBackgroundColor/files 三字段可直接透传**（parseSketchScene 恰好只取这三件）；导入文件里 appState 其余键（scroll/zoom/gridSize 等）会被自然丢弃（不进存储，视口按新文档默认）。图片元素 files 字典按 fileId 键控，透传无损。
- 版本兼容：项目 `@excalidraw/excalidraw ^0.18.1`（package.json:20）；`restore(data, localAppState, localElements)`（data/restore.d.ts:16）负责校验/修复旧版本元素——initialData 与 restoreElements 都走它（SketchView initialData 注释 :179-180 明示）。导入安全路径 = JSON.parse → 结构预检（顶层为对象、elements 为数组）→ `composeSketchJson(scene, 导入文件名, [], "draft")` → `api.sketchesSave({fileName:"", …})`。损坏/非对象文件：save 侧已拒绝（store.rs:405-409,897-909 连数组顶层都拒），但**建议前端预检以给出文件名相关的明确报错**（PRD R1）。

## Q7 mxfile 格式与 embed 协议（外部知识，仓库无资料）

- **mxfile 顶层结构**（.drawio 文件）：
  ```xml
  <mxfile host="app.diagrams.net" modified="…" agent="…" version="…" type="device" pages="2">
    <diagram id="UUID" name="页 1">
      <mxGraphModel dx="…" dy="…" grid="1" gridSize="10" … page="1" pageWidth="850" pageHeight="1100" math="0" shadow="0">
        <root>
          <mxCell id="0"/><mxCell id="1" parent="0"/>
          <mxCell id="2" value="文本" style="rounded=0;…" vertex="1" parent="1"><mxGeometry x="…" y="…" width="…" height="…" as="geometry"/></mxCell>
          <mxCell id="3" style="edgeStyle=…" edge="1" parent="1" source="2" target="4"><mxGeometry relative="1" as="geometry"/></mxCell>
        </root>
      </mxGraphModel>
    </diagram>
    <diagram …>…</diagram>
  </mxfile>
  ```
  - `<diagram>` 内容可为未压缩 XML 或压缩串（deflate→base64，`compressed="1"`）；编辑器保存 .drawio 默认未压缩。裸 `<mxGraphModel>`（无 mxfile 包装）也是合法输入。多页 = 多 `<diagram>`，PRD 验收仅首页可编辑即可。
- **embed 协议**（iframe src 形如 `…/index.html?proto=json&embed=1&ui=min&lang=zh&autosave=1&noSaveBtn=1`）：
  - 宿主→drawio：`{action:"load", xml:"<mxfile>…"}`（收到 init 后发）；`{action:"export", format:"png|xml…", …}`；`{action:"exit"}`；`{action:"configure", config:{…}}`（可自定义 UI/字体，可选）。
  - drawio→宿主：`{event:"init"}`（就绪，load 前必须等它）；`{event:"save", xml, pages?…}`（点保存/saveAndExit）；`{event:"autosave", xml}`（autosave=1 时随编辑触发——PRD 防抖回写主要挂这个）；`{event:"exit", xml?}`；`{event:"export", data}`。
  - `proto=json` 切 JSON 消息（缺省为 XML 字符串消息）；`embed=1` 隐藏云存储 UI；`modified=unsavedChanges` 可控制标题提示。双方都用 `window.postMessage(msg, "*")`，宿主按 `event.source` 过滤（见坑总览 6）。

## Related Specs / 参照物

- `.trellis/tasks/12-08-sketch-import-drawio/prd.md` — R1-R5 与验收
- `src-tauri/src/flowcharts/store.rs` — 与 sketches 平行的另一份域样板（store.rs:1 注释互引）
- `docs/QYNote-improvement-plan.md` — 仓库文档（无 drawio 内容）

## Caveats / Not Found

- 仓库内无 drawio/mxfile/embed 协议资料（Q7 为模型知识，未经本仓库验证；embed 消息字段名建议实现期以本地 drawio 源码 index.html + Elements.js 的 PostMessage 段核对）。
- 未实测 WebView2 下 tauri.localhost 内 iframe 加载数千文件的 drawio webapp 的性能；SW 剥离与语言包裁剪清单属 design 阶段工作。
- PipelineRunDialog 无文件选择按钮（仅拖放），PRD 提及的"PipelineRunDialog 文件选择"实为 onDragDropEvent 通道。
