//! 流程管道 Tauri 命令层：薄参数校验与锁转发，业务下沉 `pipeline::store` /
//! `pipeline::executor`。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `pipelines_list` → `[{ id, name, steps, updatedAt }]`（updatedAt 倒序）
//! - `pipeline_save` → 入参 `{ input: { id?, name, steps } }`（嵌套同
//!   `flowcharts_save`）：id 空 = 新建（自动 uuid，重名自动 `-2` 去重）；
//!   有值 = 更新该管道 → 返回最终 `PipelineDef`；步骤校验失败 / 空名 →
//!   `INVALID_INPUT`
//! - `pipeline_delete` → 入参 `{ id }` → 返回 `{ deleted }`（幂等；运行历史保留）
//! - `pipeline_run` → 入参 `{ pipelineId, filePaths, period? }`：校验管道与 AI
//!   配置（含 ai-template 步骤时）→ 后台执行（全局互斥，进行中 →
//!   `INVALID_INPUT`）→ 返回 `{ runId }`；进度经 `pipeline://progress` 事件推送，
//!   `pipeline_abort({ runId })` 在步骤边界停止运行。
//!   `period`（任务 12-07 §9.4）为管道含 collect-period 的时间窗模式：
//!   Some 时免文件选择（`filePaths` 允许为空），由时间窗组 `PeriodContext`
//!   注入执行器；None 时保持全部旧行为与校验不变
//! - `pipeline_runs_list` → 最近 20 条运行记录（createdAt 倒序）

use std::path::PathBuf;
use std::sync::Arc;

use tauri::{AppHandle, Manager, State};

use crate::ai::agent::AbortRegistry;
use crate::ai::model;
use crate::error::{AppError, AppResult};
use crate::jobs::model::{PeriodContext, PeriodSources};
use crate::pipeline::executor::{
    self, AppProgressSink, AppStepDeps, PipelineRunGuard, PipelineRunSpec, PipelineRunningGuard,
};
use crate::pipeline::model::{
    DeleteResult, PipelineDef, PipelineRunRecord, RunPeriodInput, RunStarted, SavePipelineInput,
    RUN_SOURCE_MANUAL,
};
use crate::pipeline::store;
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("项目库状态不可用（锁已被污染）".to_string()))
}

/// 全量管道列表（`updatedAt` 倒序，最近编辑在前）。
#[tauri::command]
pub async fn pipelines_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<PipelineDef>, AppError> {
    let rt = lock_library(&library)?;
    store::list_pipelines(&rt.conn)
}

/// 保存管道（upsert）：id 空新建、有值更新；重名自动 `-2` 去重；
/// 步骤校验（design.md §3.3）失败拒绝。返回最终定义。
#[tauri::command]
pub async fn pipeline_save(
    library: State<'_, LibraryState>,
    input: SavePipelineInput,
) -> Result<PipelineDef, AppError> {
    let mut rt = lock_library(&library)?;
    store::save_pipeline(&mut rt.conn, &input)
}

/// 删除管道；不存在返回 `deleted: false`（幂等）。运行历史不删（无外键）。
#[tauri::command]
pub async fn pipeline_delete(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<DeleteResult, AppError> {
    let mut rt = lock_library(&library)?;
    let deleted = store::delete_pipeline(&mut rt.conn, &id)?;
    Ok(DeleteResult { deleted })
}

/// 时间窗模式（period Some）组 `PeriodContext`（design §9.4）：手动运行不带
/// 调度语义——目标日 = 窗口末日（手动日报语义）、标题 None（合成作业名
/// 「时段内容」，避免误建周报标题）、来源照传、非补跑。
fn build_manual_period_context(period: &RunPeriodInput) -> AppResult<PeriodContext> {
    let start = period.window_start_date.trim();
    let end = period.window_end_date.trim();
    // 日期形状 + 真实日期校验（复用窗口换算的入参校验；换算结果由执行器自算）
    crate::jobs::model::local_window_utc_bounds(start, end)?;
    Ok(PeriodContext {
        window_start_date: start.to_string(),
        window_end_date: end.to_string(),
        diary_target_date: Some(end.to_string()),
        report_title: None,
        sources: PeriodSources {
            diary: period.sources.diary,
            todos: period.sources.todos,
            notes: period.sources.notes,
        },
        catch_up: false,
    })
}

/// 开始一次管道运行：校验管道与（含 ai-template 时）AI 配置 → 后台线程执行
/// （文件级并发 2）→ 命令立即返回 `{ runId }`。全局互斥：已有运行 → `INVALID_INPUT`。
///
/// `period` Some（design §9.4 时间窗模式）：免文件选择（`filePaths` 允许为空），
/// 由时间窗组 `PeriodContext` 注入（管道含 collect-period 时生效）；
/// None：保持旧行为（至少选择一个文件）。
#[tauri::command]
pub fn pipeline_run(
    app: AppHandle,
    library: State<'_, LibraryState>,
    abort_registry: State<'_, AbortRegistry>,
    run_guard: State<'_, PipelineRunGuard>,
    pipeline_id: String,
    file_paths: Vec<String>,
    period: Option<RunPeriodInput>,
) -> Result<RunStarted, AppError> {
    if pipeline_id.trim().is_empty() {
        return Err(AppError::InvalidInput("pipelineId 不能为空".to_string()));
    }
    let paths: Vec<PathBuf> = file_paths
        .into_iter()
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .collect();
    // 时间窗模式免文件选择；其余管道保持旧行为（至少一个文件）
    let period_context = match &period {
        Some(input) => Some(build_manual_period_context(input)?),
        None => {
            if paths.is_empty() {
                return Err(AppError::InvalidInput("请至少选择一个文件".to_string()));
            }
            None
        }
    };

    // 锁内加载管道 + 防御性步骤校验 + AI 配置校验（含 ai-template 步骤时）
    let pipeline = {
        let rt = lock_library(&library)?;
        let pipeline = store::get_pipeline(&rt.conn, &pipeline_id)?;
        store::validate_steps(&pipeline.steps).map_err(AppError::InvalidInput)?;
        if pipeline
            .steps
            .iter()
            .any(|s| matches!(s, crate::pipeline::model::PipelineStep::AiTemplate { .. }))
        {
            let config = model::load_ai_config(&rt.conn);
            config.validate()?;
        }
        pipeline
    };

    // 全局互斥（同时仅一个运行）
    let running: PipelineRunningGuard = executor::try_begin_run(&run_guard)?;

    let run_id = uuid::Uuid::new_v4().to_string();
    let abort_flag = abort_registry.register(&run_id);
    let spec = PipelineRunSpec {
        run_id: run_id.clone(),
        pipeline,
        file_paths: paths,
        job_context: None,
        period_context,
        source: RUN_SOURCE_MANUAL,
        schedule_id: None,
    };

    // 后台阻塞执行（pdf 解析 / LLM / 库写入均为阻塞 IO，独立线程不占运行时）
    let run_id_in_thread = run_id.clone();
    std::thread::spawn(move || {
        let deps = Arc::new(AppStepDeps::new(app.clone()));
        let sink = Arc::new(AppProgressSink::new(app.clone()));
        let registry = Arc::new(executor::ExecutorRegistry::default_registry());
        let outcome = executor::run_pipeline(deps, registry, spec, abort_flag, sink);
        app.state::<AbortRegistry>().unregister(&run_id_in_thread);
        drop(running);
        log::info!(
            "管道运行结束：status={} ok={}/{}",
            outcome.status,
            outcome.ok_files,
            outcome.total_files
        );
    });

    Ok(RunStarted { run_id })
}

/// 中止运行：置位中止标志，当前步骤跑完即停（run 状态 aborted）。
#[tauri::command]
pub fn pipeline_abort(abort_registry: State<'_, AbortRegistry>, run_id: String) -> AppResult<()> {
    if run_id.trim().is_empty() {
        return Err(AppError::InvalidInput("runId 不能为空".to_string()));
    }
    abort_registry.abort(&run_id);
    Ok(())
}

/// 最近 20 条运行记录（createdAt 倒序；含每文件结果摘要）。
#[tauri::command]
pub async fn pipeline_runs_list(
    library: State<'_, LibraryState>,
) -> Result<Vec<PipelineRunRecord>, AppError> {
    let rt = lock_library(&library)?;
    store::list_runs(&rt.conn, 20)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- 时间窗入参 → PeriodContext（design §9.4 手动语义）----
    #[test]
    fn manual_period_context_maps_window_and_defaults() {
        let input = RunPeriodInput {
            window_start_date: "2026-12-01".to_string(),
            window_end_date: "2026-12-06".to_string(),
            sources: crate::jobs::model::PeriodSources {
                diary: true,
                todos: false,
                notes: true,
            },
        };
        let ctx = build_manual_period_context(&input).unwrap();
        assert_eq!(ctx.window_start_date, "2026-12-01");
        assert_eq!(ctx.window_end_date, "2026-12-06");
        // 手动日报语义：目标日 = 窗口末日
        assert_eq!(ctx.diary_target_date.as_deref(), Some("2026-12-06"));
        // 手动运行不带调度语义：标题 None（合成作业名「时段内容」）、非补跑
        assert_eq!(ctx.report_title, None);
        assert!(!ctx.catch_up);
        assert_eq!(
            ctx.sources,
            PeriodSources {
                diary: true,
                todos: false,
                notes: true
            }
        );
    }

    #[test]
    fn manual_period_input_serde_defaults_sources_all_true() {
        let input: RunPeriodInput = serde_json::from_value(serde_json::json!({
            "windowStartDate": "2026-12-06",
            "windowEndDate": "2026-12-06"
        }))
        .unwrap();
        assert_eq!(input.sources, PeriodSources::default(), "sources 缺省全 true");
        // 非法窗口日期 → InvalidInput
        let bad = RunPeriodInput {
            window_start_date: "2026-12-06".to_string(),
            window_end_date: "not-a-date".to_string(),
            sources: PeriodSources::default(),
        };
        assert!(matches!(
            build_manual_period_context(&bad).unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }
}
