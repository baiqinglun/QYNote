//! 流程图 Tauri 命令层：薄锁转发，业务全部下沉 `flowcharts::store`（design.md §2）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `flowcharts_list` → `[{ fileName, title }]`（轻量列表，正文不返回）
//! - `flowcharts_get` → 入参 `{ fileName }`，返回 `{ fileName, title, markdown }`
//!   （markdown 为文件原始全文、含 frontmatter；树解析在前端做）
//! - `flowcharts_save` → 入参 `{ input: { fileName, title, markdown } }`：
//!   fileName 有值 = 原名覆盖（upsert），空 = 按 title 派生并自动 `-2` 去重；
//!   title 变化重写 frontmatter → 返回 `{ fileName }`（最终文件名）
//! - `flowcharts_create` → 入参 `{ title }`，新建仅含 frontmatter 的空文档
//!   → 返回 `{ fileName }`
//! - `flowcharts_delete` → 入参 `{ fileName }` → 返回 `{ deleted }`
//!   （文件不存在时 `false`，幂等）
//! - `flowcharts_rename` → 入参 `{ fileName, title }`（新标题，正文不动）
//!   → 返回 `{ fileName }`（冲突自动 `-2` 后的最终文件名）

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::flowcharts::store::{
    self, DeleteResult, FlowchartDoc, FlowchartDocMeta, SaveFlowchartInput, WriteResult,
};
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 全量文档列表（按文件名排序；正文不返回，预览走 `flowcharts_get`）。
#[tauri::command]
pub async fn flowcharts_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<FlowchartDocMeta>, AppError> {
    let rt = lock_library(&library)?;
    store::list_docs(&rt.paths.flowcharts_dir)
}

/// 读取单篇文档：返回文件原始全文（含 frontmatter），树解析在前端做。
#[tauri::command]
pub async fn flowcharts_get(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<FlowchartDoc, AppError> {
    let rt = lock_library(&library)?;
    store::get_doc(&rt.paths.flowcharts_dir, &file_name)
}

/// 保存文档（upsert）：fileName 有值覆盖、空则按 title 派生并自动去重；
/// title 变化重写 frontmatter。返回最终文件名。
#[tauri::command]
pub async fn flowcharts_save(
    library: State<'_, LibraryState>,
    input: SaveFlowchartInput,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    let res = store::save_doc(&rt.paths.flowcharts_dir, &input)?;
    if let Ok(doc) = store::get_doc(&rt.paths.flowcharts_dir, &res.file_name) {
        for tag in &doc.tags {
            let _ = rt.conn.execute(
                "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
                rusqlite::params![tag],
            );
        }
    }
    Ok(res)
}

/// 新建文档（仅含 frontmatter 的空树），返回最终文件名。
#[tauri::command]
pub async fn flowcharts_create(
    library: State<'_, LibraryState>,
    title: String,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    store::create_doc(&rt.paths.flowcharts_dir, &title)
}

/// 删除文档；文件不存在返回 `deleted: false`（幂等）。
#[tauri::command]
pub async fn flowcharts_delete(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<DeleteResult, AppError> {
    let rt = lock_library(&library)?;
    store::delete_doc(&rt.paths.flowcharts_dir, &file_name)
}

/// 重命名文档（新标题写 frontmatter，正文不动；目标冲突自动 `-2`）。
/// 返回最终文件名。
#[tauri::command]
pub async fn flowcharts_rename(
    library: State<'_, LibraryState>,
    file_name: String,
    title: String,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    store::rename_doc(&rt.paths.flowcharts_dir, &file_name, &title)
}

/// 更新流程图标签与草稿/归档状态，并将新标签写入公用 `tags` 表。
#[tauri::command]
pub async fn flowcharts_update_meta(
    library: State<'_, LibraryState>,
    file_name: String,
    tags: Option<Vec<String>>,
    status: Option<String>,
) -> Result<FlowchartDocMeta, AppError> {
    let rt = lock_library(&library)?;
    let meta = store::update_doc_meta(&rt.paths.flowcharts_dir, &file_name, tags, status)?;
    for tag in &meta.tags {
        let _ = rt.conn.execute(
            "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
            rusqlite::params![tag],
        );
    }
    Ok(meta)
}
