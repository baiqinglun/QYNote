//! 笔记模板 Tauri 命令层：薄锁转发，业务全部下沉 `templates::store`（design.md §2/§3）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `templates_list` → `[{ fileName, name, kind, tags, content }]`
//!   （按文件名排序；`fileName` 含 `.md` 扩展名，`content` 不含 frontmatter）
//! - `templates_upsert` → 入参 `{ input: { fileName, name, kind, tags, content } }`
//!   （与 `flowcharts_save` 同款嵌套 input）：fileName 空 = 新建（按 name 派生
//!   并自动 `-2` 去重）；有值 = 更新该文件，name 与现名不同 = 改名（写新文件
//!   + 删旧文件，新名冲突自动 `-2`）→ 返回最终 `NoteTemplate`
//! - `templates_delete` → 入参 `{ fileName }` → 返回 `{ deleted }`
//!   （文件不存在时 `false`，幂等）

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::storage::library::{LibraryRuntime, LibraryState};
use crate::templates::store::{self, DeleteResult, NoteTemplate, TemplateUpsertInput};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 全量模板列表（按文件名排序；宽松解析，坏 frontmatter 按默认值返回）。
#[tauri::command]
pub async fn templates_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<NoteTemplate>, AppError> {
    let rt = lock_library(&library)?;
    store::list_templates(&rt.paths.templates_dir)
}

/// 保存模板（upsert）：fileName 空则按 name 派生新建并自动去重；
/// name 变化即改名（写新 + 删旧，冲突自动 `-2`）。返回最终模板。
#[tauri::command]
pub async fn templates_upsert(
    library: State<'_, LibraryState>,
    input: TemplateUpsertInput,
) -> Result<NoteTemplate, AppError> {
    let rt = lock_library(&library)?;
    store::upsert_template(&rt.paths.templates_dir, &input)
}

/// 删除模板；文件不存在返回 `deleted: false`（幂等）。
#[tauri::command]
pub async fn templates_delete(
    library: State<'_, LibraryState>,
    file_name: String,
) -> Result<DeleteResult, AppError> {
    let rt = lock_library(&library)?;
    store::delete_template(&rt.paths.templates_dir, &file_name)
}
