# 设计：笔记与存储基础（里程碑1）

> 所有决策以 `ARCHITECTURE.md` 为最高依据；本文将其细化为可实现的工程决策。

## 1. 工程结构

单 Tauri 工程（根目录即工程根），目录布局：

```text
QYNote/
├── package.json            # React 18 + TS + Vite + Tailwind + TanStack Query
├── index.html
├── tsconfig.json / vite.config.ts / tailwind 配置
├── src/                    # 前端
│   ├── main.tsx
│   ├── App.tsx             # 列表 + 编辑器双栏布局
│   ├── components/         # NoteList / NoteEditor / StatusBar 等
│   ├── hooks/              # useNotes / useSaveNote 等（TanStack Query 封装）
│   ├── lib/
│   │   ├── types.ts        # 与 Rust 端 serde 结构对齐的类型
│   │   └── api.ts          # invoke 封装，唯一 IPC 出口
│   └── styles/
└── src-tauri/
    ├── Cargo.toml / tauri.conf.json / build.rs
    └── src/
        ├── main.rs         # 薄入口，调 lib.rs::run()
        ├── lib.rs          # tauri::Builder、managed state、setup（恢复 + 初始化）
        ├── error.rs        # AppError（thiserror + Serialize）
        ├── commands/
        │   ├── mod.rs
        │   └── notes.rs    # Tauri 命令层：参数校验 → 调 service
        ├── notes/
        │   ├── mod.rs
        │   ├── model.rs    # Note / NoteKind / SaveInput / SaveResult / RecoveryReport ...
        │   └── service.rs  # 业务服务：CRUD + 保存协议 + 恢复
        ├── storage/
        │   ├── mod.rs
        │   ├── db.rs       # 连接、PRAGMA、迁移（schema_version 表 + 顺序迁移）
        │   ├── schema.rs   # 初始 schema 常量
        │   ├── files.rs    # md 文件读写、临时文件、sha256 哈希
        │   └── links.rs    # pulldown-cmark 提取 ./<uuid>.md 链接
        ├── knowledge/mod.rs   # 里程碑3 占位（空）
        └── jobs/mod.rs        # 里程碑4 占位（空）
```

## 2. 关键 crate

```toml
tauri = { version = "2", features = [] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
rusqlite = { version = "0.32", features = ["bundled"] }
uuid = { version = "1", features = ["v4"] }
chrono = { version = "0.4", features = ["serde"] }
thiserror = "2"
pulldown-cmark = "0.12"
sha2 = "0.10"
```

dev-dependencies: `tempfile`。前端：`@tanstack/react-query`、`tailwindcss`、`@tauri-apps/api`。

## 3. 数据库 schema（迁移 v1）

```sql
CREATE TABLE notes (
  id TEXT PRIMARY KEY,                -- UUID
  kind TEXT NOT NULL CHECK (kind IN ('card','long')),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  save_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,           -- UTC ISO-8601
  updated_at TEXT NOT NULL
);
CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE note_tags (
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (note_id, tag_id)
);
CREATE TABLE properties (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('text','number','date','select','boolean')),
  options TEXT                        -- select 候选项 JSON 数组；其余为 NULL
);
CREATE TABLE note_property_values (
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  value_text TEXT, value_number REAL, value_date TEXT, value_bool INTEGER,
  PRIMARY KEY (note_id, property_id)
);
CREATE TABLE note_links (
  source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  PRIMARY KEY (source_id, target_id)
);  -- target 无 FK：目标删除后链接保留（界面需展示失效链接，里程碑2）
CREATE TABLE saved_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  filter_json TEXT NOT NULL,
  sort_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE pending_file_operations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL,      -- 旧 save_version，恢复补提交时 +1
  new_file_hash TEXT NOT NULL,            -- 新正文 sha256 hex
  previous_file_hash TEXT NOT NULL,       -- 旧正文 sha256 hex
  pending_metadata_json TEXT NOT NULL,    -- SaveCommit{title,kind,status,tags,content_hash...}
  created_at TEXT NOT NULL
);
CREATE TABLE schema_version (version INTEGER NOT NULL);
```

- `PRAGMA foreign_keys = ON` 每连接执行。
- 迁移机制：`schema_version` 表记录当前版本，按序执行迁移数组；本期只有 v1。
- 时间戳：`chrono::Utc::now()` → RFC3339 字符串（参照 spec `shared/timestamp.md`：一律 UTC，不存本地时间）。

## 4. 库目录与状态管理

- 库根：`app_data_dir()/QYNote`（Tauri PathResolver），内含 `notes/` 与 `qynote.db`。
- Tauri managed state：
  - `Db(Mutex<rusqlite::Connection>)` —— 单连接，写串行（架构要求「每个库串行处理写入」）。
  - `LibraryPaths { root, notes_dir, db_path }`。
- setup 顺序：建目录 → 打开连接跑迁移 → 执行恢复 → 注册命令。

## 5. 保存协议（save_note 核心流程）

输入 `SaveInput { id, base_version, title, kind, status?, content, tags: Vec<String> }`：

1. **冲突检测**：读 `notes.save_version`，≠ `base_version` → `AppError::VersionConflict { current_version }`，流程终止，不碰文件。
2. **写临时文件**：`notes/<uuid>.md.tmp`（同目录），写入新正文，flush + fsync。
3. **登记待完成记录**：`INSERT INTO pending_file_operations`（expected_version=base_version、new_file_hash=sha256(新正文)、previous_file_hash=sha256(旧正文)、pending_metadata_json=待提交元数据）。此 INSERT 独立提交（先持久化意图）。
4. **替换**：`fs::rename(tmp → <uuid>.md)`（Windows 上先删旧文件亦可，rename 覆盖语义用 `fs::rename`，失败时删除 pending 记录并回滚）。
5. **单事务提交 DB**：BEGIN IMMEDIATE → upsert notes 行（save_version = base_version + 1、updated_at、title、kind、status）→ DELETE+INSERT note_tags → DELETE+INSERT note_links（由 links.rs 从新正文提取；target 仅接受 `./<uuid>.md` 且 uuid 存在于库中的链接）→ COMMIT。
6. **清理**：DELETE pending 记录 → 返回 `SaveResult { id, save_version, saved_at }`。

任一步失败：删除已登记 pending 记录、尽量删除 tmp 文件，返回 `AppError::Storage`，界面显示保存失败。

## 6. 启动恢复（recover_pending_operations）

遍历 `pending_file_operations`，对每条计算当前正式文件哈希 `h`：

- `h == new_file_hash` → **补提交**：重放 pending_metadata_json 的 DB 更新（save_version = expected_version + 1），删除 pending 记录（与保存流程第 5/6 步共用同一函数 `commit_metadata_tx`，保证两路行为一致）。
- `h == previous_file_hash` → **回滚**：删除 `*.md.tmp`，删除 pending 记录，文件与 DB 均保持旧状态。
- 其他 → **冲突**：保留现状，记入 `RecoveryReport.conflicts`（note_id、期望/实际哈希），pending 记录保留（人工处置后清理）。

恢复在 setup 中同步执行（库小、量少），结果存入 state，`get_recovery_report` 命令返回给前端。

## 7. Tauri 命令与错误模型

```rust
// commands/notes.rs
create_note(input: CreateNoteInput { kind, title, content?, tags? }) -> Note
list_notes(kind: Option<NoteKind>) -> Vec<NoteSummary>       // 按 updated_at desc
get_note(id) -> NoteDetail                                    // 元数据 + content + tags
save_note(input: SaveInput) -> SaveResult                     // 版本冲突 → AppError::VersionConflict
delete_note(id) -> ()                                         // 删文件 + 级联删 DB
get_recovery_report() -> RecoveryReport
```

`AppError`（thiserror）变体：`NoteNotFound`、`VersionConflict { current_version }`、`Storage(String)`、`InvalidInput(String)`、`Io(std::io::Error)`。实现 `Serialize` 为 `{ code, message, currentVersion? }`，前端 `lib/api.ts` 按 `code` 分支处理。命令全部返回 `Result<T, AppError>`。

## 8. 前端（最小验证界面）

- `App.tsx`：左栏笔记列表（card/long 过滤 tab + 新建按钮，TanStack Query 拉取）+ 右栏编辑器（标题输入、kind 切换、textarea 正文、标签输入、保存按钮）。
- 保存成功 → toast/状态条「已保存 v<n>」；`VersionConflict` → 显示冲突提示并重新拉取当前版本；启动时 `get_recovery_report` 有 conflicts → 顶部警示条。
- `lib/types.ts` 字段名与 Rust serde 命名一致（serde 用 `rename_all = "camelCase"`，TS 用 camelCase）。
- 服务端状态一律走 TanStack Query（spec frontend/state-management）；组件保持展示型，逻辑在 hooks（spec frontend/components、hooks）。

## 9. 测试策略（cargo test，src-tauri）

`storage` 与 `notes::service` 逻辑均以 trait 无关的函数 + `tempfile` 临时目录测试：

1. `save_note` 正常路径：文件内容落盘、版本递增、links/tags 写入。
2. 版本冲突：旧 base_version 被拒，文件哈希与 DB 未变。
3. 恢复三分支：手工构造三种中间态（改文件哈希 / 留 tmp / 篡改文件）后调用 recover，断言补提交、回滚、冲突报告。
4. 链接提取：`[a](./<uuid>.md)`、外部链接、不存在目标的过滤；增删链接后集合同步。
5. `commit_metadata_tx` 复用断言：保存路径与恢复补提交路径产出一致。

## 10. 风险与对策

- **Windows rename 覆盖**：`fs::rename` 在目标存在时 Windows 上会失败 → 先 `fs::remove_file` 旧文件再 rename，期间哈希校验由 pending 记录兜底；测试覆盖此路径。
- **rusqlite 单连接阻塞 UI**：命令在独立线程执行（Tauri 命令默认 async 线程池），Mutex 短临界区，本期数据量小可接受。
- **serde 大小写不一致**：两端以 `camelCase` 为唯一约定，`lib/types.ts` 与 Rust model 同文件对照写。
