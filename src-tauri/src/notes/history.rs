//! 本地版本快照及 30 天回收站。历史正文与删除归档均由 SQLite 事务保护，
//! 不作为新的 Markdown 文件参与同步。每次删除有单独的归档 ID。

use std::fs;
use std::io::Write;
use std::path::Path;

use chrono::{Duration, SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

use super::model::{NoteDetail, NoteKind, NoteRevisionItem};
use super::service;
use crate::error::{AppError, AppResult};
use crate::storage::{files, links};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedNote {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub deleted_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub version: i64,
    pub title: String,
    pub created_at: String,
}

#[derive(Serialize, Deserialize)]
struct Archive {
    note: NoteDetail,
    revisions: Vec<NoteRevisionItem>,
    canvas_items: Vec<String>,
}

fn json_error(error: serde_json::Error) -> AppError {
    AppError::Storage(format!("笔记历史数据读写失败: {error}"))
}

pub(super) fn capture(conn: &Connection, note: &NoteDetail) -> AppResult<()> {
    let summary = &note.summary;
    conn.execute(
        "INSERT INTO note_snapshots (note_id, version, title, created_at, detail_json)
         VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(note_id, version) DO NOTHING",
        params![
            summary.id,
            summary.save_version,
            summary.title,
            summary.updated_at,
            serde_json::to_string(note).map_err(json_error)?
        ],
    )?;
    Ok(())
}

pub(super) fn ensure_baseline(
    conn: &Connection,
    notes_dir: &Path,
    id: &str,
    version: i64,
) -> AppResult<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM note_snapshots WHERE note_id = ?1 AND version = ?2)",
        params![id, version],
        |r| r.get(0),
    )?;
    if !exists {
        capture(conn, &service::get_note(conn, notes_dir, id)?)?;
    }
    Ok(())
}

pub fn list_snapshots(conn: &Connection, id: &str) -> AppResult<Vec<Snapshot>> {
    service::require_valid_note_id(id)?;
    let mut stmt = conn.prepare(
        "SELECT version, title, created_at FROM note_snapshots WHERE note_id = ?1 ORDER BY version DESC",
    )?;
    let rows = stmt.query_map([id], |r| {
        Ok(Snapshot {
            version: r.get(0)?,
            title: r.get(1)?,
            created_at: r.get(2)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn get_snapshot(conn: &Connection, id: &str, version: i64) -> AppResult<NoteDetail> {
    service::require_valid_note_id(id)?;
    let json: String = conn
        .query_row(
            "SELECT detail_json FROM note_snapshots WHERE note_id = ?1 AND version = ?2",
            params![id, version],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| AppError::InvalidInput("该版本没有可恢复的快照".into()))?;
    serde_json::from_str(&json).map_err(json_error)
}

pub fn purge_expired(conn: &Connection) -> AppResult<()> {
    let cutoff = (Utc::now() - Duration::days(30)).to_rfc3339_opts(SecondsFormat::Micros, true);
    conn.execute("DELETE FROM note_trash WHERE deleted_at <= ?1", [cutoff])?;
    Ok(())
}

pub fn list_deleted(conn: &Connection) -> AppResult<Vec<DeletedNote>> {
    purge_expired(conn)?;
    let mut stmt = conn
        .prepare("SELECT id, title, kind, deleted_at FROM note_trash ORDER BY deleted_at DESC")?;
    let rows = stmt.query_map([], |r| {
        Ok(DeletedNote {
            id: r.get(0)?,
            title: r.get(1)?,
            kind: r.get(2)?,
            deleted_at: r.get(3)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

fn check_pending(conn: &Connection, notes_dir: &Path, id: &str) -> AppResult<()> {
    let pending: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pending_file_operations WHERE note_id = ?1)",
        [id],
        |r| r.get(0),
    )?;
    if pending
        || files::tmp_file_path(notes_dir, id).try_exists()?
        || files::info_tmp_file_path(notes_dir, id).try_exists()?
    {
        return Err(AppError::Storage(
            "笔记有未完成的写入，请先处理恢复记录和临时文件".into(),
        ));
    }
    Ok(())
}

pub(super) fn move_to_trash(conn: &mut Connection, notes_dir: &Path, id: &str) -> AppResult<()> {
    service::require_valid_note_id(id)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let note = service::get_note(&tx, notes_dir, id)?;
    check_pending(&tx, notes_dir, id)?;
    let canvas_items = {
        let mut stmt = tx.prepare("SELECT id FROM canvas_items WHERE note_id = ?1")?;
        let rows = stmt.query_map([id], |r| r.get(0))?;
        rows.collect::<Result<_, _>>()?
    };
    let archive = Archive {
        note,
        revisions: service::query_revisions(&tx, id)?,
        canvas_items,
    };
    let key = uuid::Uuid::new_v4().to_string();
    let summary = &archive.note.summary;
    tx.execute(
        "INSERT INTO note_trash (id, deleted_at, title, kind, archive_json)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            key,
            service::now_rfc3339(),
            summary.title,
            summary.kind.as_str(),
            serde_json::to_string(&archive).map_err(json_error)?
        ],
    )?;
    tx.execute(
        "UPDATE note_snapshots SET note_id = NULL, trash_id = ?1 WHERE note_id = ?2",
        params![key, id],
    )?;
    crate::canvas::service::mark_stale(&tx, id, &summary.title)?;
    tx.execute("DELETE FROM notes WHERE id = ?1", [id])?;
    tx.commit()?;

    // 先持久化回收站。文件清理失败时完整副本仍可恢复。
    for file in [
        files::note_file_path(notes_dir, id),
        files::info_file_path(notes_dir, id),
    ] {
        if let Err(e) = fs::remove_file(file) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(AppError::Storage(format!(
                    "已移入回收站，清理原文件失败: {e}"
                )));
            }
        }
    }
    Ok(())
}

pub fn restore_deleted(
    conn: &mut Connection,
    notes_dir: &Path,
    key: &str,
) -> AppResult<NoteDetail> {
    service::require_valid_note_id(key)?;
    purge_expired(conn)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let json: String = tx
        .query_row(
            "SELECT archive_json FROM note_trash WHERE id = ?1",
            [key],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| AppError::InvalidInput("回收站条目不存在或已过期".into()))?;
    let archive: Archive = serde_json::from_str(&json).map_err(json_error)?;
    let note = archive.note;
    let summary = &note.summary;
    let id = &summary.id;
    service::require_valid_note_id(id)?;
    check_pending(&tx, notes_dir, id)?;
    let target = files::note_file_path(notes_dir, id);
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1)",
        [id],
        |r| r.get(0),
    )?;
    if exists {
        return Err(AppError::InvalidInput(
            "笔记已存在，无法覆盖，回收站条目已保留".into(),
        ));
    }
    let now = service::now_rfc3339();
    tx.execute(
        "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at, properties_json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, summary.kind.as_str(), summary.title, summary.status.as_str(),
            summary.save_version, summary.created_at, now, service::serialize_properties_json(&note.properties)],
    )?;
    service::insert_tags(&tx, id, &note.tags)?;
    let table = summary.kind == NoteKind::Table;
    if table {
        service::register_shared_tags(&tx, &service::extract_table_tags(&note.content))?;
    }
    service::insert_links(&tx, id, &links::extract_links_by_kind(table, &note.content))?;
    service::insert_resource_links(
        &tx,
        id,
        &links::extract_resource_links_by_kind(table, &note.content),
    )?;
    for rev in archive.revisions {
        service::insert_revision(
            &tx,
            id,
            rev.version,
            &rev.summary,
            &rev.detail,
            &rev.title_snapshot,
            rev.char_count,
            &rev.created_at,
        )?;
    }
    for item in archive.canvas_items {
        tx.execute(
            "UPDATE canvas_items SET note_id = ?1, stale_title = NULL, updated_at = ?2
             WHERE id = ?3 AND note_id IS NULL AND stale_title = ?4",
            params![id, now, item, summary.title],
        )?;
    }
    tx.execute(
        "UPDATE note_snapshots SET note_id = ?1, trash_id = NULL WHERE trash_id = ?2",
        params![id, key],
    )?;
    tx.execute("DELETE FROM note_trash WHERE id = ?1", [key])?;

    // create_new 避免覆盖外部文件。上次恢复写完正文后崩溃时仅可复用完全相同的文件。
    fs::create_dir_all(notes_dir)?;
    match fs::File::create_new(&target) {
        Ok(mut file) => {
            if let Err(e) = file
                .write_all(note.content.as_bytes())
                .and_then(|_| file.sync_all())
            {
                drop(file);
                let _ = fs::remove_file(&target);
                return Err(e.into());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if !fs::symlink_metadata(&target)?.is_file()
                || files::read_file(&target)? != note.content
            {
                return Err(AppError::Storage("原路径已有其他文件，恢复已取消".into()));
            }
        }
        Err(e) => return Err(e.into()),
    }
    tx.commit()?;
    if !files::info_file_path(notes_dir, id).exists() {
        let _ = service::sync_changelog_file(conn, notes_dir, id);
    }
    service::get_note(conn, notes_dir, id)
}
