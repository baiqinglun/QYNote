//! 管道定时调度引擎（任务 12-07 prd R2 / design §3–§4、§8）。
//!
//! - 槽位计算为纯函数（`next_slot` / `due_slot`，本地 `NaiveDateTime` 语义，
//!   注入固定时间即可单测）；`due_slot` 返回时效分类（按时 / 错过 / 过期），
//!   引擎据此决定 fired / catch_up / skipped——设计 §4 的 outcome 判定所需；
//! - 后台循环照 `sync::engine::spawn_auto_sync` 惯例：`std::thread::spawn` +
//!   `thread::sleep(30s)` 轮询（不引 tokio 直依赖），每轮读 enabled 调度
//!   （短锁）→ 命中槽位 → 处置 → `last_slot` 推进（槽位一次性消费）；
//! - 处置顺序照 `zotero::import::maybe_spawn_auto_pipeline`（design §4）：
//!   管道校验（缺失 → failed + 自动停用）→ AI 配置校验（failed）→
//!   `try_begin_run` 全局互斥（冲突 → skipped）→ 组 `PeriodContext` +
//!   `PipelineRunSpec` → 写 trigger_runs 行 → 线程内 `run_pipeline`；
//! - 每次处置 emit `scheduler://event`（§8 负载），skipped/failed 同样发出；
//!   运行结束时若 RunOutcome 非 done，`finish_trigger_run` 补写失败摘要
//!   并补发一条 `failed` 事件（前端 invalidate 有据）。

use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Datelike, Duration as ChronoDuration, Local, NaiveDate, NaiveDateTime};
use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::ai::agent::AbortRegistry;
use crate::error::AppResult;
use crate::pipeline::executor as pipeline_executor;
use crate::pipeline::executor::{PipelineRunGuard, PipelineRunSpec};
use crate::pipeline::model::RUN_SOURCE_SCHEDULED;
use crate::pipeline::store as pipeline_store;
use crate::storage::library::LibraryState;

use super::model::{
    format_slot, parse_slot, PeriodContext, PeriodSources, TriggerSchedule, OUTCOME_CATCH_UP,
    OUTCOME_FAILED, OUTCOME_FIRED, OUTCOME_SKIPPED, TRIGGER_DAILY, TRIGGER_WEEKLY,
};
use super::store as schedule_store;

/// 调度事件名（design §8）。
pub const SCHEDULER_EVENT: &str = "scheduler://event";

/// 「按时」判定窗口：槽位时刻起该时长内被轮询命中视为按时触发（fired）；
/// 超过即视为错过（catch_up / skipped）。轮询间隔 30s，取 10 分钟容忍
/// 机器休眠唤醒 / 忙碌线程的合理延迟（design §3 未定值，实现按此取值）。
const FRESH_SLOT_MAX_LAG: ChronoDuration = ChronoDuration::minutes(10);

/// 槽位时效分类（outcome 判定依据）。补跑语义（design §3）：错过多个只处置
/// **最新一个**——`due_slot` 按构造取「最新一个未处置槽位」，它必然落在
/// 一个补跑周期内（daily ≤ 1 天 / weekly ≤ 1 周），天然满足「过期超过一个
/// 周期不再补跑」的意图（更旧的槽位随 `last_slot` 一次性推进被跳过）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlotLag {
    /// 按时（`now - slot ≤ FRESH_SLOT_MAX_LAG`）→ fired。
    OnTime,
    /// 错过（超过按时窗口）→ catch_up 开 = 补跑（catch_up 标记），
    /// 关 = skipped。
    Missed,
}

/// `scheduler://event` 负载（camelCase，design §8）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerEvent {
    pub schedule_id: String,
    pub schedule_name: String,
    pub pipeline_id: String,
    /// `YYYY-MM-DDTHH:MM` 本地。
    pub planned_slot: String,
    /// fired | catch_up | skipped | failed
    pub outcome: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub catch_up: bool,
}

// ---------------------------------------------------------------------------
// 槽位计算（纯函数，design §3）
// ---------------------------------------------------------------------------

/// 解析 `HH:MM`（严格两位 + 真实时刻）。
fn parse_time_of_day(raw: &str) -> Option<(u32, u32)> {
    let (hh, mm) = raw.trim().split_once(':')?;
    if hh.len() != 2 || mm.len() != 2 {
        return None;
    }
    let hour: u32 = hh.parse().ok()?;
    let minute: u32 = mm.parse().ok()?;
    if hour > 23 || minute > 59 {
        return None;
    }
    Some((hour, minute))
}

/// 严格晚于 `after` 的下一个触发槽位（本地语义）。
/// daily：每天 time_of_day；weekly：每周 weekday（0=周一…6=周日）的 time_of_day。
/// time_of_day 非法 / weekly 缺 weekday → `None`。
/// （design §3 契约纯函数：引擎现路径走 `latest_slot_at_or_before`，
/// 本函数供单测守护槽位语义 + 前端「下次运行预览」同款算法的参照基准。）
#[allow(dead_code)]
pub fn next_slot(schedule: &TriggerSchedule, after: NaiveDateTime) -> Option<NaiveDateTime> {
    let (hour, minute) = parse_time_of_day(&schedule.time_of_day)?;
    let at_time = |date: NaiveDate| {
        date.and_hms_opt(hour, minute, 0)
            .expect("时刻已校验 00–23 / 00–59")
    };
    match schedule.trigger_kind.as_str() {
        TRIGGER_DAILY => {
            let mut candidate = at_time(after.date());
            if candidate <= after {
                candidate = at_time(after.date().succ_opt()?);
            }
            Some(candidate)
        }
        TRIGGER_WEEKLY => {
            let target = u32::from(*schedule.weekday.as_ref()?);
            // 从 after 当天起找第一个目标 weekday；时刻未过则顺延一周
            let offset =
                (target + 7 - after.weekday().num_days_from_monday()) % 7;
            let candidate_date = after.date() + ChronoDuration::days(i64::from(offset));
            let mut candidate = at_time(candidate_date);
            if candidate <= after {
                candidate = at_time(candidate_date + ChronoDuration::weeks(1));
            }
            Some(candidate)
        }
        _ => None,
    }
}

/// `now` 之前（含）的最近一个槽位时刻（daily = 今天（或昨天）的 time_of_day；
/// weekly = 本周（或上周）目标 weekday 的 time_of_day）。
fn latest_slot_at_or_before(schedule: &TriggerSchedule, now: NaiveDateTime) -> Option<NaiveDateTime> {
    let (hour, minute) = parse_time_of_day(&schedule.time_of_day)?;
    let at_time = |date: NaiveDate| {
        date.and_hms_opt(hour, minute, 0)
            .expect("时刻已校验 00–23 / 00–59")
    };
    match schedule.trigger_kind.as_str() {
        TRIGGER_DAILY => {
            let mut candidate = at_time(now.date());
            if candidate > now {
                candidate = at_time(now.date().pred_opt()?);
            }
            Some(candidate)
        }
        TRIGGER_WEEKLY => {
            let target = u32::from(*schedule.weekday.as_ref()?);
            let days_back = (now.weekday().num_days_from_monday() + 7 - target) % 7;
            let mut candidate = at_time(now.date() - ChronoDuration::days(i64::from(days_back)));
            if candidate > now {
                candidate -= ChronoDuration::weeks(1);
            }
            Some(candidate)
        }
        _ => None,
    }
}

/// 判定 `now` 是否产生未处置槽位（design §3）：
/// - `last_slot` 为基准（最后一个已处置槽位）；
/// - 无历史（`last_slot` NULL）的新调度以 `created_at`（UTC → 本地）为基准，
///   只从「创建之后的下一个槽位」开始，不追历史；
/// - 命中 = (base, now] 区间内存在槽位，只取**最新一个**（错过多个只处置
///   最新一个），并按时效分类（OnTime / Missed / Stale）。
pub fn due_slot(schedule: &TriggerSchedule, now: NaiveDateTime) -> Option<(NaiveDateTime, SlotLag)> {
    if !schedule.enabled {
        return None;
    }
    let base: NaiveDateTime = match schedule.last_slot.as_deref().map(str::trim) {
        Some(raw) if !raw.is_empty() => parse_slot(raw)?,
        _ => {
            let created = DateTime::parse_from_rfc3339(&schedule.created_at).ok()?;
            created.with_timezone(&Local).naive_local()
        }
    };
    let candidate = latest_slot_at_or_before(schedule, now)?;
    if candidate <= base {
        return None;
    }
    let lag = now - candidate;
    let classification = if lag <= FRESH_SLOT_MAX_LAG {
        SlotLag::OnTime
    } else {
        SlotLag::Missed
    };
    Some((candidate, classification))
}

/// 由调度与槽位组装触发时注入执行器的时段上下文（design §2 窗口语义）：
/// - daily：窗口 = 目标日（触发日 + day_offset）单日；diary_target_date = 目标日；
/// - weekly：窗口 = 触发日往前 7 个自然日（含触发日）；diary_target_date = None，
///   report_title = `周报 {触发日 ISO 周}`（如 周报 2026-W49）。
/// kind 非法 → `None`（day_offset 不影响窗口只影响 daily 目标日）。
pub fn build_period_context(
    schedule: &TriggerSchedule,
    slot: NaiveDateTime,
) -> Option<PeriodContext> {
    let slot_date = slot.date();
    let format_date = |date: NaiveDate| date.format("%Y-%m-%d").to_string();
    match schedule.trigger_kind.as_str() {
        TRIGGER_DAILY => {
            let target = slot_date + ChronoDuration::days(i64::from(schedule.day_offset));
            let target_text = format_date(target);
            Some(PeriodContext {
                window_start_date: target_text.clone(),
                window_end_date: target_text.clone(),
                diary_target_date: Some(target_text),
                report_title: None,
                sources: PeriodSources::default(),
                catch_up: false,
            })
        }
        TRIGGER_WEEKLY => Some(PeriodContext {
            window_start_date: format_date(slot_date - ChronoDuration::days(6)),
            window_end_date: format_date(slot_date),
            diary_target_date: None,
            // ISO 周标题（`%G-W%V` = ISO 年-W周号，如 2026-W49，同 design §2 IsoWeek 形态）
            report_title: Some(format!("周报 {}", slot_date.format("%G-W%V"))),
            sources: PeriodSources::default(),
            catch_up: false,
        }),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// 到期处置（design §4）
// ---------------------------------------------------------------------------

/// 短锁执行一段库内写操作（锁不可用时返回 `None`，调用方降级处理）。
fn with_conn<T>(
    app: &AppHandle,
    f: impl FnOnce(&mut Connection) -> AppResult<T>,
) -> Option<AppResult<T>> {
    let state = app.state::<LibraryState>();
    let mut rt = state.0.lock().ok()?;
    Some(f(&mut rt.conn))
}

/// 处置一个到期槽位（§4 顺序）。`last_slot` 在除「锁不可用（下轮重试）」外的
/// 所有路径上推进（槽位一次性消费）。
fn handle_due_slot(app: &AppHandle, schedule: TriggerSchedule, slot: NaiveDateTime, lag: SlotLag) {
    let slot_text = format_slot(slot);
    let catch_up = matches!(lag, SlotLag::Missed);

    // 记录 + 推进槽位 + emit 事件的统一出口（skipped / failed 路径）
    let record_and_emit = |outcome: &str, detail: &str, run_id: Option<String>, emit_catch_up: bool| {
        if let Some(result) = with_conn(app, |conn| {
            schedule_store::consume_slot_and_record(
                conn,
                &schedule.id,
                &slot_text,
                &uuid::Uuid::new_v4().to_string(),
                &schedule.name,
                &schedule.pipeline_id,
                outcome,
                detail,
                run_id.as_deref(),
            )
        }) {
            if let Err(err) = result {
                log::warn!("定时任务「{}」写触发记录失败: {err}", schedule.name);
            }
        }
        emit_scheduler_event(
            app,
            SchedulerEvent {
                schedule_id: schedule.id.clone(),
                schedule_name: schedule.name.clone(),
                pipeline_id: schedule.pipeline_id.clone(),
                planned_slot: slot_text.clone(),
                outcome: outcome.to_string(),
                detail: detail.to_string(),
                run_id: run_id.clone(),
                catch_up: emit_catch_up,
            },
        );
    };

    // ---- 0. 补跑开关（design §3）：错过且补跑已关闭 → 记 skipped 且不执行，
    // 槽位仍一次性消费（否则每轮都会命中同一错过槽位）。按时路径（fired）不受开关影响。 ----
    if catch_up && !schedule.catch_up {
        record_and_emit(OUTCOME_SKIPPED, "错过触发时刻，补跑已关闭", None, false);
        return;
    }

    // ---- 1. 管道校验（短锁读管道；锁不可用 → 槽位不消费，下轮重试）----
    let pipeline = {
        let state = app.state::<LibraryState>();
        let Ok(rt) = state.0.lock() else {
            log::warn!("定时任务「{}」：库状态不可用，本轮跳过（槽位保留）", schedule.name);
            return;
        };
        let pipeline = match pipeline_store::get_pipeline(&rt.conn, &schedule.pipeline_id) {
            Ok(pipeline) => pipeline,
            Err(_) => {
                // 关联管道不存在：failed + 自动停用（避免每轮刷失败，design §4.1）
                let _ = schedule_store::update_last_slot(&rt.conn, &schedule.id, &slot_text);
                let _ = schedule_store::set_schedule_enabled(&rt.conn, &schedule.id, false);
                drop(rt);
                record_and_emit(OUTCOME_FAILED, "关联管道不存在，已自动停用该调度", None, catch_up);
                return;
            }
        };
        if let Err(err) = pipeline_store::validate_steps(&pipeline.steps) {
            // 步骤非法同样每轮必败：failed + 自动停用（同 §4.1 的理由）
            let _ = schedule_store::update_last_slot(&rt.conn, &schedule.id, &slot_text);
            let _ = schedule_store::set_schedule_enabled(&rt.conn, &schedule.id, false);
            drop(rt);
            record_and_emit(
                OUTCOME_FAILED,
                &format!("关联管道步骤非法，已自动停用该调度: {err}"),
                None,
                catch_up,
            );
            return;
        }
        // ---- 2. AI 配置校验（含 ai-template 步骤时，同 commands/pipeline.rs）----
        if pipeline
            .steps
            .iter()
            .any(|s| matches!(s, crate::pipeline::model::PipelineStep::AiTemplate { .. }))
        {
            if let Err(err) = crate::ai::model::load_ai_config(&rt.conn).validate() {
                let _ = schedule_store::update_last_slot(&rt.conn, &schedule.id, &slot_text);
                drop(rt);
                record_and_emit(OUTCOME_FAILED, &err.to_string(), None, catch_up);
                return;
            }
        }
        pipeline
    };

    // ---- 3. 全局互斥（撞手动 / Zotero 运行 → skipped，槽位消费）----
    let running = match pipeline_executor::try_begin_run(&app.state::<PipelineRunGuard>()) {
        Ok(running) => running,
        Err(err) => {
            log::warn!("定时任务「{}」:{err}，槽位 {slot_text} 记 skipped", schedule.name);
            record_and_emit(OUTCOME_SKIPPED, "已有管道运行中", None, catch_up);
            return;
        }
    };

    // ---- 4. 组上下文 + spec + trigger_runs 行 + spawn 线程 ----
    let Some(mut context) = build_period_context(&schedule, slot) else {
        drop(running);
        record_and_emit(OUTCOME_FAILED, "调度触发规则非法（kind/weekday）", None, catch_up);
        return;
    };
    context.catch_up = catch_up;
    let outcome = if catch_up { OUTCOME_CATCH_UP } else { OUTCOME_FIRED };

    let run_id = uuid::Uuid::new_v4().to_string();
    let trigger_run_id = uuid::Uuid::new_v4().to_string();
    let abort_flag = app.state::<AbortRegistry>().register(&run_id);
    let spec = PipelineRunSpec {
        run_id: run_id.clone(),
        pipeline,
        file_paths: vec![],
        job_context: None,
        period_context: Some(context),
        source: RUN_SOURCE_SCHEDULED,
        schedule_id: Some(schedule.id.clone()),
    };
    if let Some(result) = with_conn(app, |conn| {
        schedule_store::consume_slot_and_record(
            conn,
            &schedule.id,
            &slot_text,
            &trigger_run_id,
            &schedule.name,
            &schedule.pipeline_id,
            outcome,
            "",
            Some(&run_id),
        )
    }) {
        if let Err(err) = result {
            log::warn!("定时任务「{}」写触发记录失败: {err}", schedule.name);
        }
    }

    log::info!(
        "定时任务「{}」启动管道运行：slot={slot_text} outcome={outcome} runId={run_id}",
        schedule.name
    );
    emit_scheduler_event(
        app,
        SchedulerEvent {
            schedule_id: schedule.id.clone(),
            schedule_name: schedule.name.clone(),
            pipeline_id: schedule.pipeline_id.clone(),
            planned_slot: slot_text.clone(),
            outcome: outcome.to_string(),
            detail: String::new(),
            run_id: Some(run_id.clone()),
            catch_up,
        },
    );

    let app_for_thread = app.clone();
    let schedule_name = schedule.name.clone();
    let trigger_run_id_for_thread = trigger_run_id.clone();
    let run_id_for_thread = run_id.clone();
    std::thread::spawn(move || {
        let deps = Arc::new(pipeline_executor::AppStepDeps::new(app_for_thread.clone()));
        let sink = Arc::new(pipeline_executor::AppProgressSink::new(app_for_thread.clone()));
        let registry = Arc::new(pipeline_executor::ExecutorRegistry::default_registry());
        let outcome_result =
            pipeline_executor::run_pipeline(deps, registry, spec, abort_flag, sink);
        // 运行失败 → trigger_runs.detail 补写失败摘要 + 补发 failed 事件（前端 invalidate 有据）
        if outcome_result.status != "done" {
            let detail = format!(
                "运行{}：成功 {}/{}",
                match outcome_result.status.as_str() {
                    "aborted" => "被中止",
                    _ => "失败",
                },
                outcome_result.ok_files,
                outcome_result.total_files
            );
            if let Some(result) = with_conn(&app_for_thread, |conn| {
                schedule_store::finish_trigger_run(conn, &trigger_run_id_for_thread, &detail)
            }) {
                if let Err(err) = result {
                    log::warn!("定时任务「{schedule_name}」补写失败摘要出错: {err}");
                }
            }
            emit_scheduler_event(
                &app_for_thread,
                SchedulerEvent {
                    schedule_id: schedule.id.clone(),
                    schedule_name: schedule_name.clone(),
                    pipeline_id: schedule.pipeline_id.clone(),
                    planned_slot: slot_text.clone(),
                    outcome: OUTCOME_FAILED.to_string(),
                    detail,
                    run_id: Some(run_id_for_thread.clone()),
                    catch_up,
                },
            );
        }
        app_for_thread
            .state::<AbortRegistry>()
            .unregister(&run_id_for_thread);
        drop(running);
        log::info!(
            "定时任务「{schedule_name}」运行结束：status={} ok={}/{}",
            outcome_result.status,
            outcome_result.ok_files,
            outcome_result.total_files
        );
    });
}

fn emit_scheduler_event(app: &AppHandle, event: SchedulerEvent) {
    if let Ok(value) = serde_json::to_value(&event) {
        let _ = app.emit(SCHEDULER_EVENT, value);
    }
}

// ---------------------------------------------------------------------------
// 后台循环（照 spawn_auto_sync 惯例：std::thread + 30s 轮询）
// ---------------------------------------------------------------------------

/// 单轮检查：读 enabled 调度（短锁）→ due_slot 命中 → 处置。
fn tick(app: &AppHandle) {
    let schedules = {
        let state = app.state::<LibraryState>();
        let Ok(rt) = state.0.lock() else {
            return;
        };
        match schedule_store::list_schedules(&rt.conn) {
            Ok(list) => list,
            Err(err) => {
                log::warn!("定时调度读取配置失败（本轮跳过）: {err}");
                return;
            }
        }
    };
    let now = Local::now().naive_local();
    for schedule in schedules {
        if !schedule.enabled {
            continue;
        }
        if let Some((slot, lag)) = due_slot(&schedule, now) {
            log::info!(
                "定时任务「{}」槽位到期：slot={} 分类={:?}",
                schedule.name,
                format_slot(slot),
                lag
            );
            handle_due_slot(app, schedule, slot, lag);
        }
    }
}

/// 启动定时调度后台线程：每 30s 检查一次到期任务并自动运行管道；
/// 调度配置变更（启停/改时刻）在下一个检查周期自然生效；
/// 无头运行（不依赖前端窗口），进度经 `pipeline://progress` /
/// `scheduler://event` 事件照常 emit。
pub fn spawn_scheduler(app: AppHandle) {
    std::thread::spawn(move || {
        log::info!("管道定时调度线程已启动（30s 轮询）");
        loop {
            std::thread::sleep(Duration::from_secs(30));
            tick(&app);
        }
    });
}

// ---------------------------------------------------------------------------
// 测试：槽位纯函数（固定 NaiveDateTime；§3 清单）+ 上下文组装
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn naive(raw: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(raw, "%Y-%m-%dT%H:%M").unwrap()
    }

    fn schedule(kind: &str, time: &str, weekday: Option<u8>, day_offset: i32) -> TriggerSchedule {
        TriggerSchedule {
            id: "s1".to_string(),
            pipeline_id: "p1".to_string(),
            name: "测试调度".to_string(),
            trigger_kind: kind.to_string(),
            time_of_day: time.to_string(),
            weekday,
            day_offset,
            catch_up: true,
            enabled: true,
            last_slot: None,
            // 本地 2026-12-07 08:00 = UTC 00:00（+08:00，无 DST）
            created_at: "2026-12-06T16:00:00.000000Z".to_string(),
            updated_at: "2026-12-06T16:00:00.000000Z".to_string(),
        }
    }

    fn daily(time: &str, day_offset: i32) -> TriggerSchedule {
        schedule(TRIGGER_DAILY, time, None, day_offset)
    }

    fn weekly(time: &str, weekday: u8) -> TriggerSchedule {
        schedule(TRIGGER_WEEKLY, time, Some(weekday), -1)
    }

    // ---- next_slot ----
    #[test]
    fn next_slot_daily_crosses_day_boundary() {
        let sched = daily("23:50", -1);
        // 23:50 整 → 次日 23:50（严格晚于）
        assert_eq!(
            next_slot(&sched, naive("2026-12-07T23:50")),
            Some(naive("2026-12-08T23:50"))
        );
        // 00:10 → 当天 23:50
        assert_eq!(
            next_slot(&sched, naive("2026-12-07T00:10")),
            Some(naive("2026-12-07T23:50"))
        );
        // 整点前一秒
        assert_eq!(
            next_slot(&sched, naive("2026-12-07T23:49")),
            Some(naive("2026-12-07T23:50"))
        );
    }

    #[test]
    fn next_slot_weekly_crosses_week_boundary() {
        // 2026-12-07 是周一（weekday=0）；目标周五（weekday=4）18:00
        let friday = weekly("18:00", 4);
        assert_eq!(
            next_slot(&friday, naive("2026-12-07T09:00")),
            Some(naive("2026-12-11T18:00")),
            "周一 → 本周五"
        );
        // 周五 18:01 → 下周五（跨周边界）
        assert_eq!(
            next_slot(&friday, naive("2026-12-11T18:01")),
            Some(naive("2026-12-18T18:00"))
        );
        // 周五 17:59 → 当天 18:00
        assert_eq!(
            next_slot(&friday, naive("2026-12-11T17:59")),
            Some(naive("2026-12-11T18:00"))
        );
        // 目标周一（weekday=0）：周一 09:00 → 下周一
        let monday = weekly("09:00", 0);
        assert_eq!(
            next_slot(&monday, naive("2026-12-07T09:00")),
            Some(naive("2026-12-14T09:00"))
        );
        // 周日（weekday=6）→ 下周日
        let sunday = weekly("08:00", 6);
        assert_eq!(
            next_slot(&sunday, naive("2026-12-07T08:00")),
            Some(naive("2026-12-13T08:00"))
        );
    }

    #[test]
    fn next_slot_rejects_invalid_schedule_fields() {
        let mut sched = daily("09:00", -1);
        sched.time_of_day = "9:0".to_string();
        assert_eq!(next_slot(&sched, naive("2026-12-07T08:00")), None);
        sched.time_of_day = "25:00".to_string();
        assert_eq!(next_slot(&sched, naive("2026-12-07T08:00")), None);
        sched.time_of_day = "09:00".to_string();
        sched.trigger_kind = TRIGGER_WEEKLY.to_string();
        sched.weekday = None;
        assert_eq!(next_slot(&sched, naive("2026-12-07T08:00")), None);
        sched.trigger_kind = "hourly".to_string();
        assert_eq!(next_slot(&sched, naive("2026-12-07T08:00")), None);
    }

    // ---- due_slot ----
    #[test]
    fn due_slot_fires_fresh_slot_on_time() {
        let mut sched = daily("09:00", -1);
        sched.last_slot = Some("2026-12-06T09:00".to_string());
        // 昨日已处置，今日 09:00 过 30 秒 → 按时
        let (slot, lag) = due_slot(&sched, naive("2026-12-07T09:00")).unwrap();
        assert_eq!(slot, naive("2026-12-07T09:00"));
        assert_eq!(lag, SlotLag::OnTime);
        // 10 分钟整以内仍按时
        let (_slot, lag) = due_slot(&sched, naive("2026-12-07T09:09")).unwrap();
        assert_eq!(lag, SlotLag::OnTime);
    }

    #[test]
    fn due_slot_missed_beyond_fresh_window_within_period() {
        let mut sched = daily("09:00", -1);
        sched.last_slot = Some("2026-12-06T09:00".to_string());
        // 今日 09:00 已过 1 小时（应用未运行）→ 错过 → 补跑
        let (slot, lag) = due_slot(&sched, naive("2026-12-07T10:00")).unwrap();
        assert_eq!(slot, naive("2026-12-07T09:00"));
        assert_eq!(lag, SlotLag::Missed);
        // 距槽位 23 小时仍在一个周期内 → 仍补最新一个
        let (slot, lag) = due_slot(&sched, naive("2026-12-08T08:00")).unwrap();
        assert_eq!(slot, naive("2026-12-07T09:00"));
        assert_eq!(lag, SlotLag::Missed);
    }

    #[test]
    fn due_slot_catches_up_only_latest_of_missed_slots() {
        // 停用 3 天（错过 12-05/12-06/12-07 三个槽位）→ 只补最新一个
        let mut sched = daily("09:00", -1);
        sched.last_slot = Some("2026-12-04T09:00".to_string());
        let (slot, lag) = due_slot(&sched, naive("2026-12-07T10:00")).unwrap();
        assert_eq!(slot, naive("2026-12-07T09:00"), "只处置最新一个错过槽位");
        assert_eq!(lag, SlotLag::Missed);
        // 长期停用（10 天）后启动同样只补最新一个（更旧的槽位随 last_slot 跳过）
        let (slot, _lag) = due_slot(&sched, naive("2026-12-14T10:00")).unwrap();
        assert_eq!(slot, naive("2026-12-14T09:00"));
    }

    #[test]
    fn due_slot_none_before_next_slot_or_disabled_or_handled() {
        // 未到点（槽位时刻在 now 之后）
        let mut sched = daily("09:00", -1);
        sched.last_slot = Some("2026-12-06T09:00".to_string());
        assert_eq!(due_slot(&sched, naive("2026-12-07T08:00")), None, "今日槽位未到");
        // 已处置（last_slot 推进后）
        sched.last_slot = Some("2026-12-07T09:00".to_string());
        assert_eq!(due_slot(&sched, naive("2026-12-07T10:00")), None, "槽位已消费");
        // 停用
        sched.last_slot = None;
        sched.enabled = false;
        assert_eq!(due_slot(&sched, naive("2026-12-07T10:00")), None);
    }

    #[test]
    fn due_slot_new_schedule_never_chases_history() {
        // 新调度：无 last_slot，created_at = 本地 2026-12-07 08:00
        // 当天槽位 09:00 在创建之后 → 到点即触发（不追创建前的历史）
        let sched = daily("09:00", -1);
        let (slot, lag) = due_slot(&sched, naive("2026-12-07T09:05")).unwrap();
        assert_eq!(slot, naive("2026-12-07T09:00"));
        assert_eq!(lag, SlotLag::OnTime);
        // 创建当天 08:30（槽位在创建之后但未到点）→ None
        assert_eq!(due_slot(&sched, naive("2026-12-07T08:30")), None);
        // 创建之前的历史槽位不补：created 本地 12-07 08:00，now 12-08 07:00
        // → 最新槽位 12-07 09:00 > base（created）→ 视为错过 → 补跑（创建后的首个到期槽位）
        let (slot, lag) = due_slot(&sched, naive("2026-12-08T07:00")).unwrap();
        assert_eq!(slot, naive("2026-12-07T09:00"), "只从创建之后的槽位起算");
        assert_eq!(lag, SlotLag::Missed);
    }

    #[test]
    fn due_slot_day_offset_does_not_affect_slot_timing() {
        // 同时刻两个调度（offset -1 / 0）：槽位完全一致，仅窗口（上下文）不同
        let a = daily("09:00", -1);
        let b = daily("09:00", 0);
        let now = naive("2026-12-07T09:05");
        assert_eq!(
            due_slot(&a, now).map(|(s, _)| s),
            due_slot(&b, now).map(|(s, _)| s)
        );
    }

    #[test]
    fn due_slot_weekly_missed_and_stale() {
        // 2026-12-04 是周五（W49）；上次处置 11-27（上周五），现在 12-04 19:00
        let mut sched = weekly("18:00", 4);
        sched.last_slot = Some("2026-12-04T18:00".to_string());
        // 已处置 → None
        assert_eq!(due_slot(&sched, naive("2026-12-04T19:00")), None);
        // 上上周五（11-27）之后一直没跑 → 最新错过槽位 = 12-04 18:00（1h 前 → 补跑）
        sched.last_slot = Some("2026-11-20T18:00".to_string());
        let (slot, lag) = due_slot(&sched, naive("2026-12-04T19:00")).unwrap();
        assert_eq!(slot, naive("2026-12-04T18:00"));
        assert_eq!(lag, SlotLag::Missed, "1 小时前 ≤ 一个周期 → 错过补跑");
        // 错过 3 周也只补最新一个（未过本周槽位时为 12-04，过了则滚动到下一个）
        let (slot, _lag) = due_slot(&sched, naive("2026-12-11T12:00")).unwrap();
        assert_eq!(slot, naive("2026-12-04T18:00"), "错过多个只处置最新一个");
        let (slot, _lag) = due_slot(&sched, naive("2026-12-18T19:00")).unwrap();
        assert_eq!(slot, naive("2026-12-18T18:00"), "上周槽位处置后滚动到本周");
    }

    // ---- build_period_context（窗口语义，design §2）----
    #[test]
    fn period_context_daily_window_follows_day_offset() {
        // 触发槽位 2026-12-07 09:00，offset -1 → 目标日/窗口 = 12-06
        let ctx = build_period_context(&daily("09:00", -1), naive("2026-12-07T09:00")).unwrap();
        assert_eq!(ctx.window_start_date, "2026-12-06");
        assert_eq!(ctx.window_end_date, "2026-12-06");
        assert_eq!(ctx.diary_target_date.as_deref(), Some("2026-12-06"));
        assert_eq!(ctx.report_title, None);

        // offset 0 → 当日（晚间跑当天归纳）
        let ctx = build_period_context(&daily("21:00", 0), naive("2026-12-07T21:00")).unwrap();
        assert_eq!(ctx.window_start_date, "2026-12-07");
        assert_eq!(ctx.diary_target_date.as_deref(), Some("2026-12-07"));
    }

    #[test]
    fn period_context_weekly_window_and_iso_week_title() {
        // 2026-12-04 是周五（ISO 2026-W49）
        let slot = naive("2026-12-04T18:00");
        assert_eq!(slot.date().weekday().num_days_from_monday(), 4, "应为周五");
        let ctx = build_period_context(&weekly("18:00", 4), slot).unwrap();
        // 窗口 = 最近 7 个自然日（含触发日）：11-28 00:00 – 12-04 24:00
        assert_eq!(ctx.window_start_date, "2026-11-28");
        assert_eq!(ctx.window_end_date, "2026-12-04");
        assert_eq!(ctx.diary_target_date, None, "weekly 不写日记");
        assert_eq!(ctx.report_title.as_deref(), Some("周报 2026-W49"));

        // 年跨边界：2027-01-01 是周五；因 2027 年首个周四是 01-07，
        // 该周按 ISO 8601 属于上一 ISO 年的 2026-W53（%G-W%V 语义正确）
        let slot = naive("2027-01-01T18:00");
        assert_eq!(slot.date().weekday().num_days_from_monday(), 4);
        let ctx = build_period_context(&weekly("18:00", 4), slot).unwrap();
        assert_eq!(ctx.window_start_date, "2026-12-26");
        assert_eq!(ctx.window_end_date, "2027-01-01");
        assert_eq!(ctx.report_title.as_deref(), Some("周报 2026-W53"));
    }

    #[test]
    fn scheduler_event_serializes_camel_case_and_omits_absent_run_id() {
        let event = SchedulerEvent {
            schedule_id: "s1".to_string(),
            schedule_name: "每日日报".to_string(),
            pipeline_id: "p1".to_string(),
            planned_slot: "2026-12-07T09:00".to_string(),
            outcome: OUTCOME_SKIPPED.to_string(),
            detail: "已有管道运行中".to_string(),
            run_id: None,
            catch_up: false,
        };
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json["scheduleId"], "s1");
        assert_eq!(json["scheduleName"], "每日日报");
        assert_eq!(json["pipelineId"], "p1");
        assert_eq!(json["plannedSlot"], "2026-12-07T09:00");
        assert_eq!(json["outcome"], "skipped");
        assert_eq!(json["catchUp"], false);
        assert!(json.get("runId").is_none(), "runId 缺省省略");

        let with_run = SchedulerEvent {
            run_id: Some("r1".to_string()),
            outcome: OUTCOME_CATCH_UP.to_string(),
            ..event
        };
        let json = serde_json::to_value(&with_run).unwrap();
        assert_eq!(json["runId"], "r1");
        assert_eq!(json["outcome"], "catch_up");
    }

    // ---- created_at（UTC RFC3339）→ 本地基准点换算 ----
    #[test]
    fn due_slot_new_schedule_base_uses_local_created_at() {
        // created_at UTC 00:00 = 本地（+08:00）08:00；调度时刻 08:30
        let sched = daily("08:30", -1);
        // 本地 08:10（槽位未到点）→ None
        let local_now = DateTime::parse_from_rfc3339("2026-12-07T00:10:00.000000Z")
            .unwrap()
            .with_timezone(&Local)
            .naive_local();
        assert_eq!(due_slot(&sched, local_now), None);
        // 本地 08:35 → 槽位 08:30 命中（创建之后的首个到期槽位，按时）
        let local_now = DateTime::parse_from_rfc3339("2026-12-07T00:35:00.000000Z")
            .unwrap()
            .with_timezone(&Local)
            .naive_local();
        let (slot, lag) = due_slot(&sched, local_now).unwrap();
        assert_eq!(format_slot(slot), "2026-12-07T08:30");
        assert_eq!(lag, SlotLag::OnTime);
    }
}
