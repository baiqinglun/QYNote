//! 画布 Tauri 命令层：薄锁转发，业务逻辑全部下沉 `canvas::service`（design.md §4）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase；多画布 D6）：
//! - `canvas_list` → `CanvasEntity[]`（按 createdAt 升序，默认画布恒第一）
//! - `canvas_create` → 入参 `{ name }`，重名自动 `-2` 后缀 → 返回 `CanvasEntity`
//! - `canvas_rename` → 入参 `{ id, name }`（目标名冲突自动 `-2`；不存在 → InvalidInput）
//!   → 返回 `CanvasEntity`
//! - `canvas_delete` → 入参 `{ id }`（末张拒绝；项与笔画随外键 CASCADE 一并删除）
//!   → 返回 `{ deleted: true }`（删除结果形态与其他删除命令一致）
//! - `canvas_get` → 入参 `{ canvasId? }`（缺省 = 第一张画布，兼容前端过渡期；
//!   空画布返回空数组）→ `CanvasItem[]`
//! - `canvas_create_item` → 入参 `{ canvasId?, input: CreateItemInput }` → 返回 `CanvasItem`
//! - `canvas_upsert_items` → 入参 `{ canvasId?, items: UpsertItemPatch[] }`
//!   （补丁目标 / 成员组不属于该画布 → InvalidInput）→ 返回保存后的 `CanvasItem[]`
//! - `canvas_delete_items` → 入参 `{ canvasId?, ids: string[] }`（跨画布 id 静默跳过）
//!   → 返回 `{ deleted: number }`
//!
//! 白板手绘层（迁移 v8 `canvas_strokes`，PRD R1 / design.md §4）三命令：
//! - `canvas_strokes_get` → 入参 `{ canvasId? }`（缺省 = 第一张画布）
//!   → `CanvasStroke[]`（z 升序）
//! - `canvas_save_strokes` → 入参 `{ canvasId?, strokes: StrokePatch[] }`
//!   （批量 upsert 三态补丁；补丁目标不属于该画布 / kind 与数据错配 → InvalidInput）
//!   → 返回保存后的 `CanvasStroke[]`
//! - `canvas_delete_strokes` → 入参 `{ canvasId?, ids: string[] }`（跨画布 id 静默跳过）
//!   → 返回 `{ deleted: number }`

use tauri::State;

use crate::canvas::service::{
    self, CanvasEntity, CanvasItem, CanvasStroke, CreateItemInput, DeleteItemsResult, StrokePatch,
    UpsertItemPatch,
};
use crate::error::{AppError, AppResult};
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("数据库连接不可用（锁已被污染）".to_string()))
}

/// 全部画布实体（按 createdAt 升序）。
#[tauri::command]
pub async fn canvas_list(library: State<'_, LibraryState>) -> Result<Vec<CanvasEntity>, AppError> {
    let rt = lock_library(&library)?;
    service::list_canvases(&rt.conn)
}

/// 新建画布（重名自动 `-2` 后缀），返回完整实体。
#[tauri::command]
pub async fn canvas_create(
    library: State<'_, LibraryState>,
    name: String,
) -> Result<CanvasEntity, AppError> {
    let rt = lock_library(&library)?;
    service::create_canvas(&rt.conn, &name)
}

/// 重命名画布（目标名冲突自动 `-2`；不存在 → InvalidInput），返回改名后的实体。
#[tauri::command]
pub async fn canvas_rename(
    library: State<'_, LibraryState>,
    id: String,
    name: String,
) -> Result<CanvasEntity, AppError> {
    let rt = lock_library(&library)?;
    service::rename_canvas(&rt.conn, &id, &name)
}

/// 更新画布标签与草稿/归档状态。
#[tauri::command]
pub async fn canvas_update_meta(
    library: State<'_, LibraryState>,
    id: String,
    tags: Option<Vec<String>>,
    status: Option<String>,
) -> Result<CanvasEntity, AppError> {
    let rt = lock_library(&library)?;
    service::update_canvas_meta(&rt.conn, &id, tags, status)
}

/// 删除画布（末张拒绝；画布项随外键 CASCADE 一并删除）。返回 `{ deleted }`。
#[tauri::command]
pub async fn canvas_delete(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<service::DeleteCanvasResult, AppError> {
    let rt = lock_library(&library)?;
    service::delete_canvas(&rt.conn, &id)
}

/// 指定画布的全量画布项（含 join 出的同源渲染数据）。
/// `canvasId` 缺省取第一张画布（兼容前端多画布改造完成前的过渡期）。
#[tauri::command]
pub async fn canvas_get(
    library: State<'_, LibraryState>,
    canvas_id: Option<String>,
) -> Result<Vec<CanvasItem>, AppError> {
    let rt = lock_library(&library)?;
    let canvas_id = service::resolve_canvas_id(&rt.conn, canvas_id.as_deref())?;
    service::get_items(&rt.conn, &canvas_id, &rt.paths.notes_dir)
}

/// 创建画布项（笔记引用 / 组框），返回带渲染数据的完整项。
/// `canvasId` 缺省取第一张画布。
#[tauri::command]
pub async fn canvas_create_item(
    library: State<'_, LibraryState>,
    canvas_id: Option<String>,
    input: CreateItemInput,
) -> Result<CanvasItem, AppError> {
    let rt = lock_library(&library)?;
    let canvas_id = service::resolve_canvas_id(&rt.conn, canvas_id.as_deref())?;
    service::create_item(&rt.conn, &canvas_id, &rt.paths.notes_dir, input)
}

/// 批量保存位置 / 尺寸 / z / 成员 / 组标题颜色（防抖 800ms 的批量提交点），
/// 事务内执行，返回保存后的全量画布项。
/// 补丁目标不属于该画布 → InvalidInput；`canvasId` 缺省取第一张画布。
#[tauri::command]
pub async fn canvas_upsert_items(
    library: State<'_, LibraryState>,
    canvas_id: Option<String>,
    items: Vec<UpsertItemPatch>,
) -> Result<Vec<CanvasItem>, AppError> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    let canvas_id = service::resolve_canvas_id(&rt.conn, canvas_id.as_deref())?;
    service::upsert_items(&mut rt.conn, &canvas_id, &items, &notes_dir)
}

/// 批量删除画布项（组删除 → 成员 parent 置 NULL；失效项清理走同一命令；
/// 跨画布 id 静默跳过）。`canvasId` 缺省取第一张画布。
#[tauri::command]
pub async fn canvas_delete_items(
    library: State<'_, LibraryState>,
    canvas_id: Option<String>,
    ids: Vec<String>,
) -> Result<DeleteItemsResult, AppError> {
    let mut rt = lock_library(&library)?;
    let canvas_id = service::resolve_canvas_id(&rt.conn, canvas_id.as_deref())?;
    service::delete_items(&mut rt.conn, &canvas_id, &ids)
}

/// 指定画布的全量手绘笔画（白板手绘层，迁移 v8）：按 z 升序返回。
/// `canvasId` 缺省取第一张画布。
#[tauri::command]
pub async fn canvas_strokes_get(
    library: State<'_, LibraryState>,
    canvas_id: Option<String>,
) -> Result<Vec<CanvasStroke>, AppError> {
    let rt = lock_library(&library)?;
    let canvas_id = service::resolve_canvas_id(&rt.conn, canvas_id.as_deref())?;
    service::get_strokes(&rt.conn, &canvas_id)
}

/// 批量保存手绘笔画（防抖 800ms 的批量提交点，design.md §4）：事务 upsert，
/// 新 id 插入（kind 必带）、已有 id 合并更新（严格三态补丁：缺省 = 不变，
/// null = 清空，有值 = 设值）；kind 与数据错配 → InvalidInput。
/// 返回保存后的全量笔画。`canvasId` 缺省取第一张画布。
#[tauri::command]
pub async fn canvas_save_strokes(
    library: State<'_, LibraryState>,
    canvas_id: Option<String>,
    strokes: Vec<StrokePatch>,
) -> Result<Vec<CanvasStroke>, AppError> {
    let mut rt = lock_library(&library)?;
    let canvas_id = service::resolve_canvas_id(&rt.conn, canvas_id.as_deref())?;
    service::save_strokes(&mut rt.conn, &canvas_id, &strokes)
}

/// 批量删除手绘笔画（跨画布 id 静默跳过，同 delete_items 语义）。
/// `canvasId` 缺省取第一张画布。
#[tauri::command]
pub async fn canvas_delete_strokes(
    library: State<'_, LibraryState>,
    canvas_id: Option<String>,
    ids: Vec<String>,
) -> Result<DeleteItemsResult, AppError> {
    let mut rt = lock_library(&library)?;
    let canvas_id = service::resolve_canvas_id(&rt.conn, canvas_id.as_deref())?;
    service::delete_strokes(&mut rt.conn, &canvas_id, &ids)
}
