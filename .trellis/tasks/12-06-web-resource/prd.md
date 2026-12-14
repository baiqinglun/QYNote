# 网页资源（URL 收藏）

## Goal

在资料库中新增「网页」类型资源：用户录入标题与网址、打标签、写备注；网页资源可被其他笔记通过 `resource://` 引用关联，详情面板展示反链（被哪些笔记引用）。与现有文件型资料在同一资料库视图内统一呈现、筛选与管理。

## Background

- 用户原话：「新增一个网页资源功能，支持输入标题、网址、打标签、备注，以及被其他笔记关联」。
- 现有资料库（`resources` 域）是文件型语义（落盘文件 + sha256 + 预览）；网页资源没有盘上实体文件，属于纯元数据条目。
- 笔记关联资料机制已完备：正文 `[name](resource://<uuid>)` → 保存时 `insert_resource_links` 全量替换 `note_resource_links` → 详情面板反链展示。网页资源直接复用，零新表。
- 无文件语义的既有先例：`add_linked_resource`（本地链接资源，不落盘、sha256 空串、删除不碰文件系统）；`source_path` 列 v13 注释明确「路径仅存本地，不参与同步」。

## Decisions

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 归属 | 扩展现有资料库 `resources` 域，新增 category `web`；不建独立书签模块（用户已确认） |
| D2 | 存储 | ~~纯 DB 条目，stored_name 合成值~~ **（D12 改定，2026-12-06）**：web 资源落**元数据载体文件** `<root>/resources/<id>.web`（JSON，含 url），DB 行 `stored_name` 用真实文件名，sha256/size 取文件真实值；文件极小（几百字节），作同步载体 |
| D3 | 同步 | ~~v1 不纳入 sync manifest~~ **（D12 改定，2026-12-06 用户明确要求资料库信息同步）**：web 资源纳入 sync——文件走既有文件管道，manifest meta 增 `url` 字段，云端 reconcile 据此建行 |
| D4 | URL 校验 | 服务层与前端双重校验：trim 后必须 `http://` 或 `https://` 前缀、无空白字符、长度 ≤ 2048；违规 `InvalidInput` |
| D5 | 命令面 | 新增 `add_web_resource` / `update_web_resource` 两命令；列表/删除/反链/引用计数复用现有命令；`delete_resource` 对 web 行删行 + 删 `<id>.web` 载体文件；`open_resource` web 行给出明确 InvalidInput 提示（前端对 web 直接调 `openExternalLink`） |
| D6 | 笔记关联 | 复用 `resource://<uuid>` 正文引用 + `note_resource_links`；LinkPickerPopover 资料页签自动包含 web 项（显示 URL 副标题）；笔记引用面板/属性区点击 web 项 → 打开外部浏览器 |
| D7 | 前端形态 | 资料库工具栏新增「添加网页」入口（对话框表单：网址、标题、标签、备注）；web 条目在网格/列表卡片显示 URL 行（点击外部打开）；详情面板 web 分支：URL 区块（打开 + 复制）+ 标题/网址/标签/备注编辑 + 反链 + 删除；隐藏文件预览与文件属性（大小/扩展名/哈希） |
| D8 | MCP | `read_resource_text` 对 web 条目返回「标题 + URL + 备注」文本，避免读文件路径报错；`list_resources` 天然兼容 |
| D9 | sync 默认规则 | `default_resource_sync_rules` 补 `web` key（启用、无上限，与既有默认一致）；因无文件实际不产生条目，纯防御性补齐 |
| D10 | 自动识别标题（2026-12-06 用户追加） | 新增 `fetch_web_page_title` 命令：后端 reqwest（复用 ai 模块既有依赖，rustls-tls）拉取页面并解析 `<title>`（回退 `og:title` meta）；添加表单中 URL 校验通过后自动触发，仅在标题未被用户改过时回填，网络/解析失败静默降级不阻塞表单 |
| D11 | 移除标签筛选条（2026-12-06 用户反馈） | 资料库搜索框下方**不再常驻展开标签筛选条**；网格/列表卡片上的标签徽标改为纯展示（不可点击筛选）；按标签筛选的需求由搜索框关键词覆盖（占位符已含"或标签"）。此为既有 UI 的收敧行为，非 web 功能新增 |
| D12 | 资料库信息同步（2026-12-06 用户追加，修订 D2/D3） | web 资源纳入跨设备同步：载体文件 `<id>.web` 走既有文件同步管道；`load_resource_meta` 增 `url`，`reconcile` 云端建行时写入 url；同步规则 web 类目默认启用、无上限；旧格式 web 行（合成 stored_name）启动时代码层自愈补写载体文件并修正 stored_name |
| D13 | 大小上限语义（2026-12-06 用户追加） | 同步设置中的大小上限**仅针对附件（文件类目）**：设置 UI 只对 document/image/audio/video/archive/other 显示大小上限输入；web 为纯元数据条目，固定启用、不显示大小上限、不受上限约束 |
| D14 | 分类调整（2026-12-06 用户追加） | 删除「代码」分类：枚举移除 Code，存量 code 行迁移为「其他」（SCHEMA_V15），代码类扩展名此后归类 Other；「媒体」拆分为「音频」「视频」：Media → Audio/Video，存量 media 行按扩展名（回退 MIME）迁移，均不识别时归「其他」；sync 默认规则与设置 UI 分类清单同步更新，旧配置归一化（media → audio+video 继承，code → other 继承） |

## Requirements

### R1 后端

- SCHEMA_V14：`ALTER TABLE resources ADD COLUMN url TEXT NOT NULL DEFAULT ''`，登记 `migrations()`；既有迁移测试模式补 v14 断言（旧行 url 默认空串）。
- `ResourceCategory` 增 `Web`（`"web"`），`as_str`/`FromStr` 对位；`classify_category` 不产 web（仅显式入口设置）。
- `ResourceItem` 增 `url: String` 字段（所有条目返回；文件型恒空串）。
- 新增 `AddWebResourceInput { title, url, description?, tags? }`、`UpdateWebResourceInput { id, title, url, description, tags: Option<Vec<String>> }` 与对应 service 函数：UUID 生成、URL 校验、`normalize_resource_tags` + `register_shared_tags`、时间戳 now_rfc3339。
- `delete_resource`：`category == web` 只删行（不尝试删文件）；引用计数>0 仍拒绝（`delete_unreferenced_resource` 语义不变）。
- `open_resource`：web 行返回 `InvalidInput`（明确文案「网页资源请通过打开网址操作」），不进入文件路径解析。
- `read_resource_preview`：web 行返回 `InvalidInput`（前端正常流程不会调用，防御性）。
- MCP `read_resource_text` web 分支：返回 `# <name>\n<url>\n\n<description>`（description 为空则省略空段）。
- `default_resource_sync_rules` 补 web key + 断言测试。
- `fetch_web_page_title(url) -> Option<String>`：async 命令；服务层先 `require_valid_http_url`（违规 `InvalidInput`），随后 reqwest GET（总超时 10s、连接超时 5s、自定义 User-Agent、跟随重定向）读取页面（截断到 512 KiB 后解析）；提取 `<title>` 优先、`og:title` 回退，HTML 基础实体解码、空白折叠、长度 ≤200；任何网络/解析失败返回 `Ok(None)`（不报错、不阻塞表单）。

### R2 前端

- `types.ts`：`ResourceItem` 增 `url: string`；新增 `AddWebResourceInput` / `UpdateWebResourceInput`（camelCase 镜像）。
- `api.ts`：`addWebResource` / `updateWebResource` 封装（唯一 invoke 站点）。
- `useResources.ts`：`useAddWebResource` / `useUpdateWebResource`（失效 `["resources"]`、`["tags"]`、`["note-links"]`，镜像现有变更 hook）。
- `lib/webResource.ts`：`validateHttpUrl`（返回 null 或错误文案）+ `normalizeUrlInput`（补 https:// 前缀的宽松归一，仅当用户漏输协议时）+ 单元测试 `webResource.test.ts`。
- 添加表单自动识别标题（D10）：URL 字段校验通过后触发 `fetchWebPageTitle`，标题输入框显示「获取标题中…」加载态；取到且标题未被用户编辑过 → 回填；失败/超时静默（不弹错误、不阻塞提交）；用户已手输标题一律不覆盖。
- `ResourceLibraryView`：「添加网页」按钮 → 表单对话框（网址*、标题*、标签 TagInput、备注 textarea；提交前 `validateHttpUrl`）；`getCategoryIcon` web 分支（地球/链接图标，风格与现有一致）；网格与列表卡片 web 分支（标题 + URL 行 + 标签 + 备注摘要；URL 行与卡片主点击 → `openExternalLink`；不显示大小/扩展名徽标）。
- 分类筛选/标签：`RESOURCE_CATEGORY_LABELS`/`OPTIONS` 增「网页」。
- `ResourceDetailPanel` web 分支：URL 区块（打开网页按钮 + 复制 URL）、标题/网址/标签/备注编辑（复用现有表单节奏与 `updateWebResource`）、反链列表（现有）、删除（现有）；隐藏文件预览与文件属性表。
- `App.tsx` `openResource` action 分支：`category === "web"` → `openExternalLink(item.url)`（笔记引用面板、属性区、AiAttachments 跳转统一走此分支）。
- `LinkPickerPopover` 资料页签：web 项副标题显示 URL。

## Out of Scope (v1)

- ~~网页资源跨设备同步~~（D12 改定：已纳入范围）
- 网页内容抓取/快照/离线存档、favicon 抓取（标题自动识别已入 D10；正文快照与图标仍不做）
- 本地链接型资源（source_path）的跨设备文件同步（外部路径文件本体不同步，维持 v13 先例）
- AI 知识库检索网页资源（ai/tools.rs 不涉及）
- 资料库筛选持久化到 saved views（资料库筛选本就是组件态）
- 从浏览器/系统分享直接导入网页

## Acceptance Criteria

- [ ] 资料库工具栏「添加网页」→ 填网址/标题/标签/备注 → 列表出现「网页」分类条目；分类筛选可单独过滤
- [ ] 非法网址（空、非 http/https、含空白）在表单与服务层均被拒绝（InvalidInput）
- [ ] web 条目卡片/详情显示 URL；点击「打开网页」调系统浏览器（协议白名单路径）
- [ ] 标签编辑与文件型资料一致：即时保存、共享全局标签词表
- [ ] 笔记正文插入 `[标题](resource://<web-uuid>)` 后：笔记「引用资料」区可见且可点击打开；web 详情「引用位置」反链正确显示该笔记；笔记删除后反链消失，web 条目保留
- [ ] 被引用的 web 条目走 `delete_unreferenced_resource` 被拒绝；删除未被引用条目成功且不触碰文件系统
- [ ] MCP `read_resource_text` 对 web 条目返回标题/URL/备注文本，不报错
- [ ] 添加网页时输入合法网址后自动识别标题：取到则回填标题框（用户已手输则不覆盖）；断网/超时/非 HTML 页面静默降级，不弹错、不阻塞提交
- [ ] web 资源纳入同步：本库新增/修改/删除 web 条目后，载体文件与元数据（含 url）出现在 manifest；云端 reconcile 后对端生成完整行（name/url/tags/description/category='web'）；同步设置中 web 类目启用且无大小上限
- [ ] 同步设置中大小上限仅对附件类目显示与生效；web 类目不显示大小输入
- [ ] 「代码」分类移除：分类筛选/图标/设置清单均不再出现；存量 code 资料迁移为「其他」；「媒体」拆为「音频」「视频」，存量 media 资料按扩展名/MIME 正确归入，无法识别的归「其他」；旧同步配置加载时归一化（media→audio+video、code→other）
- [ ] 旧库升级：v13 → v14 迁移后既有文件型资料 `url` 列为空串，功能不受影响
- [ ] `cd src-tauri && cargo fmt --check && cargo check && cargo test` 全绿；`npm run build` 与 `npm run test:frontend` 全绿

## Notes

- `lib.rs`、`schema.rs/db.rs`、`types.ts`、sync config 属多任务共享冲突链，改动保持最小侵入（只追加，不改既有语义）。
- `stored_name` 合成值 `web-<uuid>` 依赖 UNIQUE 约束即可，无需 DDL 变更；实现前核对 schema.rs:74-91 实际列约束。
