# 手绘白板（原生 Excalidraw）— 技术设计

## 0. 总体

完整复制 flowcharts 域的「纯文件 IO 域 → 薄命令层 → api/types → hook → 视图 → 网格卡片 → 导航过滤」链路，存储格式换成官方 `.excalidraw` JSON。前端编辑器用官方 `@excalidraw/excalidraw`，资产本地化保证离线。

```
NavigationRail(手绘, kindFilter="sketch")
  → 主网格 SketchGridCard（allCards 注入）
    → 文档页签(kind "sketch") → SketchView（侧栏 + Excalidraw）
      → useSketches（防抖保存）→ api.sketches* → commands::sketches → sketches::store → <root>/sketches/*.excalidraw
```

## 1. IPC 契约（camelCase，前端 api.ts 对齐）

| 命令 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `sketches_list` | - | `[{ fileName, title, tags, status, createdAt, updatedAt }]` | 轻量列表（元数据来自文件 JSON 扩展键） |
| `sketches_get` | `{ fileName }` | `{ fileName, title, tags, status, content }` | content = 文件原始 JSON 全文 |
| `sketches_save` | `{ input: { fileName, title, content, tags?, status? } }` | `{ fileName }` | fileName 空 = 按 title 派生 + `-2` 去重；title 变化回写 JSON 扩展键 |
| `sketches_create` | `{ title }` | `{ fileName }` | 新建最小合法场景 JSON |
| `sketches_delete` | `{ fileName }` | `{ deleted }` | 幂等，不存在返回 false |
| `sketches_rename` | `{ fileName, title }` | `{ fileName }` | 改文件名 + 回写 title 键；冲突自动 `-2` |
| `sketches_update_meta` | `{ fileName, tags?, status? }` | `SketchListItem` | 回写 tags/status 并把新标签并入公用 tags 表 |

types.ts 对应：`SketchListItem` / `SketchDoc` / `SketchSaveInput` / `SketchFileNameResult` / `SketchDeleteResult`，全部镜像 Flowchart* 结构（`markdown` → `content`）。

## 2. 后端模块

- `src-tauri/src/sketches/`：`mod.rs`（re-export）+ `store.rs`（纯文件 IO，全函数 `&Path` 入参、无状态，同 flowcharts::store）。
  - `SketchDoc` = `{ file_name, title, tags, status, content }`；meta 序列化进 JSON 顶层扩展键 `title`/`tags`/`status`。
  - 文件名派生：title 过滤非法字符（同 flowcharts `sanitize`），空标题回退「手绘」；冲突 `-2`。
  - `read_doc`：serde_json 解析失败或扩展键缺失 → 容错为 `title=文件名去扩展名, tags=[], status=draft`，content 返回原文（前端 restore 再兜底）。
  - `mtime` 提供列表 createdAt/updatedAt（flowcharts 同款）。
- `storage/library.rs`：`LibraryPaths.sketches_dir = root.join("sketches")`（含移动库迁移 copy 清单与既有测试更新点）。
- `commands/sketches.rs`：薄锁转发（同 flowcharts.rs，`update_meta`/`save` 后写公用 `tags` 表）。
- `lib.rs`：`mod sketches;` + setup 惰性 `ensure_dir` + `generate_handler!` 追加七命令。
- `sync/manifest.rs`（三处照搬 flowcharts 模式）：
  - `scan_local`：`sketches/` 下 `*.excalidraw`（排除 `.tmp`），meta=None；
  - `validate_sync_path`：放行 `sketches/` 前缀；
  - `conflict_copy_path`：`sketches/conflict-<uuid>.excalidraw`。

## 3. 文件格式

官方 `.excalidraw` JSON（原生可打开）+ QYNote 扩展键：

```json
{
  "type": "excalidraw",
  "version": 2,
  "source": "qynote",
  "elements": [],
  "appState": { "viewBackgroundColor": "#ffffff" },
  "files": {},
  "title": "手绘 1",
  "tags": [],
  "status": "draft"
}
```

- 前端保存时构造：`{ type, version: 2, source: "qynote", elements, appState: { viewBackgroundColor }, files, title, tags, status }`（appState 只挑持久字段，不存缩放/滚动）。
- restore 忽略未知顶层键 → 文件在 excalidraw.com / Obsidian 等原生环境无损打开。

## 4. Excalidraw 集成（前端关键点）

1. 依赖：`@excalidraw/excalidraw`（最新稳定，peer react 17/18 兼容现项目 18.3）+ devDep `vite-plugin-static-copy`。
2. `vite.config.ts`：`viteStaticCopy` 拷贝包内资产到 `dist/excalidraw-assets`；dev 模式同插件生效。
   **已核实（0.18.1 实际布局）**：0.18 图标已内联为 SVG 组件、语言包走 bundle 内动态 import，唯一经 `EXCALIDRAW_ASSET_PATH` 解析的是**字体**——包内路径 `dist/prod/fonts/`，拷贝后产物为 `dist/excalidraw-assets/fonts/<Family>/*.woff2`（9 字体族 234 文件）。设计期「excalidraw-assets 图标目录」是 0.17 布局，不再适用。
   版本钉死：`vite-plugin-static-copy@^2.3.2`（最新 4.x peer 要求 vite ≥6，项目 vite 5.4.21 不兼容）。
3. `index.html`：`<head>` 内提前 `window.EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/"`（先于任何 Excalidraw 代码执行）。
4. `SketchView`：`const Excalidraw = lazy(() => import("@excalidraw/excalidraw"))` + Suspense 加载态；props：`initialData`（restore 解析 content，失败传 null 空场景）、`onChange`（防抖保存）、`langCode="zh-CN"`、`theme`（useTheme 深浅色映射）。
5. 保存数据流：`onChange(elements, appState, files)` → hook 组装 §3 JSON → 防抖 800ms `sketchesSave`；文档切换 / 视图卸载 / 删除前 flush。
6. v1 不持久化缩放与滚动位置（与画布视口存储解耦，避免污染画布域代码）。

## 5. 前端接线（镜像 flowchart 的改动点清单）

| 文件 | 改动 |
|---|---|
| `lib/types.ts` | Sketch* 五类型（Flowchart* 段之后追加） |
| `lib/api.ts` | 七方法封装 |
| `hooks/useSketches.ts`（新） | 列表 + 打开 + 防抖保存 + flush；`hooks/index.ts` re-export |
| `components/SketchView.tsx`（新） | 侧栏 + 懒加载编辑器，镜像 FlowchartView 布局骨架 |
| `components/SketchGridCard.tsx`（新） | 图标 + 名称 + 标签/状态 + 时间，镜像 FlowchartGridCard |
| `components/Icons.tsx` | 手绘图标（pencil/pen 风格，与现有一致的内联 SVG） |
| `lib/constants.ts` | `ContentCategory` + `"sketch"`、CATEGORY_LABELS/OPTIONS 追加「手绘」 |
| `components/NavigationRail.tsx` | 画布之下插「手绘」项（新建菜单 + 过滤项 + counts） |
| `App.tsx` | `DocumentTabKind` + "sketch"、`openSketch` action、openedSketchFile、handleSelect/Create/Rename/Delete/Confirm + 确认弹窗 + allCards 注入 + 视图渲染分支 |

## 6. 错误与兼容

- 重名/非法文件名沿用 store 层 `-2` 去重 + AppError 既有变体（无新错误类型）。
- 损坏 `.excalidraw`：后端容错返回原文，前端 restore 失败按空场景打开并提示（不阻断）。
- 多页签并发打开同一手绘：最后保存胜出（与 flowcharts 同语义，不做 CRDT）。

## 7. 素材库（2026-12-02 增补，D8/D9）

存储：`<root>/excalidraw-libs/*.excalidrawlib`（官方库 JSON：新格式 `{libraries:[{libraryItems:[…]}]}` / 旧格式 `{libraryItems:[…]}`，解析兼容两者）。v1 不入 sync scan。

IPC 契约（camelCase，冻结）：

| 命令 | 入参 | 返回 |
|---|---|---|
| `excallibs_search` | `{ query }` | `{ items: [{ id, name, description, sourceUrl, tags }] }`（catalog 过滤；query 空返回前 50） |
| `excallibs_download` | `{ input: { url, name } }` | `{ fileName }`（name sanitize + `-2`；内容必须解析为合法 excalidrawlib） |
| `excallibs_list` | - | `[{ fileName, name, itemCount }]` |
| `excallibs_delete` | `{ fileName }` | `{ deleted }` |

- catalog 源：`https://libraries.excalidraw.com/libraries.json`（实现时 curl 实测；若失效从站点 JS 里找真实数据地址），内存 TTL 缓存（10 分钟）避免每次搜索拉全量。
- 下载用 reqwest（picgo/client.rs 先例）：仅允许 http(s)，内容解析校验后才落盘；不入 sync。
- 前端拖拽插入：面板逐项 HTML5 drag → canvas drop 用 `excalidrawAPI.getSceneCoords({clientX, clientY})` 换场景坐标，元素 `restoreElements` 规范化后重生成 id/seed 再并入 scene。

## 8. 回滚

- 前后端与依赖各自独立可回滚：后端域/命令注册一个提交单元；前端接线一个提交单元；依赖 + vite 配置一个提交单元。任一回滚不影响既有笔记/画布/流程图路径。
