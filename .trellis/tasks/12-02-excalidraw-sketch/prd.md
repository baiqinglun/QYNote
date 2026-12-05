# 手绘白板（原生 Excalidraw）

## Goal

在导航栏「画布」之下新增「手绘」区，采用**原生官方 Excalidraw**（`@excalidraw/excalidraw` React 组件）提供手绘白板能力。手绘文档（`.excalidraw` 场景 JSON）本地持久化、纳入同步，完全离线可用（不加载任何 CDN 资源）。

## Background

- 用户原话：「在画布下面新增一个手绘，采用原生excalidraw」——入口位于导航栏画布项之下；实现直接用官方组件，不自研画布、不做深度定制。
- 项目已有同构先例：流程图域（`flowcharts/` 纯文件 IO + 命令层薄转发 + useFlowcharts + FlowchartView + FlowchartGridCard + 导航过滤项），本任务完整复制这条链路。
- Excalidraw 默认从 CDN 拉图标/字体，桌面离线场景必须把资产本地化（`EXCALIDRAW_ASSET_PATH` + vite 静态拷贝）。

## Decisions（推荐默认，最终总结呈现）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 组件来源 | 官方 `@excalidraw/excalidraw`（最新稳定 0.18.x），原生 UI 不换皮；`langCode="zh-CN"`（内置中文包）、`theme` 跟随应用深浅色 |
| D2 | 存储 | `<root>/sketches/<文档名>.excalidraw`；文件体 = 官方 `.excalidraw` JSON（type/version/source/elements/appState/files），另加顶层扩展键 `title`/`tags`/`status`（官方 restore 忽略未知键，文件仍可在原生 Excalidraw 打开） |
| D3 | 后端域 | `sketches` 域纯文件 IO（镜像 flowcharts）：list/get/save/create/delete/rename/update_meta 七命令；sync scan 纳入 `sketches/*.excalidraw`（meta=None，同 flowcharts/templates 扩展点） |
| D4 | 编辑器加载 | React.lazy 懒加载 Excalidraw（bundle 体积隔离）；防抖 800ms 自动保存 + 切换文档/视图 flush（同流程图节奏） |
| D5 | 资产本地化 | `vite-plugin-static-copy` 把包内 `excalidraw-assets` 拷进构建产物；`window.EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/"` 在入口 HTML 提前设置，断网可用 |
| D6 | 导航入口 | NavigationRail「画布」之下插入「手绘」（kindFilter="sketch"），主网格以 SketchGridCard 呈现（图标 + 名称 + 标签/状态，v1 无实时缩略图），点卡片以文档页签打开 SketchView |
| D7 | 文档列表 | ~~视图内左侧文档列表~~（2026-12-02 用户验收反馈改定：**不要视图内列表**）——与笔记/画布一致：主网格手绘卡片即列表，点卡片开文档页签进编辑器；SketchView 为单文档编辑视图，视图骨架对齐 CanvasView 的文档 chrome |
| D8 | 素材库（2026-12-02 新增） | 从官方市场 libraries.excalidraw.com 搜索素材库（.excalidrawlib）；下载保存到库根目录 `excalidraw-libs/`；素材面板内**逐项 HTML5 拖拽**到手绘布、落在指针位置插入（getSceneCoords 换算场景坐标，插入元素重新生成 id/seed）；搜索/下载在线，使用离线 |
| D9 | 素材同步 | `excalidraw-libs/` 为第三方素材缓存，v1 **不纳入** sync scan（避免大体积三方资产全量同步）；后续需要再加 manifest 三处扩展 |

## Requirements

### R1 后端

- `sketches` 域：`sketches_list` / `sketches_get` / `sketches_save` / `sketches_create` / `sketches_delete` / `sketches_rename` / `sketches_update_meta`；文件名安全过滤 + 重名自动 `-2`；库打开时惰性建 `sketches/` 目录（同 flowcharts，失败不阻断启动）。
- `.excalidraw` JSON 解析：title/tags/status 扩展键缺省容错（损坏文件按空场景打开，不崩）。
- 同步扩展：`scan_local` 纳入 `sketches/`（meta=None 跳过 db 调和）、`validate_sync_path` 放行 `sketches/` 前缀、冲突副本落 `sketches/conflict-<uuid>.excalidraw`——三处均为 manifest.rs 既有模式照搬。

### R2 前端

- `types.ts` / `api.ts`：Sketch* 类型与七命令封装（camelCase，镜像 Flowchart*）。
- `useSketches` hook：列表 + 当前文档读写 + 防抖自动保存 + flush（镜像 useFlowcharts）。
- `SketchView`：文档列表侧栏 + Excalidraw 编辑区；新建/重命名/删除；编辑区懒加载，加载态兜底。
- `SketchGridCard` + 主网格合并（allCards 注入 sketch 项）；导航过滤 `kindFilter === "sketch"`。
- App.tsx：页签 kind "sketch"、`openSketch` action、打开/建/删/改状态机与确认弹窗（全部镜像 flowchart 路径）。

## Out of Scope (v1)

- 网格卡片实时缩略图（Excalidraw exportToSvg 预览，留后续）
- 手绘导出 png/svg 额外入口（Excalidraw 原生导出菜单已自带）
- 手绘内图片素材库管理（跟随 Excalidraw 原生粘贴/拖入，随场景自包含保存）
- 协同编辑、AI 生成图形

## Acceptance Criteria

- [ ] 导航栏「画布」之下出现「手绘」入口；点击后主网格按手绘过滤
- [ ] 新建手绘直接进入 Excalidraw 编辑器；绘制后 800ms 防抖落盘，重开不丢内容
- [ ] 重命名（自动 -2 去重）、删除（确认弹窗 + 页签级联关闭）正常
- [ ] 断网状态打开手绘编辑器：图标/字体/中文 UI 全部正常（无 CDN 请求）
- [ ] `sketches/*.excalidraw` 纳入 sync scan（meta=None），路径校验与冲突副本规则生效
- [ ] `npm run build`（tsc + vite）与 `cargo check`、`cargo test` 全绿

## Notes

- 实现排队约束同流程图任务：lib.rs / sync scan / types.ts / hooks index 属多任务共享冲突链，改动保持最小侵入。
- Excalidraw 包内 assets 实际路径随版本不同（0.17 为 `dist/excalidraw-assets`，0.18 可能在 `dist/prod/` 下），以安装后 `node_modules/@excalidraw/excalidraw/dist` 实际结构为准。
