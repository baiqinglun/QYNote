# Design：手绘导入 excalidraw + drawio 域

基于 research.md。**前后端按本文契约并行实现**（后端只碰 src-tauri/，前端只碰 src/ 与 scripts/、public/）。

## 0. 关键决策

| 决策 | 采用 |
|------|------|
| drawio 静态资源落点 | `public/drawio/`（vite publicDir 直接拷贝进 dist；dev=127.0.0.1:5173、prod=tauri.localhost 下 iframe 相对路径 `drawio/index.html` 均同源可行，CSP 为 null） |
| 资源获取 | `scripts/fetch_drawio.py`：下载 pin 版本的 drawio 官方 release webapp → 裁剪 → 输出到 `public/drawio/`；`public/drawio/` 进 .gitignore（大体量产物不入库，同 target-testrun 先例），package.json 加 `setup:drawio` 脚本，DrawIOView 对资源缺失显示引导态 |
| 同步 | **v1 不接入 sync**（sync/manifest.rs 属 12-06 在途文件，不碰；PRD 非目标，后续任务再接） |
| 文件选择 | 前端 `input[type=file]`（ImportNotesDialog 先例），JS 直读文本，无需后端选盘 |
| 手绘导入语义 | 导入即新建（读 JSON → 校验 `elements` 数组存在 → 复用 `parseSketchScene`/`composeSketchJson` 同构透传 → 走既有 `useSketches` 保存链），不覆盖当前画布 |

## 1. 后端：drawio 域（镜像 sketches）

- `storage/library.rs`：paths 加 `drawio_dir = root/drawio`（照 sketches_dir :44 模式）+ `ensure_dir` 接线（lib.rs :54 附近照 sketches 的调法）。
- 新 `src-tauri/src/drawio/{mod,store}.rs`，镜像 `sketches/store.rs` 全套（8 函数）：
  - `list_drawios(dir) -> Vec<DrawioMeta>`（file_name / size_bytes / updated_at；按 updated_at 降序，照 sketches 排序惯例）
  - `get_drawio(dir, name) -> DrawioFile`（不存在返回 exists:false 不报错，照 diary/sketches 先例）
  - `save_drawio(dir, name, xml) -> DrawioMeta`：**XML 良构校验**（`quick-xml` 或手写轻校验：能被 XML 解析器接受；禁用 sketches 的 JSON 校验）+ tmp+rename 原子写
  - `delete_drawio` / `rename_drawio`（重名冲突 -2 语义照 sketches；名称 sanitize + `unique_file_name` 照抄）
  - 文件名规则：`<sanitize>.drawio`（sanitize/unique 逻辑从 sketches 移植或提公共，不跨域破坏）
- 新 `commands/drawio.rs`：`drawio_list / drawio_get / drawio_save / drawio_delete / drawio_rename` 五命令 + lib.rs `generate_handler` 注册 + `mod drawio;` 声明。
- 禁改：sync/*（12-06 在途）、sketches/*（只读参照）、notes/service.rs（12-06 混合中）。

## 2. drawio 资源打包（scripts/fetch_drawio.py + public/drawio/）

- 脚本：pin 官方稳定版（实现代理定版并在报告记录版本号），下载 release 的 webapp 归档 → 解出 webapp → **裁剪**：删除 Service Worker 注册相关（service-worker.js / sw 注册片段）、`/webapp/video`、demo 插件、mailchimp 等 → 保留 index.html、js/（app.min.js、viewer.min.js、proto.min.js 等核心）、shapes/、stencils/、img/、resources/（至少 zh + en）、styles/ → 输出 `public/drawio/`。
- `.gitignore` 加 `public/drawio/`；`package.json` scripts 加 `"setup:drawio": "python scripts/fetch_drawio.py"`。
- DrawIOView 加载 iframe 前探测 `drawio/index.html` 可达（fetch HEAD 404 → 引导态「运行 npm run setup:drawio 获取离线资源」）。
- 校验：`npm run build` 后 `dist/drawio/` 存在（资源就绪时）。
- **包体增量实测（R4 记录，v32.8.2，2026-12-08）**：`public/drawio/` 约 45.2 MB
  （归档全量数十 MB 裁剪后；删 SW/video/demo/plugins/templates/shapes dev 源/
  50 余种非中英语言包），`npm run build` 后 `dist/drawio/` 同量级（约 45 MB），
  经 vite publicDir 原样拷贝，不参与打包、iframe 懒加载，不拖累首屏。

## 3. 前端：接线 + DrawIOView + 编辑器

### 3.1 接线（镜像 sketches，参照 12-08 review 的最新接线清单）
- constants.ts `WorkspaceSection` 加 `"drawio"`；NavigationRail 在手绘按钮之下加「DrawIO」NavItem（新 DrawioIcon，Svg 风格同 DiaryIcon）。
- App.tsx：research 列出的约 15 处接线点（switchSection、懒加载 lazy import、渲染分支、workspaceViewKey 兜底语义核对——照 review 先例预计零改动）；不触 12-06 区域。

### 3.2 DrawIOView（src/components/drawio/DrawIOView.tsx）
- 顶栏同 DiaryView 构造：标题 + 新建 + 导入按钮。
- 列表：网格卡片（新 DrawioGridCard，照 SketchGridCard 骨架；无实时缩略图，显示 名称/大小/更新时间 + hover 操作）。
- 状态机：列表态 ↔ 编辑态（打开某文件）；改名/删除走既有对话框惯例（ConfirmDialog 删除确认、重名 -2 notice）。
- 空态/资源缺失态/加载态三态齐备。

### 3.3 编辑器（src/components/drawio/DrawioEditor.tsx，新 lib/src/lib/drawioEmbed.ts）
- iframe：`src="drawio/index.html?embed=1&proto=json&ui=min&noSaveBtn=1&noExitBtn=1&libraries=1"`（相对路径；sandbox 不设 allow-same-origin 以外多余权限，保持默认）。
- postMessage 协议（src/lib/drawioEmbed.ts 纯函数封装 + 类型）：
  - 收 `{event:"init"}` → 发 `{action:"load", xml}`
  - 收 `{event:"autosave"|"save", xml}` → 宿主 **800ms 防抖**调 `drawio_save`
  - 收 `{event:"exit"}` → flush 后回列表
  - 消息源校验：仅接受 iframe contentWindow 来源
- 挂起保存：保存 pending 标记进 `registerExitFlush`（复用 autoSave 注册表）；切走/关闭编辑态先 flush（静默）。
- 导入 `.drawio`：input[type=file] 读文本 → XML 良构预校验（与后端同规则的前端版，放 drawioEmbed.ts 或独立 lib）→ `drawio_save`（unique_file_name 后端兜底）→ 打开。

### 3.4 手绘导入（SketchView.tsx + useSketches）
- 顶栏加「导入」按钮（照 SketchView 既有工具区风格）→ input[type=file] accept=".excalidraw" → 读 JSON：
  - 校验：可解析 + `elements` 为数组；失败 → 既有错误 notice，不落盘
  - 透传 elements/viewBackgroundColor/files；`title = 文件名去扩展名`，tags/status 用默认 → 组项目格式 → 既有创建链新建并打开（重名后端 unique 兜底）

## 4. 测试

- Rust：drawio store CRUD（tempdir，照 sketches 测试模式）、XML 校验矩阵（合法 mxfile/非法串/非 XML 的 JSON）、sanitize/unique、原子写。
- 前端：`src/lib/drawioEmbed.test.ts`（消息类型守卫/防抖窗口纯函数部分）、导入校验纯函数矩阵；不 import react。
- 全量：`cargo check` + `cargo test`（--skip resources::service 两项与 mcp 联网项）+ `npm run build` + `npm run test:frontend`。

## 5. 红线

- 不碰 sync/*、resources/*、mcp/*、notes/service.rs、ai/*、commands/{ai,fonts,resources,sync}.rs（12-06 在途集）。
- sketches/flowcharts 既有域与 UI 零回归；不新增 npm 依赖；drawio 资源不入 git。
- 手绘导入失败绝不产生半成品 sketch 文件（先全量校验再创建）。
