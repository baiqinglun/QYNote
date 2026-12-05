# design.md — 设置分区重构与 S3 双向同步

## 1. 总体结构

```
SettingsDialog（重构）
  ┌───────────┬──────────────────────────┐
  │ 左导航     │  右内容区                  │
  │ 外观       │  <当前分区表单/面板>        │
  │ 文件夹     │                           │
  │ 同步       │                           │
  │ AI        │                           │
  │ 快捷键     │                           │
  └───────────┴──────────────────────────┘

同步数据流（后端 src-tauri/src/sync/）：
  扫描本地(notes/+resources/) ─┐
  拉远端 manifest ────────────┼─▶ 三方对比(本地态/本地manifest/远端manifest)
  上传变更+写远端manifest ◀───┘─▶ 下载变更 ─▶ 元数据调和(SQLite) ─▶ 报告
```

## 2. 模块划分

| 位置 | 职责 |
|---|---|
| `src-tauri/src/sync/mod.rs` + `config.rs` | SyncConfig 的 app_settings 读写（键 `sync_config`，JSON 整体存储，serde camelCase） |
| `src-tauri/src/sync/s3.rs` | 最小 SigV4 客户端：`list_objects/get_object/put_object/delete_object`；签名构造抽纯函数供测试向量比对 |
| `src-tauri/src/sync/manifest.rs` | `Manifest`/`ManifestEntry` 序列化、本地扫描（sha256+mtime）、三方 diff、冲突判定（副本/LWW）、墓碑维护 |
| `src-tauri/src/sync/engine.rs` | 编排：阶段状态（对比→上传→下载→调和→完成）、进度事件 `sync://progress`、报告结构 |
| `src-tauri/src/sync/reconcile.rs` | 元数据调和：manifest.meta ↔ SQLite 对账（笔记行/标签/链接/资源行 upsert+清理） |
| `src-tauri/src/commands/sync.rs` | `get_sync_config`/`save_sync_config`/`test_sync_connection`/`sync_now`/`get_sync_status` |
| `src/components/SettingsDialog.tsx`（重构） | 左导航+右内容；分区组件拆出：`AppearanceSection`/`FolderSection`/`SyncSection`/`AiSection`/`ShortcutsSection`（可同文件内组件，避免文件爆炸则放 `src/components/settings/` 目录） |
| `src/hooks/useSync.ts`（新增） | 配置读写、测试连接、sync_now + 进度事件订阅（`sync://progress`）、报告展示 |

## 3. 关键设计

### 3.1 manifest 与三方对比

```
ManifestEntry { path: String, sha256: String, mtimeMs: i64,
                tombstone: bool, meta: Option<EntryMeta> }
EntryMeta::Note { title, kind, status, tags: Vec<String>, links: Vec<String>, charCount }
EntryMeta::Resource { category, description, name, mimeType }
```

- 本地 manifest（`<root>/.qynote-sync/local-manifest.json`）= 上次同步完成时的快照基线；远端 manifest（`<prefix>.qynote-sync/manifest.json`）= 云端真相。
- 对比逻辑：`本地文件系统 vs 本地 manifest` → 本地变更集；`远端 manifest vs 本地 manifest` → 远端变更集；同 path 双侧变更 → 冲突判定。
- 删除：写墓碑（tombstone=true，保留一个周期供对端感知）；两端都确认删除后对象与条目一并清理。
- 冲突副本命名 `<uuid>.conflict-<unixMs>.md` → 调和时按普通新笔记入库（uuid 前缀提取 id）。

### 3.2 元数据调和（reconcile）

- 下载/冲突解决落盘后，按 manifest.meta 批量对账 SQLite：
  - 文件存在但 notes 无行 → INSERT（id=文件名 uuid，created_at=now）
  - meta 与行数据不一致 → UPDATE title/kind/status + 重建 note_tags + 解析 links 入 note_links
  - tombstone 且本地有行 → DELETE（复用 `notes::service::delete_note` 语义或直接 SQL 级联）
- 复用 `notes::service` 已 `pub(crate)` 的 helper（tags/links/excerpt 口径）；调和在一个事务批内完成、短暂持 `LibraryState` 锁。
- **qynote.db 不上云**：每端 db = 文件 + manifest.meta 调和产物。这意味着 note_revisions/保存版本等本地历史不跨端（PRD 已声明）。

### 3.3 S3 客户端（最小 SigV4）

- 手写 SigV4：canonical request → string-to-sign → HMAC-SHA256 派生签名（复用 Cargo 已有 sha2/hmac 依赖或新增 `hmac` crate，均轻量）。
- 操作映射：ListObjectsV2（GET，prefix 前缀）、GetObject/PUT/Delete（对象路径 `<prefix><relative-path>`）。
- path-style 默认（`https://<endpoint>/<bucket>/<key>`），virtual-host 可配置；阿里云 OSS 两者皆兼容。
- 超时 15s/请求；对象PUT 并发 4；失败重试 2 次（指数退避）。

### 3.4 并发与安全

- `sync_now` 全程后台任务；进度经 `sync://progress` 事件（参照 `ai://stream` 模式）；同一时刻仅允许一个同步（运行中再触发直接返回"进行中"）。
- 下载落盘使用既有 `write_tmp_fsync + replace_file` 原子替换；资源二进制用 `write_tmp_bytes_fsync`。
- 调和持锁窗口只做 SQL 批处理（毫秒级），网络 IO 一律锁外。
- 同步期间用户保存笔记：下次同步按三方对比自然纳入，无丢失。

### 3.5 设置分区映射

| 分区 | 内容（现状 → 归属） |
|---|---|
| 外观 | 主题模式（现 SettingsDialog 主题区）+ 标签配色 + 网格密度 |
| 文件夹 | 库位置/切换/恢复默认（现文件夹区） |
| 同步 | 新增（R2/R4） |
| AI | 连接配置 + 测试连接 + 记忆开关（现 AI 区） |
| 快捷键 | ShortcutDialog 内容迁移（rail 按钮深链至此分区；ShortcutDialog 弹窗退役，删除其打开入口） |

## 4. 兼容与回滚

- `sync_config` 缺省为未配置 → 同步分区显示引导态；不动任何既有表。
- 设置重构纯前端；ShortcutDialog 内容组件化复用，快捷键数据（constants）不变。
- 回滚：同步模块整体删除 + `sync_config` 键遗留无碍（孤儿键）；设置 UI revert。
- **实施次序约束**：Step B（设置 UI）涉及 App.tsx——必须等 infinite-canvas 前端代理收工；Step A（sync 后端）src-tauri 当前空闲可立即开工。

## 5. 测试策略

- SigV4：AWS 官方文档测试向量比对（known key/条件 → 期望签名串）。
- manifest diff/冲突：纯函数单测（本地新增/远端修改/双侧修改/双侧删除/墓碑收敛 五类场景 × 两种策略）。
- reconcile：内存 SQLite 断言 upsert/update/delete/链接重建。
- engine：注入假 S3 trait（内存 HashMap 实现）跑全流程：首拉全量、单端变更、双端冲突（两种策略）、断连报错不落盘。
- 前端：tsc + build；分区导航/表单校验人工点验。
