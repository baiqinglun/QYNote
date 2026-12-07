//! 待办 Tauri 命令层：薄锁转发，业务全部下沉 `todos::store`（design.md §2.4）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `todos_list` → 全量待办列表（date 升序（null 最后）→ createdAt 升序）
//! - `todos_upsert` → 入参 `{ input: { id?, title, done, type, date? } }`：
//!   `id` 缺省/空白 = 新建（后端分配 UUID 与毫秒时间戳）；否则按 id 更新
//!   （不存在 → `INVALID_INPUT`「todo not found」）→ 返回排序后全量列表，
//!   前端一次 setState
//! - `todos_delete` → 入参 `{ id }` → 返回 `{ deleted }`（不存在 `false`，幂等）
//!
//! 入参校验（title/date/id）在 store 层先于任何文件读写执行（AC6）。

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::storage::library::{LibraryRuntime, LibraryState};
use crate::todos::store::{self, DeleteResult, TodoItem, UpsertTodoInput};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 全量待办列表（date 升序（null 最后）→ createdAt 升序）。
#[tauri::command]
pub async fn todos_list(library: State<'_, LibraryState>) -> Result<Vec<TodoItem>, AppError> {
    let rt = lock_library(&library)?;
    store::list(&rt.paths.todos_dir)
}

/// 新建或更新待办，返回排序后的全量列表。
#[tauri::command]
pub async fn todos_upsert(
    library: State<'_, LibraryState>,
    input: UpsertTodoInput,
) -> Result<Vec<TodoItem>, AppError> {
    let rt = lock_library(&library)?;
    store::upsert(&rt.paths.todos_dir, input)
}

/// 删除待办；不存在返回 `deleted: false`（幂等）。
#[tauri::command]
pub async fn todos_delete(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<DeleteResult, AppError> {
    let rt = lock_library(&library)?;
    let deleted = store::delete(&rt.paths.todos_dir, &id)?;
    Ok(DeleteResult { deleted })
}
