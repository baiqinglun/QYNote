//! 回收站与版本快照的读取入口。恢复版本由前端确认后经过常规 save_note 冲突检查。

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::notes::{
    history::{self, DeletedNote, Snapshot},
    model::NoteDetail,
};
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("库状态不可用".into()))
}

#[tauri::command]
pub async fn list_deleted_notes(library: State<'_, LibraryState>) -> AppResult<Vec<DeletedNote>> {
    let rt = lock_library(&library)?;
    history::list_deleted(&rt.conn)
}

#[tauri::command]
pub async fn restore_deleted_note(
    library: State<'_, LibraryState>,
    id: String,
) -> AppResult<NoteDetail> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    history::restore_deleted(&mut rt.conn, &notes_dir, &id)
}

#[tauri::command]
pub async fn list_note_snapshots(
    library: State<'_, LibraryState>,
    id: String,
) -> AppResult<Vec<Snapshot>> {
    let rt = lock_library(&library)?;
    history::list_snapshots(&rt.conn, &id)
}

#[tauri::command]
pub async fn get_note_snapshot(
    library: State<'_, LibraryState>,
    id: String,
    version: i64,
) -> AppResult<NoteDetail> {
    let rt = lock_library(&library)?;
    history::get_snapshot(&rt.conn, &id, version)
}
