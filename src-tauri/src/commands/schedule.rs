//! 管道定时调度 Tauri 命令层（任务 12-07 design §7）：薄校验与锁转发，
//! 业务下沉 `jobs::store`；调度引擎处置在 `jobs::engine`（后台线程）。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `schedules_list` → `Vec<TriggerSchedule>`（enabled 优先、created_at 升序）
//! - `schedule_save` → 入参 `{ input: SaveScheduleInput }`（upsert：id 空 = 新建；
//!   time_of_day 格式 / weekly weekday / pipeline_id 存在性校验失败 → `INVALID_INPUT`）
//! - `schedule_delete` → 入参 `{ id }` → `{ deleted }`（幂等；触发历史保留）
//! - `trigger_runs_list` → 入参 `{ scheduleId?, limit? }`（默认 50，createdAt 倒序）

use tauri::State;

use crate::error::{AppError, AppResult};
use crate::jobs::model::{
    DeleteResult, SaveScheduleInput, TriggerRunRecord, TriggerSchedule,
};
use crate::jobs::store as schedule_store;
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 全量调度列表（enabled 优先、created_at 升序）。
#[tauri::command]
pub async fn schedules_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<TriggerSchedule>, AppError> {
    let rt = lock_library(&library)?;
    schedule_store::list_schedules(&rt.conn)
}

/// 保存调度（upsert）：id 空 = 新建（自动 uuid）；有值 = 更新（保留
/// last_slot / created_at）。校验：name 非空、time_of_day `HH:MM`、
/// trigger_kind daily/weekly、weekly 必带 weekday 0–6、daily weekday 必须
/// 为空、pipeline_id 必须存在。返回最终定义。
#[tauri::command]
pub async fn schedule_save(
    library: State<'_, LibraryState>,
    input: SaveScheduleInput,
) -> Result<TriggerSchedule, AppError> {
    let mut rt = lock_library(&library)?;
    schedule_store::save_schedule(&mut rt.conn, &input)
}

/// 删除调度；不存在返回 `deleted: false`（幂等）。触发历史不级联删除
/// （schedule_id 无外键，历史仍列）。
#[tauri::command]
pub async fn schedule_delete(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<DeleteResult, AppError> {
    let mut rt = lock_library(&library)?;
    let deleted = schedule_store::delete_schedule(&mut rt.conn, &id)?;
    Ok(DeleteResult { deleted })
}

/// 触发历史（createdAt 倒序）：`schedule_id` 过滤可选，`limit` 默认 50。
#[tauri::command]
pub async fn trigger_runs_list(
    library: State<'_, LibraryState>,
    schedule_id: Option<String>,
    limit: Option<u32>,
) -> Result<Vec<TriggerRunRecord>, AppError> {
    let rt = lock_library(&library)?;
    let limit = limit.unwrap_or(schedule_store::DEFAULT_TRIGGER_RUNS_LIMIT).max(1);
    schedule_store::list_trigger_runs(
        &rt.conn,
        schedule_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        limit,
    )
}
