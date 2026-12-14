//! 资料库 Tauri 命令层：薄参数校验与锁转发。

use std::path::PathBuf;

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::notes::model::NoteSummary;
use crate::resources::model::{
    AddResourceFromPathInput, AddResourceInput, AddWebResourceInput, ResourceCategory,
    ResourceItem, ResourcePreview, UpdateResourceInput, UpdateWebResourceInput,
};
use crate::resources::preview_server::ResourcePreviewServerState;
use crate::resources::service;
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("数据库连接不可用（锁已被污染）".to_string()))
}

#[tauri::command]
pub async fn add_resource(
    library: State<'_, LibraryState>,
    input: AddResourceInput,
) -> Result<ResourceItem, AppError> {
    let mut rt = lock_library(&library)?;
    let resources_dir = rt.paths.resources_dir.clone();
    service::add_resource(&mut rt.conn, &resources_dir, input)
}

#[tauri::command]
pub async fn add_resource_from_path(
    library: State<'_, LibraryState>,
    input: AddResourceFromPathInput,
) -> Result<ResourceItem, AppError> {
    let raw_path = input.path.trim().to_string();
    if raw_path.is_empty() {
        return Err(AppError::InvalidInput("文件路径不能为空".to_string()));
    }
    if input.link {
        let mut rt = lock_library(&library)?;
        return service::add_linked_resource(&mut rt.conn, &PathBuf::from(&raw_path), &input);
    }
    let resources_dir = {
        let rt = lock_library(&library)?;
        rt.paths.resources_dir.clone()
    };
    let prepared = tauri::async_runtime::spawn_blocking(move || {
        service::prepare_resource_file_from_path(
            &resources_dir,
            &PathBuf::from(raw_path),
            input.name.as_deref(),
            None,
            input.description.as_deref(),
            &input.tags,
        )
    })
    .await
    .map_err(|err| AppError::Storage(format!("文件复制任务异常: {err}")))??;

    let mut rt = lock_library(&library)?;
    service::commit_prepared_resource(&mut rt.conn, prepared)
}

#[tauri::command]
pub async fn pick_resource_files() -> Result<Vec<String>, AppError> {
    tauri::async_runtime::spawn_blocking(service::pick_resource_files_dialog)
        .await
        .map_err(|err| AppError::Storage(format!("文件选择任务异常: {err}")))?
}

#[tauri::command]
pub async fn list_resources(
    library: State<'_, LibraryState>,
    category: Option<ResourceCategory>,
) -> Result<Vec<ResourceItem>, AppError> {
    let rt = lock_library(&library)?;
    service::list_resources(&rt.conn, category)
}

#[tauri::command]
pub async fn update_resource(
    library: State<'_, LibraryState>,
    input: UpdateResourceInput,
) -> Result<ResourceItem, AppError> {
    let mut rt = lock_library(&library)?;
    service::update_resource(&mut rt.conn, input)
}

/// 新增网页收藏：写 `<id>.web` 载体文件 + DB 行（载体文件参与同步）。
#[tauri::command]
pub async fn add_web_resource(
    library: State<'_, LibraryState>,
    input: AddWebResourceInput,
) -> Result<ResourceItem, AppError> {
    let mut rt = lock_library(&library)?;
    let resources_dir = rt.paths.resources_dir.clone();
    service::add_web_resource(&mut rt.conn, &resources_dir, input)
}

/// 更新网页收藏的标题、网址、备注与标签（原子重写载体文件）。
#[tauri::command]
pub async fn update_web_resource(
    library: State<'_, LibraryState>,
    input: UpdateWebResourceInput,
) -> Result<ResourceItem, AppError> {
    let mut rt = lock_library(&library)?;
    let resources_dir = rt.paths.resources_dir.clone();
    service::update_web_resource(&mut rt.conn, &resources_dir, input)
}

#[tauri::command]
pub async fn delete_resource(library: State<'_, LibraryState>, id: String) -> Result<(), AppError> {
    let mut rt = lock_library(&library)?;
    let resources_dir = rt.paths.resources_dir.clone();
    service::delete_resource(&mut rt.conn, &resources_dir, &id)
}

#[tauri::command]
pub async fn resource_reference_counts(
    library: State<'_, LibraryState>,
) -> Result<std::collections::HashMap<String, i64>, AppError> {
    let rt = lock_library(&library)?;
    service::resource_reference_counts(&rt.conn)
}

#[tauri::command]
pub async fn delete_unreferenced_resource(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<(), AppError> {
    let mut rt = lock_library(&library)?;
    let resources_dir = rt.paths.resources_dir.clone();
    service::delete_unreferenced_resource(&mut rt.conn, &resources_dir, &id)
}

#[tauri::command]
pub async fn read_resource_preview(
    library: State<'_, LibraryState>,
    preview_server: State<'_, ResourcePreviewServerState>,
    id: String,
) -> Result<ResourcePreview, AppError> {
    let preview_url = preview_server.url_for_resource(&id);
    let rt = lock_library(&library)?;
    service::read_resource_preview_with_url(&rt.conn, &rt.paths.resources_dir, &id, preview_url)
}

#[tauri::command]
pub async fn open_resource(library: State<'_, LibraryState>, id: String) -> Result<(), AppError> {
    let rt = lock_library(&library)?;
    service::open_resource(&rt.conn, &rt.paths.resources_dir, &id)
}

#[tauri::command]
pub async fn reveal_resource(library: State<'_, LibraryState>, id: String) -> Result<(), AppError> {
    let rt = lock_library(&library)?;
    service::reveal_resource(&rt.conn, &rt.paths.resources_dir, &id)
}

#[tauri::command]
pub async fn list_resource_backlinks(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<Vec<NoteSummary>, AppError> {
    let rt = lock_library(&library)?;
    service::list_resource_backlinks(&rt.conn, &id)
}

/// 自动识别网页标题：先校验 URL（违规 InvalidInput），网络/解析失败静默返回 None。
#[tauri::command]
pub async fn fetch_web_page_title(url: String) -> Result<Option<String>, AppError> {
    service::fetch_web_page_title(url).await
}

/// 使用系统默认程序打开外部链接。
#[tauri::command]
pub async fn open_external_link(url: String) -> Result<(), AppError> {
    let parsed = reqwest::Url::parse(&url)
        .map_err(|_| AppError::InvalidInput("链接地址无效".to_string()))?;
    if matches!(parsed.scheme(), "javascript" | "data" | "vbscript" | "file") {
        return Err(AppError::InvalidInput("不支持此链接协议".to_string()));
    }
    #[cfg(target_os = "windows")]
    std::process::Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(parsed.as_str())
        .spawn()?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(parsed.as_str())
        .spawn()?;
    #[cfg(all(unix, not(target_os = "macos")))]
    std::process::Command::new("xdg-open")
        .arg(parsed.as_str())
        .spawn()?;
    Ok(())
}
