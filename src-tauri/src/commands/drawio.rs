//! DrawIO 图 Tauri 命令层：薄锁转发，业务全部下沉 `drawio::store`
//! （task design.md §1；结构镜像 `commands/sketches.rs`，无 DB 副作用——
//! drawio 域无 tags/status，不写公用 tags 表，也不接 sync）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `drawio_list` → `[{ fileName: string, sizeBytes: number,
//!   updatedAt: string }]`（updatedAt 为 RFC 3339 UTC；按 updatedAt 降序，
//!   同刻按 fileName 升序；正文不返回，图数据走 `drawio_get`）
//! - `drawio_get` → 入参 `{ fileName }`，返回
//!   `{ fileName, exists, content, updatedAt }`；
//!   文件不存在时 `exists: false`、`content` 空串，**不报错**（照 diary 先例）
//! - `drawio_save` → 入参 `{ input: { fileName, title, content } }`：
//!   fileName 有值 = 原名覆盖（upsert，不去重），空 = 按 title 派生并自动
//!   `-2` 去重；title 仅作命名来源（drawio 文件无内部标题键，不回写）；
//!   content 为 mxfile XML 文本——空串按「空白图」处理（落最小合法 mxfile），
//!   非空必须通过 XML 良构校验（失败 `InvalidInput`，不落盘）
//!   → 返回 `{ fileName }`（最终文件名）
//! - `drawio_delete` → 入参 `{ fileName }` → 返回 `{ deleted }`
//!   （文件不存在时 `false`，幂等）
//! - `drawio_rename` → 入参 `{ fileName, title }`（title = 新图名，内容
//!   原样保留、不做 XML 校验；目标冲突自动 `-2`）→ 返回 `{ fileName }`
//! - `drawio_meta_save` → 入参 `{ input: { fileName, tags?, status?,
//!   thumb? } }`（None 字段沿用伴随文件既有值；status ∈ draft/archived；
//!   thumb = dataURL）→ 返回 `{ fileName }`；主文件不存在 `InvalidInput`。
//!   `drawio_list` 列表项由此扩展 tags/status/thumb（thumb 超限或缺省省略）

use tauri::State;

use crate::drawio::store::{
    self, DeleteResult, DrawioFile, DrawioMeta, SaveDrawioInput, SaveDrawioMetaInput,
    WriteResult,
};
use crate::error::{AppError, AppResult};
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 全量图列表（按 updatedAt 降序；正文不返回，图数据走 `drawio_get`）。
#[tauri::command]
pub async fn drawio_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<DrawioMeta>, AppError> {
    let rt = lock_library(&library)?;
    store::list_drawios(&rt.paths.drawio_dir)
}

/// 读取单张图：返回文件原始 XML 全文；不存在返回 `exists: false`（不报错）。
#[tauri::command]
pub async fn drawio_get(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<DrawioFile, AppError> {
    let rt = lock_library(&library)?;
    store::get_drawio(&rt.paths.drawio_dir, &file_name)
}

/// 保存图（upsert）：fileName 有值覆盖、空则按 title 派生并自动去重；
/// content 空串落空白图、非空必须 XML 良构。返回最终文件名。
#[tauri::command]
pub async fn drawio_save(
    library: State<'_, LibraryState>,
    input: SaveDrawioInput,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    store::save_drawio(&rt.paths.drawio_dir, &input)
}

/// 删除图；文件不存在返回 `deleted: false`（幂等）。
#[tauri::command]
pub async fn drawio_delete(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<DeleteResult, AppError> {
    let rt = lock_library(&library)?;
    store::delete_drawio(&rt.paths.drawio_dir, &file_name)
}

/// 重命名图（title = 新图名，内容原样保留；目标冲突自动 `-2`）。
/// 返回最终文件名。
#[tauri::command]
pub async fn drawio_rename(
    library: State<'_, LibraryState>,
    file_name: String,
    title: String,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    store::rename_drawio(&rt.paths.drawio_dir, &file_name, &title)
}

/// 保存伴随元数据（合并语义：None 沿用既有值）。返回最终文件名。
#[tauri::command]
pub async fn drawio_meta_save(
    library: State<'_, LibraryState>,
    input: SaveDrawioMetaInput,
) -> Result<WriteResult, AppError> {
    let rt = lock_library(&library)?;
    store::save_drawio_meta(&rt.paths.drawio_dir, &input)
}
