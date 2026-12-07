//! 日记 Tauri 命令层：薄锁转发，业务全部下沉 `diary::store`（design.md §2.4）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `diary_list` → `[{ entryDate, updatedAt }]`（updatedAt = mtime Unix 毫秒）
//! - `diary_get` → 入参 `{ entryDate }`，返回
//!   `{ entryDate, exists, content, updatedAt }`；日期不存在时
//!   `exists: false` + 空 content（不报错）
//! - `diary_save` → 入参 `{ input: { entryDate, content } }`：
//!   同日覆盖（一天一篇）→ 返回 `{ entryDate, updatedAt }`
//! - `diary_delete` → 入参 `{ entryDate }` → 返回 `{ deleted }`
//!   （文件不存在时 `false`，幂等）
//! - `diary_templates_list` → `[{ name, content, updatedAt }]`
//! - `diary_templates_save` → 入参 `{ input: { name, content } }`：
//!   名字清洗（非法字符过滤、空名兜底）+ 重名自动 `-2` → 返回最终 DiaryTemplate
//! - `diary_templates_rename` → 入参 `{ name, newName }`（冲突自动 `-2`，
//!   源不存在 → InvalidInput）→ 返回最终 DiaryTemplate
//! - `diary_templates_delete` → 入参 `{ name }` → 返回 `{ deleted }`（幂等）
//!
//! 日期校验（`parse_entry_date`）在锁内任何路径构造之前执行：
//! `2026-13-40` / `abc` / `../escape` 一律 `InvalidInput`，无越界文件写。

use tauri::State;

use crate::diary::store::{
    self, parse_entry_date, DeleteResult, DiaryEntry, DiaryEntryMeta, DiaryTemplate,
    SaveDiaryInput, SaveDiaryTemplateInput,
};
use crate::error::{AppError, AppResult};
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 全量日记列表（按日期升序；正文不返回，内容走 `diary_get`）。
#[tauri::command]
pub async fn diary_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<DiaryEntryMeta>, AppError> {
    let rt = lock_library(&library)?;
    store::list_entries(&rt.paths.diary_dir)
}

/// 读取单篇日记：日期不存在 → `exists: false` + 空 content（不报错）。
#[tauri::command]
pub async fn diary_get(
    library: State<'_, LibraryState>,
    entry_date: String,
) -> Result<DiaryEntry, AppError> {
    let date = parse_entry_date(&entry_date)?;
    let rt = lock_library(&library)?;
    store::get_entry(&rt.paths.diary_dir, date)
}

/// 保存日记（同日覆盖，一天一篇）。返回条目元信息。
#[tauri::command]
pub async fn diary_save(
    library: State<'_, LibraryState>,
    input: SaveDiaryInput,
) -> Result<DiaryEntryMeta, AppError> {
    let date = parse_entry_date(&input.entry_date)?;
    let rt = lock_library(&library)?;
    store::save_entry(&rt.paths.diary_dir, date, &input.content)
}

/// 删除日记；文件不存在返回 `deleted: false`（幂等）。
#[tauri::command]
pub async fn diary_delete(
    library: State<'_, LibraryState>,
    entry_date: String,
) -> Result<DeleteResult, AppError> {
    let date = parse_entry_date(&entry_date)?;
    let rt = lock_library(&library)?;
    let deleted = store::delete_entry(&rt.paths.diary_dir, date)?;
    Ok(DeleteResult { deleted })
}

/// 全部日记模板（按名称排序）。
#[tauri::command]
pub async fn diary_templates_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<DiaryTemplate>, AppError> {
    let rt = lock_library(&library)?;
    store::list_templates(&rt.paths.diary_dir)
}

/// 保存日记模板：名字清洗 + 重名自动 `-2`，返回最终模板（含落盘名）。
#[tauri::command]
pub async fn diary_templates_save(
    library: State<'_, LibraryState>,
    input: SaveDiaryTemplateInput,
) -> Result<DiaryTemplate, AppError> {
    let rt = lock_library(&library)?;
    store::save_template(&rt.paths.diary_dir, &input.name, &input.content)
}

/// 重命名日记模板：冲突自动 `-2`，源不存在 → InvalidInput。
#[tauri::command]
pub async fn diary_templates_rename(
    library: State<'_, LibraryState>,
    name: String,
    new_name: String,
) -> Result<DiaryTemplate, AppError> {
    let rt = lock_library(&library)?;
    store::rename_template(&rt.paths.diary_dir, &name, &new_name)
}

/// 删除日记模板；文件不存在返回 `deleted: false`（幂等）。
#[tauri::command]
pub async fn diary_templates_delete(
    library: State<'_, LibraryState>,
    name: String,
) -> Result<DeleteResult, AppError> {
    let rt = lock_library(&library)?;
    let deleted = store::delete_template(&rt.paths.diary_dir, &name)?;
    Ok(DeleteResult { deleted })
}
