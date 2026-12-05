//! 手绘白板 Tauri 命令层：薄锁转发，业务全部下沉 `sketches::store`（design.md §2）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `sketches_list` → `[{ fileName, title, tags, status, createdAt, updatedAt }]`
//!   （轻量列表，元数据来自文件 JSON 扩展键；正文不返回）
//! - `sketches_get` → 入参 `{ fileName }`，返回
//!   `{ fileName, title, tags, status, content }`
//!   （content 为文件原始 JSON 全文；场景解析在前端 `restore` 做）
//! - `sketches_save` → 入参 `{ input: { fileName, title, content, tags?, status? } }`：
//!   fileName 有值 = 原名覆盖（upsert），空 = 按 title 派生并自动 `-2` 去重；
//!   title 变化回写 JSON 扩展键 → 返回 `{ fileName }`（最终文件名）
//! - `sketches_create` → 入参 `{ title }`，新建最小合法场景 JSON
//!   → 返回 `{ fileName }`
//! - `sketches_delete` → 入参 `{ fileName }` → 返回 `{ deleted }`
//!   （文件不存在时 `false`，幂等）
//! - `sketches_rename` → 入参 `{ fileName, title }`（新标题，场景内容不动；
//!   改文件名 + 回写 title 键；冲突自动 `-2`）→ 返回 `{ fileName }`
//! - `sketches_update_meta` → 入参 `{ fileName, tags?, status? }` → 返回
//!   `SketchListItem`（同 `sketches_list` 元素）；新标签并入公用 `tags` 表

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::sketches::store::{
    self, DeleteResult, SaveSketchInput, SketchDoc, SketchDocMeta, WriteResult,
};
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 全量文档列表（按文件名排序；正文不返回，场景数据走 `sketches_get`）。
#[tauri::command]
pub async fn sketches_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<SketchDocMeta>, AppError> {
    let rt = lock_library(&library)?;
    store::list_docs(&rt.paths.sketches_dir)
}

/// 读取单篇文档：返回文件原始 JSON 全文（含扩展键），场景解析在前端做。
#[tauri::command]
pub async fn sketches_get(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<SketchDoc, AppError> {
    let rt = lock_library(&library)?;
    store::get_doc(&rt.paths.sketches_dir, &file_name)
}

/// 保存文档（upsert）：fileName 有值覆盖、空则按 title 派生并自动去重；
/// title 变化回写 JSON 扩展键。返回最终文件名。
#[tauri::command]
pub async fn sketches_save(
    library: State<'_, LibraryState>,
    input: SaveSketchInput,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    let res = store::save_doc(&rt.paths.sketches_dir, &input)?;
    if let Ok(doc) = store::get_doc(&rt.paths.sketches_dir, &res.file_name) {
        for tag in &doc.tags {
            let _ = rt.conn.execute(
                "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
                rusqlite::params![tag],
            );
        }
    }
    Ok(res)
}

/// 新建文档（最小合法空场景 JSON），返回最终文件名。
#[tauri::command]
pub async fn sketches_create(
    library: State<'_, LibraryState>,
    title: String,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    store::create_doc(&rt.paths.sketches_dir, &title)
}

/// 删除文档；文件不存在返回 `deleted: false`（幂等）。
#[tauri::command]
pub async fn sketches_delete(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<DeleteResult, AppError> {
    let rt = lock_library(&library)?;
    store::delete_doc(&rt.paths.sketches_dir, &file_name)
}

/// 重命名文档（新标题写 JSON 扩展键，场景内容不动；目标冲突自动 `-2`）。
/// 返回最终文件名。
#[tauri::command]
pub async fn sketches_rename(
    library: State<'_, LibraryState>,
    file_name: String,
    title: String,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    store::rename_doc(&rt.paths.sketches_dir, &file_name, &title)
}

/// 更新手绘标签与草稿/归档状态，并将新标签写入公用 `tags` 表。
#[tauri::command]
pub async fn sketches_update_meta(
    library: State<'_, LibraryState>,
    file_name: String,
    tags: Option<Vec<String>>,
    status: Option<String>,
) -> Result<SketchDocMeta, AppError> {
    let rt = lock_library(&library)?;
    let meta = store::update_doc_meta(&rt.paths.sketches_dir, &file_name, tags, status)?;
    for tag in &meta.tags {
        let _ = rt.conn.execute(
            "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
            rusqlite::params![tag],
        );
    }
    Ok(meta)
}
