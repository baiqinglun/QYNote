# 网页资源（URL 收藏）— 执行计划

> 扩展现有 resources 域，全程参照 research.md 行号地图就近照搬既有模式，不发明新结构。
> 每阶段独立可验证、可回滚。

## 阶段 A：后端（schema → model → service → commands → mcp/sync）

- [x] A1 `src-tauri/src/storage/schema.rs`：追加 `SCHEMA_V14`（`ALTER TABLE resources ADD COLUMN url TEXT NOT NULL DEFAULT ''`）；`src-tauri/src/storage/db.rs` `migrations()` 登记 + 表存在性检查清单核对；照 v11 专测模式补 v14 迁移测试（旧行 url 默认空串）
- [x] A2 `src-tauri/src/resources/model.rs`：`ResourceCategory::Web`（as_str/FromStr 对位，`classify_category` 不动）；`ResourceItem` 增 `url: String`；`AddWebResourceInput` / `UpdateWebResourceInput`（camelCase）
- [x] A3 `src-tauri/src/resources/service.rs`：`require_valid_http_url`（trim/前缀/空白/长度 ≤2048）→ `add_web_resource` / `update_web_resource`（行映射函数补 url 列；web 行 stored_name=`web-{uuid}`、extension="web"、sha256=""、size_bytes=0）；`delete_resource` web 分支只删行；`open_resource` / `read_resource_preview` web 行 InvalidInput；`query_resource_with_path` web 兜底分支；SQL 全绑定参数
- [x] A4 `src-tauri/src/commands/resources.rs`：`add_web_resource` / `update_web_resource` 薄锁转发两命令；`src-tauri/src/lib.rs` `generate_handler!` 追加
- [x] A5 `src-tauri/src/mcp/tools.rs`：`read_resource_text` web 分支（`# name\nurl\n\ndescription`）+ `is_text_resource` web 可读
- [x] A6 `src-tauri/src/sync/config.rs`：`default_resource_sync_rules` 补 web key（enabled、无上限）+ 断言测试
- [x] A7 后端测试（service.rs `#[cfg(test)]`，照既有 setup()）：design.md §8 的 1-7 项
- [x] A8 自动识别标题（D10，2026-12-06 用户追加）：`resources/service.rs` 增 `fetch_web_page_title`（async；reqwest 10s 总/5s 连接超时 + `QYNote/0.1` UA + 512 KiB 截断；网络/解析失败一律 Ok(None)，仅非法 url 走 InvalidInput）与纯函数 `extract_html_title`（`<title>` 优先、`og:title` 回退、基础实体解码、空白折叠、≤200 字符）；`commands/resources.rs` 暴露 `fetch_web_page_title`（async fn，模式照 commands/ai.rs）+ `lib.rs` generate_handler 追加；单测覆盖 extract_html_title 矩阵（design.md §8 第 10 项，网络路径不测）
- [ ] 验证：`cd src-tauri && export PATH="/c/Users/bql/.cargo/bin:$PATH" && cargo fmt && cargo check && cargo test` 全绿

## 阶段 B：前端类型 / api / hooks / 纯逻辑

- [x] B1 `src/lib/types.ts`：`ResourceItem` 增 `url: string`；`AddWebResourceInput` / `UpdateWebResourceInput`（与 §1.3 逐字段对齐，含中文注释）
- [x] B2 `src/lib/api.ts`：`addWebResource` / `updateWebResource`（invoke `add_web_resource` / `update_web_resource`）
- [x] B3 新建 `src/lib/webResource.ts`：`validateHttpUrl`（合法返回 null，否则中文错误文案）+ `normalizeUrlInput`（漏协议补 https://）；`src/lib/webResource.test.ts`（裸 assert，覆盖：http/https 通过、空串、ftp://、含空格、补协议、超长）
- [x] B4 `src/hooks/useResources.ts`：`useAddWebResource` / `useUpdateWebResource`（失效 `["resources"]`、`["tags"]`、`["note-links"]`，镜像 useAddResource/useUpdateResource）；`src/hooks/index.ts` 如有 re-export 补
- [x] 验证：`npx tsc --noEmit` + `npm run test:frontend` 通过

## 阶段 C：视图与接线

- [x] C1 `src/lib/constants.ts`：`RESOURCE_CATEGORY_LABELS`/`OPTIONS` 增「网页」
- [x] C2 `src/components/ResourceLibraryView.tsx`：`getCategoryIcon` web 分支（地球/链接内联 SVG，风格对齐现有图标）；工具栏「添加网页」按钮 + 表单对话框（网址*/标题*/标签 TagInput/备注 textarea；normalize → validate → 提交 `addWebResource`；失败行内提示）；网格与列表项 web 分支（标题 + truncate URL 行 + 标签 + 备注摘要；主点击 openExternalLink；隐藏大小/扩展名徽标）
- [x] C3 `src/components/ResourceDetailPanel.tsx`：web 分支——URL 区块（「打开网页」openExternalLink + 「复制 URL」）；名称/网址/标签/备注编辑（`updateWebResource`，tags=None 保留语义沿用现有 handleTagsChange 节奏）；隐藏文件预览与文件属性表；反链/删除照旧
- [x] C4 `src/App.tsx`：`openResource` action web 分支 → `openExternalLink(item.url)`（覆盖笔记引用面板/NoteProperties/AiAttachments 入口）
- [x] C5 `src/components/LinkPickerPopover.tsx`：资料项副标题 web 显示 URL
- [x] C6 添加表单自动识别标题（D10）：URL 字段校验通过后调 `api.fetchWebPageTitle`（types/api 封装同 B1/B2 模式）；标题框获取中加载态；取到且标题未被用户手输 → 回填；失败静默不弹错不阻塞提交；手输标题永不覆盖
- [x] C7 移除标签筛选条（D11，2026-12-06 用户反馈）：删 ResourceLibraryView 搜索框下方标签筛选条 JSX（801-833 一带）；`selectedTag` 状态、`filteredResources` 过滤分支与重置逻辑一并移除；网格/列表卡片标签徽标改纯展示（去点击筛选，保留样式）；搜索框按标签关键词搜索保留不动
- [x] 验证：`npm run build` 全绿（C6 后需复跑）

## 阶段 E：同步 + 分类调整（D12/D13/D14，2026-12-06 用户追加）

> 先读 design.md §9/§10。本阶段触及同步子系统与 schema 迁移，改动保持最小侵入；既有 code/media 相关测试随枚举调整一并改写，不得删除覆盖。

- [ ] E1 分类调整后端：`ResourceCategory` 枚举（删 Code、Media→Audio/Video，as_str/FromStr 对位）；`classify_category` 重映射（代码扩展→Other、音频/视频扩展与 MIME 拆分）；全仓 exhaustive match 补齐（含 E 阶段前 agent 已改过的 engine/manifest web 处理一并核对）；SCHEMA_V15 迁移（code→other、media 按 CASE 拆分，design §10 SQL）+ 迁移专测
- [ ] E2 web 载体文件与同步：`add_web_resource` 写 `<id>.web`（tmp+fsync+replace，commit 失败清盘）；`update_web_resource` 原子重写载体文件；`delete_resource` web 分支删行+删载体文件；stored_name 改真实文件名、sha256/size 取真实值；`load_resource_meta` 增 url、`reconcile` 建行补 url 列；web 规则 enabled 无上限且不受大小过滤；旧格式（stored_name=`web-<uuid>` 无文件）启动自愈函数（幂等）+ setup 调用；测试：scan 含 web 文件、reconcile 建行含 url、update 后 hash 变化、自愈、冲突副本容错
- [ ] E3 sync config 与设置 UI：默认规则去 code、增 audio/video；加载归一化（media→audio+video 继承、code→other 并入、未知键丢弃）+ 测试；设置界面资源同步规则分类清单更新；**大小上限仅对附件类目（document/image/audio/video/archive/other）显示与生效，web 固定启用不显示大小输入（D13）**
- [ ] E4 前端分类链路：`RESOURCE_CATEGORY_LABELS/OPTIONS`、`getCategoryIcon`（音频/视频新图标、代码图标移除）、分类计数/筛选/卡片/详情展示、`categoryCounts` Record 类型；MCP list_resources category 注释
- [ ] E5 阶段验证：`cd src-tauri && export PATH="/c/Users/bql/.cargo/bin:$PATH" && cargo fmt && cargo check && cargo test` + `npm run build` + `npm run test:frontend` 全绿

## 阶段 D：整体验证

- [x] D1 `npm run build`（tsc + vite）通过
- [ ] D2 `npm run test:frontend` 通过；`cd src-tauri && cargo fmt --check && cargo check && cargo test` 通过
- [ ] D3 手动冒烟（`npm run tauri dev`）：添加网页（含非法 URL 拦截）→ 列表/分类筛选 → 卡片点击打开浏览器 → 详情改标题/URL/标签/备注 → 笔记内插入引用 → 笔记「引用资料」可点开 → web 详情反链显示笔记 → 删除被引用条目被拒 → 删除无引用条目成功
- [ ] D4 对照 prd.md 验收标准逐条勾选

## 审查关口

- 阶段 A 结束：IPC 契约冻结（design.md §1 表字段名此后不再改；前端 B/C 只按契约消费）
- 所有共享冲突链文件（lib.rs / schema.rs / db.rs / types.ts / sync config）只追加、不改既有语义
- C2/C3 是最大改动面：web 分支全部前置，不改动文件型资料既有渲染路径语义

## 回滚点

- A：revert 后端提交单元（schema/db/model/service/commands/mcp/sync config 同 revert；V14 已迁移的库残留空列无害）
- B：revert 前端类型/api 提交单元
- C：revert 视图接线提交单元，互不影响
