//! Excalidraw 素材库 Tauri 命令层：薄转发 `excallibs::store` / `excallibs::catalog`
//! （design.md §7，PRD D8/D9）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase，冻结）：
//! - `excallibs_search` → 入参 `{ query }`，返回
//!   `{ items: [{ id, name, description, sourceUrl, tags }] }`
//!   （catalog 按 name/description/tags 大小写不敏感包含过滤；
//!   query 为空返回前 50 条；10 分钟内存 TTL 缓存，仅此命令联网拉 catalog）
//! - `excallibs_download` → 入参 `{ input: { url, name } }`，返回 `{ fileName }`
//!   （url 仅允许 http(s)；name sanitize + `-2` 去重；内容必须先通过
//!   excalidrawlib JSON 合法性校验才落盘；联网拉取库文件）
//! - `excallibs_list` → `[{ fileName, name, itemCount }]`
//!   （name 取库内 name 字段，缺省回退文件名 stem；损坏文件容错为
//!   stem + itemCount=0；首次调用惰性创建 `excalidraw-libs/` 目录，启动不建）
//! - `excallibs_delete` → 入参 `{ fileName }`，返回 `{ deleted }`
//!   （文件不存在时 `false`，幂等）
//!
//! v1 不接入 sync（D9：`excalidraw-libs/` 为第三方素材缓存，不入同步清单）。

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::excallibs::catalog::{self, CatalogCache, SearchResult};
use crate::excallibs::store::{
    self, DeleteLibResult, DownloadLibInput, DownloadLibResult, ExcallibListItem,
};
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 搜索官方素材市场 catalog（联网 + 10 分钟 TTL 缓存）。
#[tauri::command]
pub async fn excallibs_search(
    cache: State<'_, CatalogCache>,
    query: String,
) -> Result<SearchResult, AppError> {
    let items = catalog::search_catalog(&cache, &query).await?;
    Ok(SearchResult { items })
}

/// 下载素材库到 `excalidraw-libs/`：网络拉取不持库锁（守卫不可跨 await），
/// 内容先经 excalidrawlib 合法性校验再落盘。返回最终文件名。
#[tauri::command]
pub async fn excallibs_download(
    library: State<'_, LibraryState>,
    input: DownloadLibInput,
) -> Result<DownloadLibResult, AppError> {
    let dir = {
        let rt = lock_library(&library)?;
        store::libs_dir(&rt.paths.root)
    };
    let raw = catalog::fetch_library(&input.url).await?;
    store::download_lib(&dir, &input.name, &raw)
}

/// 已下载素材库列表（按文件名排序；损坏文件容错可见）。
#[tauri::command]
pub async fn excallibs_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<ExcallibListItem>, AppError> {
    let rt = lock_library(&library)?;
    store::list_libs(&store::libs_dir(&rt.paths.root))
}

/// 删除素材库；文件不存在返回 `deleted: false`（幂等）。
#[tauri::command]
pub async fn excallibs_delete(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<DeleteLibResult, AppError> {
    let rt = lock_library(&library)?;
    store::delete_lib(&store::libs_dir(&rt.paths.root), &file_name)
}

#[tauri::command]
pub async fn excallibs_get(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<String, AppError> {
    let rt = lock_library(&library)?;
    store::read_lib(&store::libs_dir(&rt.paths.root), &file_name)
}
