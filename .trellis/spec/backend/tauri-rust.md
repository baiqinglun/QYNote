# Tauri 2 + Rust Backend Code-Spec (QYNote — authoritative)

> **This project's backend is Tauri 2 + Rust + rusqlite, NOT Electron.** The other files in
> this directory (`api-module.md`, `database.md`, …) describe an Electron/better-sqlite3
> template. Read them only for *generic ideas* (error layering, thin-handler rule, timestamp
> conventions). For QYNote implementation contracts, **this file is authoritative**, together
> with the task's `design.md` and root `ARCHITECTURE.md`.

## Scenario: Tauri command layer + durable note-save protocol

### 1. Scope / Trigger

Applies whenever you touch `src-tauri/src/**`: any Tauri command signature, the
save/recovery protocol, DB schema, or the IPC payload contract. These are cross-layer
contracts — code-spec depth is mandatory.

### 2. Signatures

Rust module layout (fixed): `commands/` (thin arg-validation + dispatch) → `notes/service.rs`
(business logic) → `storage/` (db.rs migrations, files.rs IO+sha256, links.rs link extraction).
`knowledge/` and `jobs/` are empty placeholders for later milestones — do not put storage
logic there.

```rust
// commands/notes.rs — all commands return Result<T, AppError>
create_note(input: CreateNoteInput) -> Note            // { kind, title, content?, tags? }
list_notes(kind: Option<NoteKind>) -> Vec<NoteSummary> // updated_at DESC
get_note(id: String) -> NoteDetail                     // meta + content + tags
save_note(input: SaveInput) -> SaveResult              // { id, baseVersion, title, kind, status?, content, tags }
delete_note(id: String) -> ()
get_recovery_report() -> RecoveryReport                // ran once in setup, stored in state
```

State (managed in `lib.rs`): `Db(Mutex<rusqlite::Connection>)` — single connection, serial
writes — and `LibraryPaths { root, notes_dir, db_path }` under `app_data_dir()/QYNote`.
Setup order: create dirs → run migrations → `recover_pending_operations` → inject state.

### 3. Contracts

- **IPC casing**: every serde struct uses `#[serde(rename_all = "camelCase")]`; the TS mirror
  in `src/lib/types.ts` must stay field-by-field identical (manual `rename` where Rust needs it,
  e.g. `currentVersion`). `lib/api.ts` is the *only* `invoke` site.
- **Error wire format**: `AppError` serializes to `{ code, message, currentVersion? }`.
  Codes: `note_not_found` | `version_conflict` | `invalid_input` | `storage` | `io`.
  Frontend branches on `code` (`VERSION_CONFLICT` → refetch current version).
- **Save protocol (six steps, in order)** — `save_note`:
  1. conflict check: DB `save_version` must equal `base_version`, else `VersionConflict`;
  2. write `notes/<uuid>.md.tmp` (flush + fsync);
  3. INSERT `pending_file_operations` (expected_version, new_file_hash, previous_file_hash,
     pending_metadata_json) — committed independently;
  4. replace file using `files::replace_file` without first deleting the destination;
  5. single transaction via **shared** `commit_metadata_tx(conn, &meta, expected_version + 1)`
     (notes row + note_tags + note_links DELETE/INSERT) → COMMIT;
  6. DELETE pending row.
  **Failure after step 3 must KEEP the pending row and any temporary file** (the recovery path),
  and return `storage` error.
- **Recovery (three branches)** on startup, per pending row, hash of the live file `h`:
  `h == new_file_hash` → replay `commit_metadata_tx` (补提交); `h == previous_file_hash` →
  clear the pending row only when no temporary file remains; otherwise → keep everything, push into
  `RecoveryReport.conflicts`. Illegal (non-UUID) `note_id` in a pending row → report + skip.
- `note_links.target` has **no FK** (deleted targets must remain visible as broken links);
  save-time extraction only accepts `./<uuid>.md` links whose uuid exists in the library.
- Timestamps: UTC ISO-8601 strings (`chrono::Utc::now()`), never local time.

### 4. Validation & Error Matrix

| Condition | Result |
| --- | --- |
| `id` not parseable as UUID (`uuid::Uuid::parse_str`) | `InvalidInput` — **before** any path construction |
| `base_version` != current `save_version` | `VersionConflict { current_version }`, no file/DB change |
| note row missing | `NoteNotFound` |
| tmp write / hash / rename failure | `Storage` (+ cleanup: delete tmp; keep pending row if it exists) |
| pending row hash matches neither new nor previous | conflict entry in RecoveryReport, row kept |
| SQL | always bound parameters — never `format!` into SQL |

### 5. Good/Base/Bad Cases

- **Good**: save with current `base_version` → file replaced, `save_version` +1, links/tags
  rebuilt, pending row gone, `SaveResult { saveVersion, savedAt }` returned.
- **Base**: crash between steps 4 and 5 → restart recovery replays metadata tx, version becomes
  `expected_version + 1`, report shows completed.
- **Bad**: save with stale `base_version` → rejected; file hash and DB unchanged (assert in test).
- **Bad**: `id = "../escape"` → rejected as `InvalidInput`; no file written outside `notes/`.

### 6. Tests Required

`cargo test` in `src-tauri` (tempfile-based, no real app data):
1. happy-path save: file content, version increment, links/tags rows;
2. version conflict: stale base rejected, file hash + DB unchanged;
3. recovery branches: replay (file already replaced), rollback (tmp only), conflict (hashes
   match neither) — assert report contents;
4. link extraction: add/remove `[](./<uuid>.md)` syncs `note_links`; external/unknown targets
   filtered;
5. save-path vs recovery-path produce identical DB state through `commit_metadata_tx`;
6. non-UUID ids rejected before path construction (use `../escape`, assert no traversal file).

### 7. Wrong vs Correct

#### Wrong — build a file path from a caller-supplied id

```rust
let path = notes_dir.join(format!("{id}.md")); // traversal: id = "../evil"
```

#### Correct — validate before it can touch the filesystem

```rust
fn require_valid_note_id(id: &str) -> Result<Uuid, AppError> {
    Uuid::parse_str(id).map_err(|_| AppError::InvalidInput(format!("invalid note id: {id}")))
}
```

#### Wrong — remove the destination before replacement

```rust
if final_path.exists() { fs::remove_file(&final_path)?; }
fs::rename(&tmp, &final_path)?; // failure leaves the destination missing
```

#### Correct — replace without a preceding delete

```rust
files::replace_file(&tmp, &final_path)?;
```

## Scenario: file-based domains（flowcharts / templates / sketches，learned 2026-12-02）

### 1. Scope / Trigger

新建「纯文件 IO 域」（库根目录下一类自包含文件 + 七命令 + 前端视图/网格卡片/导航过滤全套）时适用。权威先例：`flowcharts/`（markdown）、`templates/`（markdown）、`sketches/`（`.excalidraw` JSON，任务 12-02-excalidraw-sketch）。这类域**不走** notes 六步保存协议（无 DB 行、无版本冲突面），但必须完整接入 sync。

### 2. Signatures（sketches 七命令为准）

```rust
// commands/sketches.rs — 全部 Result<T, AppError>，薄锁转发 store 层
sketches_list() -> Vec<SketchDocMeta>            // { fileName, title, tags, status, createdAt, updatedAt }
sketches_get(file_name) -> SketchDoc             // + content = 文件原始全文（JSON 解析在前端）
sketches_save(input: SaveSketchInput) -> WriteResult   // { fileName, title, content, tags?, status? }；fileName 空 = 派生 + -2
sketches_create(title) -> WriteResult
sketches_delete(file_name) -> DeleteResult       // { deleted }，幂等
sketches_rename(file_name, title) -> WriteResult // 冲突自动 -2
sketches_update_meta(file_name, tags?, status?) -> SketchDocMeta
```

接线点清单（照 flowcharts 逐处）：`LibraryPaths.<x>_dir`（含移动库迁移测试）→ 域模块 `store.rs`（纯文件 IO + sanitize + `-2` 去重 + 单元测试）→ `commands/<x>.rs`（save/update_meta 后新标签 `INSERT OR IGNORE` 进公用 `tags` 表）→ `lib.rs`（mod + setup 惰性 `ensure_dir` 失败仅 warn + `generate_handler!`）→ `sync/manifest.rs` 三处（scan `*.<ext>` meta=None、`validate_sync_path` 放行前缀、冲突副本 `<x>/conflict-<uuid>.<ext>`）。

### 3. Contracts

- meta 存进文件本体（flowcharts = frontmatter；sketches = 官方 JSON 顶层扩展键 `title`/`tags`/`status`——官方 restore 忽略未知键，文件仍可在原生 Excalidraw 打开）。保存 meta 优先级：入参显式值 > 文件内既有键 > 默认值。
- **读宽松 / 写严格对位**：list/get 对损坏文件容错（title=文件名 stem、tags=[]、status=draft、content 返回原文）；save/rename/update_meta 严格校验（坏 JSON 拒绝）。
- 列表 createdAt/updatedAt 取文件 mtime；camelCase serde 同 notes 规则；`lib/api.ts` 唯一 invoke 站点。

### 4. Validation & Error Matrix

| Condition | Result |
| --- | --- |
| title 派生文件名含非法字符 | sanitize 过滤（同 flowcharts），空标题回退域默认名 |
| 目标文件名已存在（save/rename/create） | 自动 `-2` 去重，返回最终 fileName |
| 删除不存在的文件 | `{ deleted: false }`，幂等不报错 |
| 读取损坏/缺扩展键文件 | 容错返回默认 meta + 原文；写入时才拒绝 |
| sync 路径越界（`..` 等） | `validate_sync_path` 拒绝（三域前缀外一律拒绝） |

### 5. Tests Required

store 层：新建→列表→保存→改名→删除全链路、`-2` 去重、损坏 JSON 容错、非法字符、原子写无 `.tmp` 残留。manifest 层：scan meta=None 断言、conflict copy 落本目录断言、validate 拒绝越界断言（照 `scan_local_includes_sketches_with_meta_none` 三件套）。

### 6. Wrong vs Correct

#### Wrong — 新域只加命令不接 sync（云端同步静默丢文件）

#### Correct — scan/validate/conflict 三处同批落地并各配一个测试

### 补充（diary 变体，learned 2026-12-07）：文件名即主键 + 域内子目录子存储

- **文件名即主键的域**（`diary/YYYY-MM-DD.md`，一天一篇）：无需 `-2` 去重——主键即文件名，保存即覆盖；主键格式校验（日期正则 + NaiveDate）必须先于任何路径构造。
- **域内子目录子存储**（`diary/templates/`）合法：scan 递归收录、conflict 副本按**更深前缀**留在原子目录（`diary/templates/conflict-<uuid>.md`，先于 `diary/` 分支判断）；主列表命令必须显式排除子目录与非主键文件名（容错跳过，不报错）。
- 子存储与主键条目分离命名空间：模板重名才走 sanitize + `-2`；条目日期键天然唯一。

### 补充（drawio 变体，learned 2026-12-08）：XML 文件域与校验差异

- **drawio/ 域**（`*.drawio` XML 文本）镜像 sketches 五命令；落盘前校验从「JSON 严格解析」换成 **XML 良构轻校验**（手写扫描器，不为此新增依赖）：唯一根元素、标签配对（区分大小写）、属性引号、实体形状、注释/CDATA/DOCTYPE 闭合；对自定义 DTD 实体刻意宽松——拒写即丢用户数据，且后端不用 XML 解析器执行内容，无 XXE 面。
- **校验与命令语义的绑定关系要按域裁量**：sketches rename 拒损坏文件是因为必须回写 title 扩展键；drawio 无扩展键、rename 是纯文件迁移，不校验（损坏文件可改名）。
- **新建空白文档 = `save(fileName:"", title, content:"")`**：空名 → title 派生 + `-2`；空内容 → 服务端落域内最小合法文件（sketches=最小场景，drawio=最小 mxfile）。get 缺失返回 `exists:false` 不报错（diary 语义）。
- **⚠️ sync 接线欠账**：drawio 域 v1 未接入 sync（manifest.rs 当时属在途任务红线）。新文件域落地时若 sync 可改，必须同步补三处（scan `*.drawio` meta=None / validate 放行前缀 / conflict 副本）+ 各配测试——新域接入 sync 是文件域场景的默认要求，豁免需要明示理由并记录跟进。
- **drawio embed postMessage 双向均为 JSON 字符串**（v32.8.2 实机实证）：drawio 实发 `JSON.stringify({event:"init"|...})`，宿主回发也必须 stringify——裸对象会被 drawio 侧 JSON.parse 静默丢弃（症状：init 收到但 load 不生效、画布空白）。宿主解析需先 `typeof data === "string"` 分支再 JSON.parse。
- **裁剪第三方 webapp 时按「运行时引用」而非目录名判断**：drawio 的 `mxgraph/` 目录混有开发源码（`src/`，可删）与运行时布局样式（`css/common.css`，删了编辑器面板全宽堆叠/画布空白且零 console 报错零 404 之外的线索——症状是 0 规则的空 stylesheet）。验证手段：宿主测试页 iframe + 性能条目 + styleSheets 规则数。

## Scenario: single-file collection domain（todos/todos.json，learned 2026-12-07）

### 1. Scope / Trigger

新建「单文件集合域」——一个自包含 JSON 文件承载全部条目 + 少量命令 + 前端视图——时适用。权威先例：`todos/`（`todos.json`，任务 12-07-todo-feature）。与 per-item 文件域（diary/flowcharts/sketches：条目各占一个文件）的差异：list/upsert/delete 全量读写同一 JSON，原子写一次落盘。

### 2. Signatures

```rust
todos_list() -> Vec<TodoItem>                          // 缺文件 → []；排序 date asc（null 最后）+ createdAt asc
todos_upsert(input: UpsertTodoInput) -> Vec<TodoItem>  // id None/空 → 创建；否则按 id 更新；返回排序后全量列表
todos_delete(id: String) -> DeleteResult               // 幂等；id 非 UUID → InvalidInput（先于文件访问）
```

### 3. Contracts

- **损坏文件绝不做假空**：文件存在但 JSON 解析失败 → `AppError::Storage` 指名文件。若静默返回 `[]`，下一次 upsert 会整表覆盖 = 静默清库。
- **写入前整表重新校验**（校验先于任何文件 IO）：文件中历史条目含非法字段 → `InvalidInput` 指名条目 id，拒绝写（fail-safe：文件原字节不动）。
- updatedAt 由 store 生成（ms epoch）；单文件原子写同域规范（tmp + fsync + `files::replace_file`）。
- sync 三处同 per-item 域：scan `<dir>/*.json`（meta=None，跳 .tmp）、`validate_sync_path` 放行 `<dir>/` 前缀、conflict 副本 `<dir>/conflict-<uuid>.json`。

### 4. Validation & Error Matrix

| Condition | Result |
| --- | --- |
| todos.json 缺失 | 空列表 |
| todos.json JSON 损坏 | `Storage`（指名文件；upsert 同样拒绝并保留原文件） |
| 入参非法（空标题/坏 type/坏 date/坏 id） | `InvalidInput`，先于任何读写 |
| 更新不存在的 id | `InvalidInput`（message: todo not found） |
| 删除不存在 id | `{ deleted: false }` |

### 5. Tests Required

list 三态（缺失/正常/**损坏 → Storage 且后续 upsert 保留原字节**）；upsert 创建-更新-非法入参矩阵（断言 `!dir.exists()` 即未触碰文件系统）；删除幂等 + 非 UUID；原子写无 `.tmp` 残留；排序断言；serde 枚举（kebab-case）往返 + 未知值拒绝。

### 6. Wrong vs Correct

#### Wrong — 损坏 JSON 时 list 返回 `[]`（假空）

后续任何 upsert 都会以「空 + 新条目」覆盖整文件，用户数据静默丢失。

#### Correct — 解析失败返回 `Storage` 指名文件；upsert 前整表校验、失败即拒写

## Project-specific gotchas (learned 2026-11-30)

### Resource sync filters

Resource sync rules are per category and use an enabled flag and a maximum size in MiB;
zero means unlimited. Old configs default to all categories enabled without limits.
Manifest entries carry an optional byte size for backwards compatibility. When a size
limit is set, live remote entries with unknown size are skipped. Exclude a path from
all three inputs to sync planning if either live side is outside the rule, and preserve
its original remote manifest entry and local baseline independently. Treating a
filtered entry as missing can propagate a deletion. Regular uploads and downloads
verify transferred bytes against the manifest before accepting them.

> **Warning**: Vite dev server watches the whole project including `src-tauri/target`;
> a running app locks its DLLs and Vite crashes with EBUSY. Set
> `server.watch.ignored: ["src-tauri/target/**"]` in `vite.config.ts`.

> **Warning**: tauri-build ≥ 2.8 hard-requires `icons/icon.ico` on Windows — a project without
> icon assets fails at build time. Generate one (`tauri icon` or the checked-in
> `scripts/generate_app_icon.py`) before first build.

> **Warning**: rustup installs to `%USERPROFILE%\.cargo\bin` but already-open shells don't get
> the PATH update: `export PATH="/c/Users/bql/.cargo/bin:$PATH"` before cargo/rustc.

> **Warning**: 并行 cargo 会话（多个代理/任务同时跑测试、或开发版应用 `qynote.exe` 在运行）会争抢共享
> `target\debug` 的测试可执行文件 → 链接期 LNK1104。测试一律用隔离目标目录：
> `CARGO_TARGET_DIR=target/<name> cargo test`（目录置于被 git 忽略的 `target/` 下）。
> 另外 `mcp::tools::tests::read_resource_text_web_item_returns_title_url_description` 会抓取真实外网
> URL，离线/受限网络环境必然挂起（表现为全量套件卡死）——离线复跑全量时用
> `cargo test -- --skip read_resource_text_web_item_returns_title_url_description`，联网环境再补验。

## Scenario: 无人值守后台触发管道（learned 2026-12-07，管道定时任务）

### 1. Scope / Trigger
后台线程按时间/外部事件自动运行管道（调度器 jobs/engine、Zotero 本地服务均属此模式）；涉及无人值守下的互斥、失败处置与上下文注入。

### 2. Signatures
- 调度循环：`spawn_scheduler(app) -> std::thread`，`loop { sleep(30s) }`（无 tokio 直依赖惯例，照 sync/engine.rs `spawn_auto_sync`）；AppHandle 可 clone 进任意线程，`app.emit` 全局广播无需窗口。
- 触发执行：`handle_due_slot(schedule, now) -> ()`；互斥占位 `try_begin_run(...)`（executor 全局单运行 CAS）。
- 槽位推进：`store::consume_slot_and_record(conn, ..., last_slot, trigger_run)` —— **单事务**（槽位消费与触发记录同滚同成，杜绝「已消费但无历史」中间态）。

### 3. Contracts
- 槽位一次性消费：无论触发结果（fired/catch_up/skipped/failed）都推进 `last_slot`；错过多个槽位只处置最新一个；新建调度不追史。
- 补跑开关 `catch_up=false` → 到期记 skipped（detail 注明「补跑已关闭」）**不执行**。
- 互斥冲突 → skipped（"已有管道运行中"），照 Zotero `emit_skipped` 先例，不排队不等待。
- AI 未配置：仅含 ai-template 步骤才校验；失败 → trigger_runs 记 failed（detail=校验消息）+ 槽位消费 + emit 事件；无弹窗、不自动重试。
- 管道缺失/步骤非法 → failed + **自动停用调度**（防每轮刷失败）。
- 事件 `scheduler://event` 负载 camelCase，`runId` 用 `skip_serializing_if` 缺省省略（前端类型须 `runId?:` 可选）。

### 4. Validation & Error Matrix
- 到期 & 管道缺失 → failed + 停用；到期 & AI 校验败 → failed；到期 & 互斥冲突 → skipped；到期 & 补跑关 → skipped；其余 → fired/catch_up。

### 5. Good/Base/Bad Cases
- Good：重启后 due_slot 命中最新错过槽位 → catch_up 触发，trigger_runs 带 run_id 关联。
- Base：准点触发 → fired。
- Bad：为错过槽位逐个补跑（错）；互斥冲突时自旋等待（错，直接 skipped）。

### 6. Tests Required
- 槽位纯函数单测（固定 NaiveDateTime 注入）：跨日 23:50/00:10、跨周、ISO 年界（2027-01-01→2026-W53）、错过 3 槽只补最新、新建不追史。
- `consume_slot_and_record` 原子性 + 调度缺失回滚测试。

### 7. Wrong vs Correct
#### Wrong
```rust
// 补跑开关被忽略：错过即照常执行
run_pipeline(...); // schedule.catch_up 从未读取
```
#### Correct
```rust
if !schedule.catch_up && is_missed {
    consume_slot_and_record(OUTCOME_SKIPPED, "错过触发时刻，补跑已关闭");
    return;
}
```

### 附：时间窗步骤注入模式
collect-period 需要「非文件输入」：`PipelineRunSpec.period_context` + 开头插入合成 FileJob（`fileName = report_title.unwrap_or("时段内容") + ".md"`，create-note 标题即取文件名去扩展名）；上下文挂 FileJob 而非走 StepExecutor::run 签名（该签名无 spec 参数）。手动加 collect-period 而无上下文 → 该作业明确失败。
