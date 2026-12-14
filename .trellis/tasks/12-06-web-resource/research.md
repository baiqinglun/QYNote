# 资料库 resources 域调研报告（2026-12-06）

> 为 web 类型资源设计准备。行号以调研当日代码为准，实现时以实际代码为准。

## 1. 后端 resources 域

### 1.1 模型 `src-tauri/src/resources/model.rs`
- `ResourceCategory`（model.rs:10-17）：`document|image|code|media|archive|other`，serde camelCase，`as_str()`/`FromStr` 双向映射（model.rs:19-46）。**新增 web 类型需加枚举值；注意 `classify_category` 按扩展名推断，web 资源无文件需绕过**。
- `ResourceItem`（model.rs:51-64）：`id, name, extension, mime_type, size_bytes, sha256, category, description, tags: Vec<String>, created_at, updated_at, source_path: Option<String>`。强耦合"磁盘文件"语义（stored_name/extension/sha256/size_bytes）。
- 入参：`AddResourceInput`（model.rs:69-78，base64）、`AddResourceFromPathInput`（model.rs:83-93，含 `link: bool`）、`UpdateResourceInput`（model.rs:98-104：`id/name/description/tags: Option<Vec<String>>`）。
- 预览：`ResourcePreviewKind`（model.rs:109-114）、`ResourcePreview`（model.rs:119-129）。

### 1.2 服务层 `src-tauri/src/resources/service.rs`
存储：文件落盘 + SQLite 元数据，目录 `<library_root>/resources/<uuid>.<ext>`（`build_stored_name` service.rs:55-61）。
- id：`uuid::Uuid::new_v4()`（service.rs:546、670、743）；读取时 `require_valid_resource_id` 强校验 UUID 防路径穿越（service.rs:30-38）。
- tags：`tags_json` 列；`normalize_resource_tags`（去 `#`/去重/保序，service.rs:314-327）→ `parse_tags_json`（330-333，坏 JSON 降级空表）→ `register_shared_tags` 写全局 `tags` 词表（336-344）。
- 时间戳：`notes::service::now_rfc3339()`。
- 关键签名：
  - `add_resource(conn, resources_dir, AddResourceInput) -> ResourceItem`（461-487）
  - `prepare_resource_file_from_path`（508-590）+ `commit_prepared_resource`（593-641）
  - `add_linked_resource(conn, source_path, &AddResourceFromPathInput)`（644-703，**不复制文件**，只记 `source_path`，sha256 空串）——"无盘上实体文件"的最接近先例
  - `add_resource_from_path`（707-727，pipeline/zotero 复用）
  - `list_resources(conn, category)`（787-803，updated_at DESC）
  - `update_resource`（806-856，tags None 保留旧值）
  - `delete_resource`（925-958，先删行再删文件；source_path 型不删原文件）
  - `resource_reference_counts`（859-865）、`delete_unreferenced_resource`（868-873，被引用即拒绝）
  - `list_resource_backlinks(conn, id) -> Vec<NoteSummary>`（875-922）
  - 预览/打开：`read_resource_preview_with_url`（1090）、`open_resource`（1185）、`reveal_resource`（1207）、`resolve_resource_file_info`（961）、`read_resource_with_path`（980）
- **web 含义**：`query_resource_with_path`（417-454）强制盘上文件存在；preview/open/reveal 全走文件路径，web 类型需按 category 分支。

### 1.3 Tauri 命令 `src-tauri/src/commands/resources.rs`
| command | 位置 | 说明 |
|---|---|---|
| `add_resource` | 24 | base64 入库 |
| `add_resource_from_path` | 34 | link=true 走 add_linked_resource |
| `pick_resource_files` | 68 | 系统文件框 |
| `list_resources` | 75 | category 过滤 |
| `update_resource` | 84 | 名称/备注/标签 |
| `delete_resource` | 93 | |
| `resource_reference_counts` | 100 | |
| `delete_unreferenced_resource` | 106 | |
| `read_resource_preview` | 113 | 拼 preview_server URL |
| `open_resource` / `reveal_resource` | 124/130 | |
| `list_resource_backlinks` | 136 | |
| `open_external_link` | 146 | **已有**：协议白名单后 rundll32/open/xdg-open 打开 URL，web 可复用 |

### 1.4 表结构 `src-tauri/src/storage/schema.rs`
- `resources` 表（SCHEMA_V2，72-91）：`id TEXT PK, name, stored_name UNIQUE, extension DEFAULT '', mime_type, size_bytes, sha256, category DEFAULT 'other', description DEFAULT '', created_at, updated_at`；索引 `idx_resources_updated_at`、`idx_resources_category`。
- v11（324-335）：`ALTER TABLE resources ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'`；新建 `note_resource_links(source_id REFERENCES notes(id) ON DELETE CASCADE, resource_id TEXT NOT NULL, PK(source_id, resource_id))` + `idx_note_resource_links_resource`。**resource_id 故意无外键**（资料删除后保留引用，前端显示"资料已删除"）。
- v13（7-12）：`ALTER TABLE resources ADD COLUMN source_path TEXT`（注释：**路径仅存本地，不参与同步**——DB-only 先例）。
- 迁移：`storage/db.rs:21-51` 按 schema_version 顺序执行 SCHEMA_V1..V13；新字段 = 追加 SCHEMA_V14 + 登记 `migrations()`。db.rs:85 表存在性检查清单含 `note_resource_links`。
- v11 迁移专测：db.rs:712-775。

### 1.5 关联读写路径
- **写入方唯一**：`notes/service.rs:1033-1052` `insert_resource_links(tx, note_id, targets)` —— 保存时全量替换（先 DELETE 后 INSERT OR IGNORE，只接受 resources 表已存在的 uuid）。调用点：`create_note`（151→175）、`save_note`（474→586，来自 `SaveCommit.resource_links`，notes/model.rs:203-214）。
- **提取器** `storage/links.rs`：正文 `resource://<uuid>`（Markdown 链接与图片，含 `#page=` 锚点，109-123）+ 表格 relation 列 `resource:<uuid>`（126-137）；统一入口 `extract_resource_links_by_kind`（222-228）。
- **查询方**：正链 `list_note_links`（notes/service.rs:1398+，产出 `OutgoingResourceLinkItem`，notes/model.rs:242-246，`is_broken` 语义；command `list_note_links` commands/notes.rs:216）；反链 `list_resource_backlinks`；引用计数 859-873。

### 1.6 同步 `src-tauri/src/sync/`
- `manifest.rs:111-158` `scan_local` 扫 `resources/`（排除 .tmp）+ `load_resource_meta`（330-356）从 DB 读 `stored_name, name, category, description, mime_type, tags_json` 拼 meta。`validate_sync_path` 放行 `resources/`（366-370）。
- `engine.rs:234+`：`resource_sync_rules` 按 category 配置启用/大小上限（279-302；默认 `sync/config.rs:56-61`）。**新增 category 需补默认规则 key，否则回退 other**。
- `reconcile.rs:198-302`：下载后按 `resources/<stored_name>` 反解析 id，INSERT/UPDATE 行（tags 规范化 + register_shared_tags）。
- **关键**：web 无文件 → 不进 manifest（同 source_path 策略）或扩展 meta/reconcile 列集，需设计决策。

### 1.7 MCP 与 AI
- `mcp/tools.rs` 已暴露 resources：`list_resources`（64-70、271-304，keyword+category 过滤）、`read_resource_text`（77-84、308+，PDF 抽文本/文本直读，100KB 截断，`is_text_resource` 363）。**web 无文件，`read_resource_text` 需分支（返回 url+备注），`list_resources` 天然兼容**。
- `ai/tools.rs` 未引用 resources；前端 AI 面板附件入口 `AiAttachments.tsx:39-63`（`resource:<id>` 附件经 readResourcePreview 读内容）。

## 2. 前端

### 2.1 类型与 API
- `src/lib/types.ts`：`ResourceCategory`（192-198）、`ResourceItem`（201-214，camelCase，`sourcePath?: string | null`）、`AddResourceInput`（217）、`AddResourceFromPathInput`（226）、`UpdateResourceInput`（235-240）、`ResourcePreviewKind`/`ResourcePreview`（243-253）。
- `src/lib/api.ts`：190-221 与 462-467 全套封装；`openExternalLink`（invoke `open_external_link`）。

### 2.2 Hooks `src/hooks/useResources.ts`
`useResources`(20)、`useAddResource`(30)、`useAddResourceFromPath`(46)、`useUpdateResource`(62)、`useDeleteResource`(79)、`useResourcePreview`(94)、`useResourceBacklinks`(107)。缓存键：`["resources", category]`、`["resource-preview", id]`、`["resource-backlinks", id]`、`["resource-reference-counts"]`；变更后失效 `["tags"]`、`["note-links"]`。

### 2.3 UI 组件
- **`ResourceLibraryView.tsx`（1181 行）**：拖拽/选择导入、本地搜索、分类筛选（constants.ts:94）、扩展名筛选、标签筛选、排序（constants.ts:95）、grid/list 双模式（constants.ts:93）。分类图标 `getCategoryIcon`（82-103，**需补 web 分支**）。PDF 截图入库。
- **`ResourceDetailPanel.tsx`（478 行）**：预览、复制 `[name](resource://id)`（138-151）、标签编辑即时保存（113-136）、名称/备注编辑（78-111）、只读属性表（385-416）、**反链列表（418-464，点击跳笔记）**、删除按钮。
- `TagInput.tsx`：通用标签输入（资料详情与笔记共用）。
- 分类常量：`RESOURCE_CATEGORY_LABELS`/`OPTIONS`/`RESOURCE_SORT_OPTIONS`（constants.ts:97-112）。

### 2.4 笔记关联资料的入口与展示
- **插入引用**：`NoteEditor.tsx:1698-1706` 挂 `LinkPickerPopover`（notes/resources 双 tab 搜索）→ `handleInsertResourceLink`（793-796）插入 `[name](resource://id)` / `![...](resource://id)`。**关联 = 正文引用**。
- **正链展示**：`NoteInspectorPanel.tsx:391-465` "引用资料 (N)"（点击 `onNavigateResource` 跳资料库选中，或 `api.openResource`；broken 显示"资料已删除"）。
- **反链展示**：`ResourceDetailPanel.tsx:418-464`（useResourceBacklinks）。
- 属性区 `NoteProperties.tsx:132` 支持 `resourceLink` 类型。
- App.tsx 接线：resources/resourcesById 传 NoteEditor（1339）与 AiPanel（1432-1433）、onNavigateResource（1449）、openResource action（585-597、735-737）。

### 2.5 搜索/筛选覆盖
`noteFilters.ts` 只覆盖笔记类条目（7-16 注释明确）；saved filters 存 `app_settings`（commands/filters.rs:11-34）。**resources 不在 saved views**；资料库筛选是组件内 state（非持久化）。

## 3. 注册点清单

后端：
1. `lib.rs:142-236` invoke_handler（resources 命令在 224-236）；preview server 启动与 lookup 闭包 120-136。
2. `storage/schema.rs` 新增 SCHEMA_V14 + `db.rs:39-51` 登记。
3. `sync/config.rs:56-61` default_resource_sync_rules 补 key。
4. `mcp/tools.rs` 分支（64-84、102-103）。

前端：
1. `WorkspaceSection`（constants.ts:63-72，"resources" 已是成员）；`NavigationRail.tsx:632-641`；App.tsx 1244-1252（lazy import 67 行）；`workspaceTabs.ts` 的 DocumentTab kind 不含 resource（资源详情是区内选中态 selectedResourceId）。
2. 视图偏好 `useLayoutPrefs.ts:11,25,64-65,116-117` resourceViewMode。
3. 图标/文案 constants.ts:97-112、getCategoryIcon、LinkPickerPopover/AiAttachments 分类标签。

## 4. 测试约定

- **后端**：`#[cfg(test)]` 内联 + `cargo test`；resources/service.rs 测试在 1231-1638（`setup()` tempfile + db::run_migrations）；storage/links.rs:252-346、db.rs:712-775、sync 三文件各有测试（engine.rs:667+、manifest.rs:1047+、reconcile.rs:404+）。
- **前端**：自研 runner `scripts/test-frontend.mjs`（vite ssrLoadModule 加载 `src/**/*.test.{ts,tsx}`，裸 assert/throw；`npm run test:frontend`）。均为纯函数测试；资料库 UI 无测试，可参照 `workspaceTabs.test.ts`/`noteFilters.test.ts` 风格为纯逻辑补测。

## 5. 关键结论

1. schema 可平滑扩展：照 v13 先例加列（url）；新迁移登记 db.rs。
2. 无文件语义先例 = `add_linked_resource`（不落盘、sha256 空、删除不碰文件系统）；web 读写入口需绕过 `query_resource_with_path` 文件存在性检查。
3. 笔记关联复用 `resource://<uuid>` + note_resource_links（反链/引用计数/失效展示全现成）；LinkPickerPopover 需为 web 项显示 URL。
4. 同步决策：v1 不进 manifest（同 source_path 先例），后续可扩展 meta/reconcile。
5. MCP `read_resource_text` 需 web 分支；`list_resources` 兼容。
6. 打开 URL 直接复用 `open_external_link`（commands/resources.rs:146-167 协议白名单）。
