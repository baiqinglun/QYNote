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
