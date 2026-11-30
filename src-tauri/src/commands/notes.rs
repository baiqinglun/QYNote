//! Tauri 命令层：参数交给 serde 校验（结构体反序列化），
//! 业务逻辑全部下沉 `notes::service`，本层只做锁与转发（design.md §7）。

use rusqlite::Connection;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::notes::model::{
    CreateNoteInput, NoteDetail, NoteKind, NoteSummary, RecoveryReport, SaveInput, SaveResult,
};
use crate::notes::service;
use crate::{Db, LibraryPaths, RecoveryState};

/// 锁住单库单连接。持有锁的临界区覆盖「文件 IO + 事务」，实现
/// 「每个库串行处理写入」（ARCHITECTURE.md §3）。
fn lock_db(db: &Db) -> AppResult<std::sync::MutexGuard<'_, Connection>> {
    db.0.lock()
        .map_err(|_| AppError::Storage("数据库连接不可用（锁已被污染）".to_string()))
}

#[tauri::command]
pub async fn create_note(
    db: State<'_, Db>,
    paths: State<'_, LibraryPaths>,
    input: CreateNoteInput,
) -> Result<NoteDetail, AppError> {
    let mut conn = lock_db(&db)?;
    service::create_note(&mut conn, &paths.notes_dir, input)
}

#[tauri::command]
pub async fn list_notes(
    db: State<'_, Db>,
    kind: Option<NoteKind>,
) -> Result<Vec<NoteSummary>, AppError> {
    let conn = lock_db(&db)?;
    service::list_notes(&conn, kind)
}

#[tauri::command]
pub async fn get_note(
    db: State<'_, Db>,
    paths: State<'_, LibraryPaths>,
    id: String,
) -> Result<NoteDetail, AppError> {
    let conn = lock_db(&db)?;
    service::get_note(&conn, &paths.notes_dir, &id)
}

#[tauri::command]
pub async fn save_note(
    db: State<'_, Db>,
    paths: State<'_, LibraryPaths>,
    input: SaveInput,
) -> Result<SaveResult, AppError> {
    let mut conn = lock_db(&db)?;
    service::save_note(&mut conn, &paths.notes_dir, input)
}

#[tauri::command]
pub async fn delete_note(
    db: State<'_, Db>,
    paths: State<'_, LibraryPaths>,
    id: String,
) -> Result<(), AppError> {
    let mut conn = lock_db(&db)?;
    service::delete_note(&mut conn, &paths.notes_dir, &id)
}

/// 返回启动时的恢复报告（setup 阶段已执行完毕）。
#[tauri::command]
pub async fn get_recovery_report(state: State<'_, RecoveryState>) -> Result<RecoveryReport, AppError> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Storage("恢复状态不可用（锁已被污染）".to_string()))?;
    Ok(guard.clone())
}
