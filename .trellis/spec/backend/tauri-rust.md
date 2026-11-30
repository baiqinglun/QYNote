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
  4. replace file (Windows: `fs::remove_file` old, then `fs::rename` tmp→final);
  5. single transaction via **shared** `commit_metadata_tx(conn, &meta, expected_version + 1)`
     (notes row + note_tags + note_links DELETE/INSERT) → COMMIT;
  6. DELETE pending row.
  **Failure after step 3 must KEEP the pending row** (it is the recovery path), delete tmp,
  and return `storage` error.
- **Recovery (three branches)** on startup, per pending row, hash of the live file `h`:
  `h == new_file_hash` → replay `commit_metadata_tx` (补提交); `h == previous_file_hash` →
  delete tmp + pending row (回滚); otherwise → keep everything, push into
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

#### Wrong — `fs::rename` over an existing file on Windows

```rust
fs::rename(&tmp, &final_path)?; // fails when final_path exists (Windows)
```

#### Correct — explicit replace, both steps inside the protocol's recovery envelope

```rust
if final_path.exists() { fs::remove_file(&final_path)?; }
fs::rename(&tmp, &final_path)?;
```

## Project-specific gotchas (learned 2026-11-30)

> **Warning**: Vite dev server watches the whole project including `src-tauri/target`;
> a running app locks its DLLs and Vite crashes with EBUSY. Set
> `server.watch.ignored: ["src-tauri/target/**"]` in `vite.config.ts`.

> **Warning**: tauri-build ≥ 2.8 hard-requires `icons/icon.ico` on Windows — a project without
> icon assets fails at build time. Generate one (`tauri icon` or the checked-in
> `scripts/generate_app_icon.py`) before first build.

> **Warning**: rustup installs to `%USERPROFILE%\.cargo\bin` but already-open shells don't get
> the PATH update: `export PATH="/c/Users/bql/.cargo/bin:$PATH"` before cargo/rustc.
