//! 笔记业务服务：CRUD + 安全保存协议 + 重启恢复。
//!
//! 保存协议（design.md §5）：
//! 1. 冲突检测（`base_version` != `save_version` → `VersionConflict`，不碰文件）
//! 2. 写临时文件（同目录 `.md.tmp`，flush + fsync）
//! 3. 登记 `pending_file_operations`（独立提交，先持久化意图）
//! 4. 替换正式文件（Windows：先删旧文件再 rename，见 `files::replace_file`）
//! 5. 单事务提交元数据（`commit_metadata_tx`）
//! 6. 清理 pending 记录
//!
//! 步骤 4 及之后失败时有意保留 pending 记录：文件与数据库的落差由重启恢复
//! 按哈希三分支收敛（design.md §6），保证 R4「任一步失败都能收敛到一致」。

use std::path::Path;
use std::str::FromStr;

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};

use super::model::{
    CreateNoteInput, NoteDetail, NoteKind, NoteStatus, NoteSummary, RecoveryConflict,
    RecoveryReport, SaveCommit, SaveInput, SaveResult,
};
use crate::error::{AppError, AppResult};
use crate::storage::{files, links};

/// 当前时间：UTC ISO-8601（RFC3339、微秒、Z 后缀）。
/// 全库统一 UTC 口径（spec `shared/timestamp.md` 的 UTC 原则；design.md §3）。
pub(crate) fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true)
}

/// note id 必须为 UUID 形态才允许参与文件路径拼接（`<notes_dir>/<id>.md`）：
/// 显式拒绝 `../`、绝对路径等片段，防止路径穿越（当前库内 id 均由
/// `create_note` 生成，此处是纵深防御，不依赖上游约束）。
fn require_valid_note_id(id: &str) -> AppResult<()> {
    if uuid::Uuid::parse_str(id).is_ok() {
        Ok(())
    } else {
        Err(AppError::InvalidInput(format!(
            "笔记 id 不是合法 UUID: {id}"
        )))
    }
}

/// 标签规范化：去首尾空白、去空项、按出现顺序去重。
fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for tag in tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/// 新建笔记：先单事务写 DB 行（save_version = 1），再原子写正文文件；
/// 文件写失败则删除 DB 行，保持两边一致。
pub fn create_note(conn: &mut Connection, notes_dir: &Path, input: CreateNoteInput) -> AppResult<NoteDetail> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::InvalidInput("标题不能为空".to_string()));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_rfc3339();
    let content = input.content.unwrap_or_default();
    let tags = normalize_tags(&input.tags);

    std::fs::create_dir_all(notes_dir)?;

    {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES (?1, ?2, ?3, 'draft', 1, ?4, ?4)",
            params![id, input.kind.as_str(), title, now],
        )?;
        insert_tags(&tx, &id, &tags)?;
        tx.commit()?;
    }

    let target = files::note_file_path(notes_dir, &id);
    let tmp = files::tmp_file_path(notes_dir, &id);
    if let Err(err) = write_and_replace(&tmp, &target, &content) {
        let _ = std::fs::remove_file(&tmp);
        let _ = conn.execute("DELETE FROM notes WHERE id = ?1", params![id]);
        return Err(AppError::Io(err));
    }

    Ok(NoteDetail {
        summary: NoteSummary {
            id,
            kind: input.kind,
            title,
            status: NoteStatus::Draft,
            save_version: 1,
            created_at: now.clone(),
            updated_at: now,
        },
        content,
        tags,
    })
}

/// 读取单条笔记：元数据 + 正文 + 标签；正文文件缺失时按空内容返回。
pub fn get_note(conn: &Connection, notes_dir: &Path, id: &str) -> AppResult<NoteDetail> {
    require_valid_note_id(id)?;
    let summary = query_summary(conn, Some(id))?
        .ok_or_else(|| AppError::NoteNotFound(id.to_string()))?;
    let path = files::note_file_path(notes_dir, id);
    let content = match files::read_file(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(AppError::Io(err)),
    };
    let tags = query_tags(conn, id)?;
    Ok(NoteDetail {
        summary,
        content,
        tags,
    })
}

/// 列表：按 `updated_at` 倒序；`kind` 过滤可选。
pub fn list_notes(conn: &Connection, kind: Option<NoteKind>) -> AppResult<Vec<NoteSummary>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, title, status, save_version, created_at, updated_at \
         FROM notes WHERE (?1 IS NULL OR kind = ?1) ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map(params![kind.map(|k| k.as_str())], map_summary_tuple)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(summary_from_tuple(row?)?);
    }
    Ok(out)
}

/// 删除笔记：删 DB 行（级联清理关联）→ 删正文与临时文件 → 清理其 pending 记录。
pub fn delete_note(conn: &mut Connection, notes_dir: &Path, id: &str) -> AppResult<()> {
    require_valid_note_id(id)?;
    let changed = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
        tx.commit()?;
        changed
    };
    if changed == 0 {
        return Err(AppError::NoteNotFound(id.to_string()));
    }
    let target = files::note_file_path(notes_dir, id);
    if target.exists() {
        std::fs::remove_file(&target)?;
    }
    let tmp = files::tmp_file_path(notes_dir, id);
    if tmp.exists() {
        std::fs::remove_file(&tmp)?;
    }
    conn.execute(
        "DELETE FROM pending_file_operations WHERE note_id = ?1",
        params![id],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 保存协议
// ---------------------------------------------------------------------------

/// 保存笔记（六步协议，见模块文档）。返回新版本与保存时间。
pub fn save_note(conn: &mut Connection, notes_dir: &Path, input: SaveInput) -> AppResult<SaveResult> {
    let id = input.id.trim().to_string();
    if id.is_empty() {
        return Err(AppError::InvalidInput("笔记 id 不能为空".to_string()));
    }
    require_valid_note_id(&id)?;
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::InvalidInput("标题不能为空".to_string()));
    }

    // 步骤 1：冲突检测（同时确认笔记存在，读取当前状态用于 status 缺省）
    let (current_version, current_status): (i64, String) = conn
        .query_row(
            "SELECT save_version, status FROM notes WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => AppError::NoteNotFound(id.clone()),
            other => AppError::from(other),
        })?;
    if current_version != input.base_version {
        return Err(AppError::VersionConflict { current_version });
    }
    let status = match input.status {
        Some(status) => status,
        None => NoteStatus::from_str(&current_status)
            .map_err(|err| AppError::Storage(format!("数据库中的状态非法: {err}")))?,
    };

    let target = files::note_file_path(notes_dir, &id);
    let tmp = files::tmp_file_path(notes_dir, &id);
    let new_hash = files::sha256_hex(input.content.as_bytes());
    let previous_hash = files::file_hash_hex(&target)?.unwrap_or_else(|| files::sha256_hex(&[]));

    let commit = SaveCommit {
        title,
        kind: input.kind,
        status,
        tags: normalize_tags(&input.tags),
        content_hash: new_hash.clone(),
        links: links::extract_note_links(&input.content),
    };

    // 步骤 2：写临时文件并 fsync
    files::write_tmp_fsync(&tmp, &input.content)?;

    // 步骤 3：登记待完成记录（独立提交，先持久化意图）
    let pending_id = insert_pending_operation(
        conn,
        &id,
        input.base_version,
        &new_hash,
        &previous_hash,
        &commit,
    )?;

    // 步骤 4-6。失败时保留 pending 记录，交由恢复流程收敛（见模块文档）。
    let new_version = input.base_version + 1;
    match finish_save(conn, &target, &tmp, &id, &commit, new_version, pending_id) {
        Ok(saved_at) => Ok(SaveResult {
            id,
            save_version: new_version,
            saved_at,
        }),
        Err(err) => Err(err),
    }
}

/// 保存协议步骤 4-6：替换正式文件 → 单事务提交元数据 → 清理 pending 记录。
fn finish_save(
    conn: &mut Connection,
    target: &Path,
    tmp: &Path,
    note_id: &str,
    commit: &SaveCommit,
    new_version: i64,
    pending_id: i64,
) -> AppResult<String> {
    // 步骤 4：替换（Windows 覆盖语义见 files::replace_file）
    files::replace_file(tmp, target)?;
    // 步骤 5：单事务提交元数据
    let saved_at = now_rfc3339();
    commit_metadata_tx(conn, note_id, commit, new_version, &saved_at)?;
    // 步骤 6：清理 pending 记录。删除失败不视为保存失败：元数据已提交，
    // 残留记录在下次启动恢复时幂等重放（版本值不变）。
    let _ = conn.execute(
        "DELETE FROM pending_file_operations WHERE id = ?1",
        params![pending_id],
    );
    Ok(saved_at)
}

/// 单事务提交笔记元数据：notes 行（含 save_version=新版本、updated_at）、
/// note_tags 全量替换、note_links 全量替换。
///
/// 保存路径（`finish_save` 步骤 5）与恢复补提交路径（分支一）共用本函数，
/// 保证两条路径产出完全一致（design.md §6；spec transaction-consistency-guide
/// 的「多路径共用单一实现」原则）。
pub(crate) fn commit_metadata_tx(
    conn: &mut Connection,
    note_id: &str,
    commit: &SaveCommit,
    new_version: i64,
    updated_at: &str,
) -> AppResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE notes SET title = ?1, kind = ?2, status = ?3, save_version = ?4, updated_at = ?5 \
         WHERE id = ?6",
        params![
            commit.title,
            commit.kind.as_str(),
            commit.status.as_str(),
            new_version,
            updated_at,
            note_id
        ],
    )?;
    if changed == 0 {
        return Err(AppError::NoteNotFound(note_id.to_string()));
    }
    insert_tags(&tx, note_id, &commit.tags)?;
    insert_links(&tx, note_id, &commit.links)?;
    tx.commit()?;
    Ok(())
}

/// 登记待完成记录，返回行 id。
pub(crate) fn insert_pending_operation(
    conn: &Connection,
    note_id: &str,
    expected_version: i64,
    new_hash: &str,
    previous_hash: &str,
    commit: &SaveCommit,
) -> AppResult<i64> {
    let meta = serde_json::to_string(commit)
        .map_err(|err| AppError::Storage(format!("序列化待提交元数据失败: {err}")))?;
    conn.execute(
        "INSERT INTO pending_file_operations \
         (note_id, expected_version, new_file_hash, previous_file_hash, pending_metadata_json, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![note_id, expected_version, new_hash, previous_hash, meta, now_rfc3339()],
    )?;
    Ok(conn.last_insert_rowid())
}

// ---------------------------------------------------------------------------
// 启动恢复
// ---------------------------------------------------------------------------

/// 遍历 `pending_file_operations`，按当前正式文件哈希三分支处理（design.md §6）：
///
/// - `h == new_file_hash` → **补提交**：重放元数据事务（版本 = expected+1），删 pending；
/// - `h == previous_file_hash` → **回滚**：删 `.md.tmp`，删 pending，文件与 DB 均保持旧状态；
/// - 其他 → **冲突**：保留现状与 pending 记录，写入报告待人工处置。
pub fn recover_pending_operations(conn: &mut Connection, notes_dir: &Path) -> AppResult<RecoveryReport> {
    let mut report = RecoveryReport::default();
    let pendings: Vec<(i64, String, i64, String, String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT id, note_id, expected_version, new_file_hash, previous_file_hash, pending_metadata_json \
             FROM pending_file_operations ORDER BY id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    for (pending_id, note_id, expected_version, new_hash, previous_hash, meta_json) in pendings {
        // 防御：pending 记录中的 note_id 同样必须为 UUID 才允许参与路径拼接；
        // 非法则保留记录并写入报告，不中断其余恢复。
        if let Err(err) = require_valid_note_id(&note_id) {
            report.errors.push(format!("跳过非法待完成记录: {err}"));
            continue;
        }
        let target = files::note_file_path(notes_dir, &note_id);
        let actual_hash = files::file_hash_hex(&target)?;

        let meta: Option<SaveCommit> = match serde_json::from_str(&meta_json) {
            Ok(meta) => Some(meta),
            Err(err) => {
                report
                    .errors
                    .push(format!("笔记 {note_id} 的待提交元数据无法解析: {err}"));
                None
            }
        };

        match (actual_hash.as_deref(), meta) {
            (Some(actual), Some(meta)) if actual == new_hash => {
                // 分支一：文件已是新内容 → 补提交（与保存路径共用 commit_metadata_tx）
                match commit_metadata_tx(conn, &note_id, &meta, expected_version + 1, &now_rfc3339()) {
                    Ok(()) => {
                        let _ = conn.execute(
                            "DELETE FROM pending_file_operations WHERE id = ?1",
                            params![pending_id],
                        );
                        report.committed.push(note_id.clone());
                    }
                    Err(AppError::NoteNotFound(_)) => {
                        // 元数据目标笔记已不存在：按回滚处理
                        rollback_pending(notes_dir, conn, pending_id, &note_id, &mut report);
                    }
                    Err(err) => {
                        report
                            .errors
                            .push(format!("笔记 {note_id} 补提交失败: {err}"));
                    }
                }
            }
            (Some(actual), _) if actual == previous_hash => {
                // 分支二：文件仍是旧内容（正式文件未替换）→ 回滚
                rollback_pending(notes_dir, conn, pending_id, &note_id, &mut report);
            }
            (actual, _) => {
                // 分支三：无法判定 → 保留现状与 pending 记录，报告冲突
                report.conflicts.push(RecoveryConflict {
                    note_id: note_id.clone(),
                    expected_new_hash: new_hash.clone(),
                    expected_previous_hash: previous_hash.clone(),
                    actual_hash: actual.unwrap_or_default().to_string(),
                });
            }
        }
    }

    report.ran_at = Some(now_rfc3339());
    Ok(report)
}

/// 回滚一条 pending 记录：删除临时文件与记录本身；失败写入报告 errors。
fn rollback_pending(
    notes_dir: &Path,
    conn: &Connection,
    pending_id: i64,
    note_id: &str,
    report: &mut RecoveryReport,
) {
    let tmp = files::tmp_file_path(notes_dir, note_id);
    if let Err(err) = std::fs::remove_file(&tmp) {
        if err.kind() != std::io::ErrorKind::NotFound {
            report
                .errors
                .push(format!("笔记 {note_id} 回滚时无法删除临时文件: {err}"));
            return;
        }
    }
    if let Err(err) = conn.execute(
        "DELETE FROM pending_file_operations WHERE id = ?1",
        params![pending_id],
    ) {
        report
            .errors
            .push(format!("笔记 {note_id} 回滚时无法清理待完成记录: {err}"));
        return;
    }
    report.rolled_back.push(note_id.to_string());
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

fn write_and_replace(tmp: &Path, target: &Path, content: &str) -> std::io::Result<()> {
    files::write_tmp_fsync(tmp, content)?;
    files::replace_file(tmp, target)
}

/// note_tags 全量替换：先清后插，标签按名 upsert（INSERT OR IGNORE 后 SELECT）。
fn insert_tags(tx: &Transaction, note_id: &str, tags: &[String]) -> AppResult<()> {
    tx.execute("DELETE FROM note_tags WHERE note_id = ?1", params![note_id])?;
    for tag in tags {
        tx.execute("INSERT OR IGNORE INTO tags (name) VALUES (?1)", params![tag])?;
        let tag_id: i64 = tx.query_row(
            "SELECT id FROM tags WHERE name = ?1",
            params![tag],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?1, ?2)",
            params![note_id, tag_id],
        )?;
    }
    Ok(())
}

/// note_links 全量替换：先清后插；只接受目标 uuid 已存在于库中的链接
/// （目标删除后的旧链接记录不受 FK 约束，由里程碑2 展示失效链接）。
fn insert_links(tx: &Transaction, note_id: &str, targets: &[String]) -> AppResult<()> {
    tx.execute(
        "DELETE FROM note_links WHERE source_id = ?1",
        params![note_id],
    )?;
    for target in targets {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1)",
            params![target],
            |row| row.get(0),
        )?;
        if exists {
            tx.execute(
                "INSERT OR IGNORE INTO note_links (source_id, target_id) VALUES (?1, ?2)",
                params![note_id, target],
            )?;
        }
    }
    Ok(())
}

type SummaryTuple = (String, String, String, String, i64, String, String);

fn map_summary_tuple(row: &rusqlite::Row<'_>) -> rusqlite::Result<SummaryTuple> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
    ))
}

fn summary_from_tuple(tuple: SummaryTuple) -> AppResult<NoteSummary> {
    let (id, kind, title, status, save_version, created_at, updated_at) = tuple;
    Ok(NoteSummary {
        id,
        kind: parse_kind(&kind)?,
        title,
        status: parse_status(&status)?,
        save_version,
        created_at,
        updated_at,
    })
}

fn parse_kind(value: &str) -> AppResult<NoteKind> {
    NoteKind::from_str(value).map_err(|err| AppError::Storage(format!("数据库中的笔记类型非法: {err}")))
}

fn parse_status(value: &str) -> AppResult<NoteStatus> {
    NoteStatus::from_str(value).map_err(|err| AppError::Storage(format!("数据库中的状态非法: {err}")))
}

fn query_summary(conn: &Connection, id: Option<&str>) -> AppResult<Option<NoteSummary>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, title, status, save_version, created_at, updated_at \
         FROM notes WHERE (?1 IS NULL OR id = ?1) LIMIT 1",
    )?;
    let mut rows = stmt.query_map(params![id], map_summary_tuple)?;
    match rows.next() {
        Some(row) => Ok(Some(summary_from_tuple(row?)?)),
        None => Ok(None),
    }
}

fn query_tags(conn: &Connection, note_id: &str) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
         WHERE nt.note_id = ?1 ORDER BY t.name",
    )?;
    let rows = stmt.query_map(params![note_id], |row| row.get::<_, String>(0))?;
    let mut tags = Vec::new();
    for row in rows {
        tags.push(row?);
    }
    Ok(tags)
}

// ---------------------------------------------------------------------------
// 测试（design.md §9 的 5 组用例）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;
    use std::path::PathBuf;

    const TARGET_A: &str = "0f0e0d0c-0b0a-4938-8273-6f6e65000001";
    const TARGET_B: &str = "0f0e0d0c-0b0a-4938-8273-6f6e65000002";

    struct TestEnv {
        _dir: tempfile::TempDir,
        conn: Connection,
        notes_dir: PathBuf,
    }

    fn setup() -> TestEnv {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_connection(&dir.path().join("qynote.db")).unwrap();
        db::run_migrations(&conn).unwrap();
        let notes_dir = dir.path().join("notes");
        std::fs::create_dir_all(&notes_dir).unwrap();
        TestEnv {
            _dir: dir,
            conn,
            notes_dir,
        }
    }

    fn create_card(env: &mut TestEnv, title: &str, content: &str) -> NoteDetail {
        service_create_card(env, title, content, &[])
    }

    fn service_create_card(
        env: &mut TestEnv,
        title: &str,
        content: &str,
        tags: &[&str],
    ) -> NoteDetail {
        create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: title.to_string(),
                content: Some(content.to_string()),
                tags: tags.iter().map(|t| t.to_string()).collect(),
            },
        )
        .unwrap()
    }

    fn save_input(note: &NoteDetail, content: &str) -> SaveInput {
        SaveInput {
            id: note.summary.id.clone(),
            base_version: note.summary.save_version,
            title: note.summary.title.clone(),
            kind: note.summary.kind,
            status: Some(note.summary.status),
            content: content.to_string(),
            tags: note.tags.clone(),
        }
    }

    fn db_links(env: &TestEnv, note_id: &str) -> Vec<String> {
        let mut stmt = env
            .conn
            .prepare("SELECT target_id FROM note_links WHERE source_id = ?1 ORDER BY target_id")
            .unwrap();
        let rows = stmt
            .query_map(params![note_id], |row| row.get::<_, String>(0))
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    fn db_tags(env: &TestEnv, note_id: &str) -> Vec<String> {
        let mut stmt = env
            .conn
            .prepare(
                "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
                 WHERE nt.note_id = ?1 ORDER BY t.name",
            )
            .unwrap();
        let rows = stmt
            .query_map(params![note_id], |row| row.get::<_, String>(0))
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    fn db_row(env: &TestEnv, note_id: &str) -> (String, String, i64) {
        env.conn
            .query_row(
                "SELECT title, kind, save_version FROM notes WHERE id = ?1",
                params![note_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap()
    }

    fn pending_count(env: &TestEnv) -> i64 {
        env.conn
            .query_row("SELECT COUNT(*) FROM pending_file_operations", [], |r| r.get(0))
            .unwrap()
    }

    // 1. 保存协议正常路径：文件内容、版本递增、links/tags 写入
    #[test]
    fn save_note_normal_path_updates_file_version_links_tags() {
        let mut env = setup();
        let other = create_card(&mut env, "被链接的笔记", "");
        let note = create_card(&mut env, "初稿", "第一版正文");

        let content = format!(
            "# 新正文\n\n[引](./{}.md) 第一段\n",
            other.summary.id
        );
        let mut input = save_input(&note, &content);
        input.tags = vec!["rust".to_string(), " 笔记 ".to_string(), "rust".to_string()];
        let result = save_note(&mut env.conn, &env.notes_dir, input).unwrap();

        assert_eq!(result.id, note.summary.id);
        assert_eq!(result.save_version, 2);
        assert!(!result.saved_at.is_empty());

        // 文件内容落盘
        let file = files::note_file_path(&env.notes_dir, &note.summary.id);
        assert_eq!(files::read_file(&file).unwrap(), content);

        // DB：版本递增、标签规范化、链接指向存在的目标
        assert_eq!(db_row(&env, &note.summary.id), ("初稿".to_string(), "card".to_string(), 2));
        assert_eq!(db_tags(&env, &note.summary.id), vec!["rust".to_string(), "笔记".to_string()]);
        assert_eq!(db_links(&env, &note.summary.id), vec![other.summary.id.clone()]);
        assert_eq!(pending_count(&env), 0);

        // 无残留临时文件
        assert!(!files::tmp_file_path(&env.notes_dir, &note.summary.id).exists());
    }

    // 2. 版本冲突：过期 base_version 被拒，文件与 DB 均未改变
    #[test]
    fn save_note_rejects_stale_version_without_touching_file_or_db() {
        let mut env = setup();
        let note = create_card(&mut env, "原始标题", "原始内容");

        // 先正常保存一次到 v2
        let v2 = save_input(&note, "第二版内容");
        save_note(&mut env.conn, &env.notes_dir, v2).unwrap();

        // 用过期的 base_version=1 再保存 → 冲突
        let stale = SaveInput {
            id: note.summary.id.clone(),
            base_version: 1,
            title: "冲突写入".to_string(),
            kind: NoteKind::Card,
            status: Some(NoteStatus::Draft),
            content: "冲突内容".to_string(),
            tags: vec![],
        };
        let err = save_note(&mut env.conn, &env.notes_dir, stale).unwrap_err();
        match err {
            AppError::VersionConflict { current_version } => assert_eq!(current_version, 2),
            other => panic!("期望 VersionConflict，实际: {other:?}"),
        }

        // 文件与 DB 均未改变
        let file = files::note_file_path(&env.notes_dir, &note.summary.id);
        assert_eq!(files::read_file(&file).unwrap(), "第二版内容");
        assert_eq!(
            db_row(&env, &note.summary.id),
            ("原始标题".to_string(), "card".to_string(), 2)
        );
        assert_eq!(pending_count(&env), 0);
    }

    // 附加：Windows 覆盖路径——对已存在正式文件再次保存（remove + rename）
    #[test]
    fn save_note_replaces_existing_file_repeatedly() {
        let mut env = setup();
        let created = create_card(&mut env, "t", "v1");

        // 第一次保存：v1 → v2
        save_note(&mut env.conn, &env.notes_dir, save_input(&created, "v2")).unwrap();
        // 重新读取最新版本后再保存：v2 → v3（第二次覆盖已有正式文件）
        let latest = get_note(&env.conn, &env.notes_dir, &created.summary.id).unwrap();
        assert_eq!(latest.summary.save_version, 2);
        save_note(&mut env.conn, &env.notes_dir, save_input(&latest, "v3")).unwrap();

        let file = files::note_file_path(&env.notes_dir, &created.summary.id);
        assert_eq!(files::read_file(&file).unwrap(), "v3");
        assert_eq!(db_row(&env, &created.summary.id).2, 3);
        assert!(!files::tmp_file_path(&env.notes_dir, &created.summary.id).exists());
    }

    // 4. 链接提取：增删链接后 note_links 集合同步；只保留库内存在的目标
    #[test]
    fn save_note_link_set_follows_content_changes() {
        let mut env = setup();
        let target_a = create_card(&mut env, "目标A", "");
        let target_b = create_card(&mut env, "目标B", "");
        let note = create_card(&mut env, "源笔记", "");

        // 增加：A 存在、B 存在、不存在 uuid、外部链接、重复 A
        let with_links = format!(
            "[a](./{}.md) [b](./{}.md) [ghost](./{}.md) [web](https://example.com) [a2](./{}.md)",
            target_a.summary.id, target_b.summary.id, TARGET_A, target_a.summary.id
        );
        save_note(&mut env.conn, &env.notes_dir, save_input(&note, &with_links)).unwrap();
        let mut expected = vec![target_a.summary.id.clone(), target_b.summary.id.clone()];
        expected.sort();
        assert_eq!(db_links(&env, &note.summary.id), expected);

        // 删除：去掉全部链接 → 集合清空（重新读取最新版本后再保存）
        let latest = get_note(&env.conn, &env.notes_dir, &note.summary.id).unwrap();
        save_note(&mut env.conn, &env.notes_dir, save_input(&latest, "没有链接了")).unwrap();
        assert!(db_links(&env, &note.summary.id).is_empty());
    }

    // 3. 恢复三分支之一：文件已替换、事务未提交 → 重启补提交且版本正确
    #[test]
    fn recover_branch_new_hash_commits_metadata() {
        let mut env = setup();
        let note = create_card(&mut env, "旧标题", "旧内容");

        // 构造中间态：文件已替换为新内容，事务未提交（模拟替换后进程中断）
        let new_content = format!("# 新内容\n\n[链](./{}.md)\n", TARGET_B);
        let file = files::note_file_path(&env.notes_dir, &note.summary.id);
        files::write_tmp_fsync(
            &files::tmp_file_path(&env.notes_dir, &note.summary.id),
            &new_content,
        )
        .unwrap();
        files::replace_file(
            &files::tmp_file_path(&env.notes_dir, &note.summary.id),
            &file,
        )
        .unwrap();
        let commit = SaveCommit {
            title: "新标题".to_string(),
            kind: NoteKind::Long,
            status: NoteStatus::Draft,
            tags: vec!["恢复".to_string()],
            content_hash: files::sha256_hex(new_content.as_bytes()),
            links: links::extract_note_links(&new_content),
        };
        insert_pending_operation(
            &env.conn,
            &note.summary.id,
            1,
            &commit.content_hash,
            &files::sha256_hex("旧内容".as_bytes()),
            &commit,
        )
        .unwrap();

        let report = recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();
        assert_eq!(report.committed, vec![note.summary.id.clone()]);
        assert!(report.rolled_back.is_empty());
        assert!(report.conflicts.is_empty());
        assert!(report.ran_at.is_some());

        // 元数据补提交：版本 = expected + 1 = 2，title/kind/tags/links 全部落库
        assert_eq!(db_row(&env, &note.summary.id), ("新标题".to_string(), "long".to_string(), 2));
        assert_eq!(db_tags(&env, &note.summary.id), vec!["恢复".to_string()]);
        // 目标 uuid 不在库中 → 链接被过滤
        assert!(db_links(&env, &note.summary.id).is_empty());
        assert_eq!(pending_count(&env), 0);
    }

    // 3. 恢复三分支之二：临时文件已写、正式文件未替换 → 重启回滚
    #[test]
    fn recover_branch_previous_hash_rolls_back() {
        let mut env = setup();
        let note = create_card(&mut env, "标题", "旧内容");
        let note_id = note.summary.id.clone();

        // 构造中间态：tmp 已写新内容，正式文件仍是旧内容，pending 已登记
        let tmp = files::tmp_file_path(&env.notes_dir, &note_id);
        files::write_tmp_fsync(&tmp, "未替换的新内容").unwrap();
        let commit = SaveCommit {
            title: "标题".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec![],
            content_hash: files::sha256_hex("未替换的新内容".as_bytes()),
            links: vec![],
        };
        insert_pending_operation(
            &env.conn,
            &note_id,
            1,
            &commit.content_hash,
            &files::sha256_hex("旧内容".as_bytes()),
            &commit,
        )
        .unwrap();

        let report = recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();
        assert_eq!(report.rolled_back, vec![note_id.clone()]);
        assert!(report.committed.is_empty());
        assert!(report.conflicts.is_empty());

        // 回滚：临时文件删除、正式文件保持旧内容、DB 版本不变、pending 清理
        assert!(!tmp.exists());
        let file = files::note_file_path(&env.notes_dir, &note_id);
        assert_eq!(files::read_file(&file).unwrap(), "旧内容");
        assert_eq!(db_row(&env, &note_id).2, 1);
        assert_eq!(pending_count(&env), 0);
    }

    // 3. 恢复三分支之三：哈希与新旧均不符 → 保留文件并报告冲突
    #[test]
    fn recover_branch_unknown_hash_reports_conflict_and_keeps_state() {
        let mut env = setup();
        let note = create_card(&mut env, "标题", "旧内容");
        let note_id = note.summary.id.clone();

        // 篡改正式文件为第三种内容（既非新哈希也非旧哈希）
        let file = files::note_file_path(&env.notes_dir, &note_id);
        files::write_tmp_fsync(
            &files::tmp_file_path(&env.notes_dir, &note_id),
            "被外部修改的内容",
        )
        .unwrap();
        files::replace_file(
            &files::tmp_file_path(&env.notes_dir, &note_id),
            &file,
        )
        .unwrap();

        let commit = SaveCommit {
            title: "标题".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec![],
            content_hash: files::sha256_hex("预期的新内容".as_bytes()),
            links: vec![],
        };
        insert_pending_operation(
            &env.conn,
            &note_id,
            1,
            &commit.content_hash,
            &files::sha256_hex("旧内容".as_bytes()),
            &commit,
        )
        .unwrap();

        let report = recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();
        assert_eq!(report.conflicts.len(), 1);
        let conflict = &report.conflicts[0];
        assert_eq!(conflict.note_id, note_id);
        assert_eq!(
            conflict.actual_hash,
            files::sha256_hex("被外部修改的内容".as_bytes())
        );
        assert_eq!(conflict.expected_new_hash, commit.content_hash);

        // 保留现状：文件未被改动回滚，DB 版本不变，pending 记录保留待人工处置
        assert_eq!(
            files::read_file(&file).unwrap(),
            "被外部修改的内容"
        );
        assert_eq!(db_row(&env, &note_id).2, 1);
        assert_eq!(pending_count(&env), 1);
    }

    // 5. commit_metadata_tx 复用断言：保存路径与恢复补提交路径产出一致
    #[test]
    fn save_path_and_recovery_path_produce_identical_metadata() {
        let mut env = setup();

        // 路径一：正常保存
        let a = create_card(&mut env, "对照", "");
        let content_a = format!("[x](./{}.md)\n", TARGET_A);
        let mut input = save_input(&a, &content_a);
        input.tags = vec!["t1".to_string(), "t2".to_string()];
        save_note(&mut env.conn, &env.notes_dir, input).unwrap();

        // 路径二：构造「文件已替换、事务未提交」后走恢复补提交
        let b = create_card(&mut env, "对照", "");
        let content_b = format!("[x](./{}.md)\n", TARGET_A);
        let file_b = files::note_file_path(&env.notes_dir, &b.summary.id);
        std::fs::write(&file_b, &content_b).unwrap();
        let commit = SaveCommit {
            title: "对照".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec!["t1".to_string(), "t2".to_string()],
            content_hash: files::sha256_hex(content_b.as_bytes()),
            links: links::extract_note_links(&content_b),
        };
        insert_pending_operation(
            &env.conn,
            &b.summary.id,
            1,
            &commit.content_hash,
            &files::sha256_hex(b""),
            &commit,
        )
        .unwrap();
        recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();

        // 除时间戳外全部一致：title/kind/version/status/tags/links
        assert_eq!(db_row(&env, &a.summary.id), db_row(&env, &b.summary.id));
        assert_eq!(db_tags(&env, &a.summary.id), db_tags(&env, &b.summary.id));
        assert_eq!(db_links(&env, &a.summary.id), db_links(&env, &b.summary.id));
        let status_a: String = env
            .conn
            .query_row("SELECT status FROM notes WHERE id = ?1", params![a.summary.id], |r| r.get(0))
            .unwrap();
        let status_b: String = env
            .conn
            .query_row("SELECT status FROM notes WHERE id = ?1", params![b.summary.id], |r| r.get(0))
            .unwrap();
        assert_eq!(status_a, status_b);
    }

    // 创建 / 读取 / 删除 / kind 转换
    #[test]
    fn create_get_delete_roundtrip() {
        let mut env = setup();
        let note = create_card(&mut env, "生命周期", "# 初始\n");

        // 文件落盘
        let file = files::note_file_path(&env.notes_dir, &note.summary.id);
        assert_eq!(files::read_file(&file).unwrap(), "# 初始\n");
        assert_eq!(note.summary.save_version, 1);

        // 重新打开：元数据 + 内容 + 标签一致
        let reloaded = get_note(&env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(reloaded.content, "# 初始\n");
        assert_eq!(reloaded.summary.title, "生命周期");
        assert_eq!(reloaded.summary.kind, NoteKind::Card);

        // 列表可见
        let list = list_notes(&env.conn, None).unwrap();
        assert_eq!(list.len(), 1);
        let cards = list_notes(&env.conn, Some(NoteKind::Long)).unwrap();
        assert!(cards.is_empty());

        // 删除：文件与 DB 行均消失
        delete_note(&mut env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert!(!file.exists());
        assert!(get_note(&env.conn, &env.notes_dir, &note.summary.id).is_err());
        assert!(list_notes(&env.conn, None).unwrap().is_empty());
    }

    // AC2：卡片转长笔记，文件路径（UUID）不变
    #[test]
    fn save_note_kind_change_keeps_file_path() {
        let mut env = setup();
        let note = create_card(&mut env, "会转型的笔记", "");
        let original_path = files::note_file_path(&env.notes_dir, &note.summary.id);

        let mut input = save_input(&note, "正文");
        input.kind = NoteKind::Long;
        save_note(&mut env.conn, &env.notes_dir, input).unwrap();

        assert!(original_path.exists());
        assert_eq!(db_row(&env, &note.summary.id), ("会转型的笔记".to_string(), "long".to_string(), 2));
    }

    // R5 边界：正式文件缺失（None 哈希）→ 冲突分支保留 pending
    #[test]
    fn recover_branch_missing_file_reports_conflict() {
        let mut env = setup();
        let note = create_card(&mut env, "标题", "旧内容");
        let note_id = note.summary.id.clone();

        // 删除正式文件，pending 指向的新旧哈希都无法与「文件不存在」匹配
        std::fs::remove_file(files::note_file_path(&env.notes_dir, &note_id)).unwrap();
        let commit = SaveCommit {
            title: "标题".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec![],
            content_hash: files::sha256_hex("新".as_bytes()),
            links: vec![],
        };
        insert_pending_operation(
            &env.conn,
            &note_id,
            1,
            &commit.content_hash,
            &files::sha256_hex("旧内容".as_bytes()),
            &commit,
        )
        .unwrap();

        let report = recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();
        assert_eq!(report.conflicts.len(), 1);
        assert_eq!(report.conflicts[0].actual_hash, "");
        assert_eq!(pending_count(&env), 1);
    }

    // 标签 upsert 复用：同名 tag 不重复建行
    #[test]
    fn tags_are_upserted_by_name_across_notes() {
        let mut env = setup();
        let a = create_card(&mut env, "A", "");
        let b = create_card(&mut env, "B", "");
        let mut input_a = save_input(&a, "内容");
        input_a.tags = vec!["共享".to_string()];
        save_note(&mut env.conn, &env.notes_dir, input_a).unwrap();
        let mut input_b = save_input(&b, "内容");
        input_b.tags = vec!["共享".to_string()];
        save_note(&mut env.conn, &env.notes_dir, input_b).unwrap();

        let tag_rows: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM tags WHERE name = '共享'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tag_rows, 1);
        assert_eq!(db_tags(&env, &a.summary.id), vec!["共享".to_string()]);
        assert_eq!(db_tags(&env, &b.summary.id), vec!["共享".to_string()]);
    }

    // 安全：非 UUID 形态的 id（含路径穿越片段）在触碰文件路径前被拒绝
    #[test]
    fn non_uuid_ids_are_rejected_before_path_construction() {
        let mut env = setup();
        let evil = "../escape";
        assert!(matches!(
            get_note(&env.conn, &env.notes_dir, evil),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            delete_note(&mut env.conn, &env.notes_dir, evil),
            Err(AppError::InvalidInput(_))
        ));
        let input = SaveInput {
            id: evil.to_string(),
            base_version: 1,
            title: "t".to_string(),
            kind: NoteKind::Card,
            status: None,
            content: "c".to_string(),
            tags: vec![],
        };
        assert!(matches!(
            save_note(&mut env.conn, &env.notes_dir, input),
            Err(AppError::InvalidInput(_))
        ));
        // 穿越目标未被创建，notes 目录内容不受影响
        assert!(!env.notes_dir.join("escape.md").exists());
    }
}
