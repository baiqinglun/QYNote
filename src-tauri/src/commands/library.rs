//! 项目文件夹切换与信息查询 Tauri 命令层。

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::storage::library::{
    open_folder_in_file_manager, pick_folder_dialog, LibraryInfo, LibraryRuntime, LibraryState,
    SwitchLibraryInput,
};
use crate::RecoveryState;

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

#[tauri::command]
pub async fn get_library_info(state: State<'_, LibraryState>) -> Result<LibraryInfo, AppError> {
    let rt = lock_library(&state)?;
    Ok(rt.info())
}

#[tauri::command]
pub async fn pick_library_folder(
    state: State<'_, LibraryState>,
) -> Result<Option<String>, AppError> {
    let initial = {
        let rt = lock_library(&state)?;
        rt.paths.root.to_string_lossy().to_string()
    };
    tauri::async_runtime::spawn_blocking(move || pick_folder_dialog(Some(&initial)))
        .await
        .map_err(|err| AppError::Storage(format!("文件夹选择任务异常: {err}")))?
}

#[tauri::command]
pub async fn set_library_folder(
    state: State<'_, LibraryState>,
    recovery: State<'_, RecoveryState>,
    input: SwitchLibraryInput,
) -> Result<LibraryInfo, AppError> {
    let (info, report) = {
        let mut rt = lock_library(&state)?;
        let result = rt.switch_root(&input.root_path, input.copy_existing)?;
        // 新库的记忆/流程图/模板目录惰性初始化（失败不阻断切换）
        let _ = crate::ai::memory::ensure_dir(&rt.paths.ai_memory_dir);
        let _ = crate::flowcharts::store::ensure_dir(&rt.paths.flowcharts_dir);
        let _ = crate::templates::store::ensure_dir(&rt.paths.templates_dir);
        result
    };
    if let Ok(mut guard) = recovery.0.lock() {
        *guard = report;
    }
    Ok(info)
}

#[tauri::command]
pub async fn reset_library_folder(
    state: State<'_, LibraryState>,
    recovery: State<'_, RecoveryState>,
    copy_existing: Option<bool>,
) -> Result<LibraryInfo, AppError> {
    let (info, report) = {
        let mut rt = lock_library(&state)?;
        let result = rt.reset_to_default(copy_existing.unwrap_or(false))?;
        let _ = crate::ai::memory::ensure_dir(&rt.paths.ai_memory_dir);
        let _ = crate::flowcharts::store::ensure_dir(&rt.paths.flowcharts_dir);
        let _ = crate::templates::store::ensure_dir(&rt.paths.templates_dir);
        result
    };
    if let Ok(mut guard) = recovery.0.lock() {
        *guard = report;
    }
    Ok(info)
}

#[tauri::command]
pub async fn open_library_folder(state: State<'_, LibraryState>) -> Result<(), AppError> {
    let root = {
        let rt = lock_library(&state)?;
        rt.paths.root.clone()
    };
    open_folder_in_file_manager(&root)
}
