use std::path::Path;
use std::time::Duration;
use tauri::{AppHandle, Manager};

use crate::error::{AppError, AppResult};
use crate::storage::{
    backup,
    library::{LibraryRuntime, LibraryState},
};
use crate::sync::engine::{try_begin_sync, SyncRunGuard};

fn with_library<T>(
    app: &AppHandle,
    op: impl FnOnce(&LibraryRuntime) -> AppResult<T>,
) -> AppResult<T> {
    let library = app.state::<LibraryState>();
    let rt = library
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用".into()))?;
    op(&rt)
}

async fn blocking<T: Send + 'static>(
    op: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(op)
        .await
        .map_err(|err| AppError::Storage(format!("备份任务异常: {err}")))?
}

#[tauri::command]
pub async fn backup_list(app: AppHandle) -> AppResult<backup::BackupList> {
    blocking(move || with_library(&app, backup::list)).await
}

#[tauri::command]
pub async fn backup_create(app: AppHandle, destination: Option<String>) -> AppResult<String> {
    blocking(move || {
        let _gate = try_begin_sync(&app.state::<SyncRunGuard>())?;
        with_library(&app, |rt| {
            backup::create(rt, destination.as_deref().map(Path::new), false)
        })
    })
    .await
}

#[tauri::command]
pub async fn backup_restore(
    app: AppHandle,
    source: String,
    destination: String,
) -> AppResult<String> {
    blocking(move || {
        with_library(&app, |rt| {
            backup::restore(rt, Path::new(&source), Path::new(&destination))
        })
    })
    .await
}

pub fn spawn_daily(app: AppHandle) {
    std::thread::spawn(move || {
        // Avoid delaying setup and the initial library queries behind a large snapshot.
        std::thread::sleep(Duration::from_secs(15));
        loop {
            if let Ok(_gate) = try_begin_sync(&app.state::<SyncRunGuard>()) {
                if let Err(err) = with_library(&app, backup::daily) {
                    log::warn!("自动备份失败，将在下次检查时重试: {err}");
                }
            }
            std::thread::sleep(Duration::from_secs(15 * 60));
        }
    });
}
