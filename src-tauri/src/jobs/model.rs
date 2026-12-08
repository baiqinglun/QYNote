//! 管道定时任务域模型（任务 prd R1/design §2，迁移 v16 `trigger_schedules` / `trigger_runs`）。
//!
//! serde 全部 `rename_all = "camelCase"`，与前端 `src/lib/types.ts` 对齐；
//! 槽位/窗口一律本地时区语义（`chrono::Local`），时间窗 → UTC 边界换算的
//! 纯函数也在本模块（供笔记/待办范围收集共用，DST 歧义取 earliest）。

use chrono::{DateTime, NaiveDate, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

/// 触发规则字面量（`trigger_kind` 列与 serde 形态共用）。
pub const TRIGGER_DAILY: &str = "daily";
pub const TRIGGER_WEEKLY: &str = "weekly";

/// 触发结果字面量（`trigger_runs.outcome` 列与事件负载共用）。
pub const OUTCOME_FIRED: &str = "fired";
pub const OUTCOME_CATCH_UP: &str = "catch_up";
pub const OUTCOME_SKIPPED: &str = "skipped";
pub const OUTCOME_FAILED: &str = "failed";

/// 调度配置（`trigger_schedules` 行的 IPC 形态）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerSchedule {
    pub id: String,
    /// 关联管道（无外键：管道删除后调度仍列，触发时按「管道不存在」处置）。
    pub pipeline_id: String,
    pub name: String,
    /// `daily` | `weekly`（`TRIGGER_DAILY` / `TRIGGER_WEEKLY`）。
    pub trigger_kind: String,
    /// 本地时区 `HH:MM`。
    pub time_of_day: String,
    /// weekly 必填：0=周一 … 6=周日；daily 必须 `None`。
    pub weekday: Option<u8>,
    /// 仅 daily 语义：目标日 = 触发日 + day_offset（天，负数 = 往前）。
    pub day_offset: i32,
    pub catch_up: bool,
    pub enabled: bool,
    /// 最后一次已处置（触发或跳过）的槽位 `'YYYY-MM-DDTHH:MM'` 本地。
    pub last_slot: Option<String>,
    /// UTC RFC3339（同 notes 惯例；新建调度「不追历史」的基准点）。
    pub created_at: String,
    pub updated_at: String,
}

/// `schedule_save` 入参：`id` 为 None/空白 = 新建；否则按 id 更新（upsert）。
/// `day_offset` 缺省 -1；`catch_up` / `enabled` 缺省 true。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveScheduleInput {
    #[serde(default)]
    pub id: Option<String>,
    pub pipeline_id: String,
    pub name: String,
    pub trigger_kind: String,
    pub time_of_day: String,
    pub weekday: Option<u8>,
    #[serde(default)]
    pub day_offset: Option<i32>,
    #[serde(default)]
    pub catch_up: Option<bool>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

/// 触发历史记录（`trigger_runs` 行的 IPC 形态）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerRunRecord {
    pub id: String,
    pub schedule_id: String,
    /// 快照名（调度删除后历史仍可读）。
    pub schedule_name: String,
    pub pipeline_id: String,
    /// `'YYYY-MM-DDTHH:MM'` 本地。
    pub planned_slot: String,
    /// `fired` | `catch_up` | `skipped` | `failed`。
    pub outcome: String,
    /// 跳过/失败原因；fired 时为空（失败摘要在运行结束后补写）。
    pub detail: String,
    /// outcome ∈ fired/catch_up 且成功启动时关联 `pipeline_runs.id`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    pub created_at: String,
}

/// `schedule_delete` 返回：不存在时 `deleted = false`（幂等）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub deleted: bool,
}

// ---------------------------------------------------------------------------
// 触发时注入执行器的时段上下文（进 PipelineRunSpec）
// ---------------------------------------------------------------------------

/// 时段内容来源（collect-period 三类来源开关；缺省全 true）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PeriodSources {
    pub diary: bool,
    pub todos: bool,
    pub notes: bool,
}

impl Default for PeriodSources {
    fn default() -> Self {
        Self {
            diary: true,
            todos: true,
            notes: true,
        }
    }
}

/// 触发时注入执行器的时段上下文（design §2）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodContext {
    /// 本地时区语义的自然日窗口，含头含尾（`YYYY-MM-DD`）。
    pub window_start_date: String,
    pub window_end_date: String,
    /// 日报写回目标日 = 触发日 + day_offset；weekly 为 `None`（周报走 create-note）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diary_target_date: Option<String>,
    /// 周报标题（weekly 才有）：如 `周报 2026-W49`（触发日 ISO 周）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_title: Option<String>,
    pub sources: PeriodSources,
    /// 本次是否为补跑（错过触发时刻后启动补跑标记）。
    pub catch_up: bool,
}

// ---------------------------------------------------------------------------
// 时间窗换算（本地自然日 → UTC 边界；纯函数可测）
// ---------------------------------------------------------------------------

/// 槽位串形态：`YYYY-MM-DDTHH:MM`（本地）。
pub fn format_slot(slot: NaiveDateTime) -> String {
    slot.format("%Y-%m-%dT%H:%M").to_string()
}

/// 解析槽位串 `YYYY-MM-DDTHH:MM`（本地）；格式不符返回 `None`。
pub fn parse_slot(raw: &str) -> Option<NaiveDateTime> {
    NaiveDateTime::parse_from_str(raw.trim(), "%Y-%m-%dT%H:%M").ok()
}

/// 本地自然日 → 本地时刻的转换：DST 歧义取 earliest，不存在时刻（时钟前拨）
/// 回退按 UTC 直读（中国无 DST；注释见 design §5.2）。返回 UTC 时区值。
fn local_from_naive(naive: chrono::NaiveDateTime) -> DateTime<Utc> {
    match chrono::Local.from_local_datetime(&naive) {
        chrono::LocalResult::Single(dt) => dt.with_timezone(&Utc),
        // 歧义（时钟回拨）：取较早的那个时刻
        chrono::LocalResult::Ambiguous(earliest, _) => earliest.with_timezone(&Utc),
        // 不存在（时钟前拨）：按 UTC 直读的合理回退（该窗口边界偏差 ≤ 1 小时）
        chrono::LocalResult::None => Utc.from_utc_datetime(&naive),
    }
}

/// 本地自然日窗口（含头含尾）→ UTC 边界对：`start 00:00` 与 `end + 1 天 00:00`
/// （开区间上界语义，由调用方按 `>= start && < end` / `BETWEEN start AND end`
/// 取数；笔记 `updated_at` 为 UTC RFC3339 字典序）。
/// 日期串格式非法 → `InvalidInput`。
pub fn local_window_utc_bounds(
    start_date: &str,
    end_date: &str,
) -> AppResult<(String, String)> {
    let parse = |raw: &str| -> AppResult<NaiveDate> {
        NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d").map_err(|_| {
            AppError::InvalidInput(format!("日期格式应为 YYYY-MM-DD（收到「{raw}」）"))
        })
    };
    let start = parse(start_date)?;
    let end = parse(end_date)?;
    let start_utc = local_from_naive(start.and_hms_opt(0, 0, 0).expect("valid midnight"));
    let end_utc = local_from_naive(
        end.succ_opt()
            .expect("date overflow")
            .and_hms_opt(0, 0, 0)
            .expect("valid midnight"),
    );
    Ok((
        start_utc.to_rfc3339_opts(chrono::SecondsFormat::Micros, true),
        end_utc.to_rfc3339_opts(chrono::SecondsFormat::Micros, true),
    ))
}

/// 本地自然日窗口 → Unix 毫秒边界对（待办 `completed_at` 窗口过滤用）。
pub fn local_window_ms_bounds(start_date: &str, end_date: &str) -> AppResult<(i64, i64)> {
    let (start, end) = local_window_utc_bounds(start_date, end_date)?;
    let start_ms = DateTime::parse_from_rfc3339(&start)
        .map_err(|err| AppError::Storage(format!("窗口起点换算失败: {err}")))?
        .timestamp_millis();
    let end_ms = DateTime::parse_from_rfc3339(&end)
        .map_err(|err| AppError::Storage(format!("窗口终点换算失败: {err}")))?
        .timestamp_millis();
    Ok((start_ms, end_ms))
}

/// UTC RFC3339 时间戳 → 本地显示串 `YYYY-MM-DD HH:MM`（归纳输入展示用；
/// 解析失败原样返回）。
pub fn utc_to_local_display(raw: &str) -> String {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|_| raw.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedule_serde_is_camel_case() {
        let schedule = TriggerSchedule {
            id: "s1".to_string(),
            pipeline_id: "p1".to_string(),
            name: "每日日报".to_string(),
            trigger_kind: TRIGGER_DAILY.to_string(),
            time_of_day: "09:00".to_string(),
            weekday: None,
            day_offset: -1,
            catch_up: true,
            enabled: true,
            last_slot: Some("2026-12-07T09:00".to_string()),
            created_at: "2026-12-07T01:00:00.000000Z".to_string(),
            updated_at: "2026-12-07T01:00:00.000000Z".to_string(),
        };
        let json = serde_json::to_value(&schedule).unwrap();
        assert_eq!(json["pipelineId"], "p1");
        assert_eq!(json["triggerKind"], "daily");
        assert_eq!(json["timeOfDay"], "09:00");
        assert_eq!(json["dayOffset"], -1);
        assert_eq!(json["catchUp"], true);
        assert_eq!(json["lastSlot"], "2026-12-07T09:00");
        let back: TriggerSchedule = serde_json::from_value(json).unwrap();
        assert_eq!(back, schedule);
    }

    #[test]
    fn save_input_defaults_and_trigger_run_record_serde() {
        // SaveScheduleInput：可选字段全部可省
        let input: SaveScheduleInput = serde_json::from_value(serde_json::json!({
            "pipelineId": "p1",
            "name": "每日日报",
            "triggerKind": "daily",
            "timeOfDay": "09:00"
        }))
        .unwrap();
        assert_eq!(input.id, None);
        assert_eq!(input.weekday, None);
        assert_eq!(input.day_offset, None);
        assert_eq!(input.catch_up, None);
        assert_eq!(input.enabled, None);

        let record = TriggerRunRecord {
            id: "t1".to_string(),
            schedule_id: "s1".to_string(),
            schedule_name: "每日日报".to_string(),
            pipeline_id: "p1".to_string(),
            planned_slot: "2026-12-07T09:00".to_string(),
            outcome: OUTCOME_SKIPPED.to_string(),
            detail: "错过触发时刻，补跑已关闭".to_string(),
            run_id: None,
            created_at: "x".to_string(),
        };
        let json = serde_json::to_value(&record).unwrap();
        assert_eq!(json["scheduleId"], "s1");
        assert_eq!(json["scheduleName"], "每日日报");
        assert_eq!(json["plannedSlot"], "2026-12-07T09:00");
        assert_eq!(json["outcome"], "skipped");
        assert!(json.get("runId").is_none(), "runId 缺省省略");
    }

    #[test]
    fn period_sources_default_all_true_and_serde() {
        let sources = PeriodSources::default();
        assert!(sources.diary && sources.todos && sources.notes);
        // 反序列化可省字段
        let parsed: PeriodSources =
            serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(parsed, sources);
        let json = serde_json::to_value(&sources).unwrap();
        assert_eq!(json["diary"], true);
        assert_eq!(json["todos"], true);
        assert_eq!(json["notes"], true);
    }

    #[test]
    fn period_context_serde_is_camel_case() {
        let ctx = PeriodContext {
            window_start_date: "2026-12-06".to_string(),
            window_end_date: "2026-12-06".to_string(),
            diary_target_date: Some("2026-12-06".to_string()),
            report_title: None,
            sources: PeriodSources::default(),
            catch_up: false,
        };
        let json = serde_json::to_value(&ctx).unwrap();
        assert_eq!(json["windowStartDate"], "2026-12-06");
        assert_eq!(json["diaryTargetDate"], "2026-12-06");
        assert!(json.get("reportTitle").is_none());
        let back: PeriodContext = serde_json::from_value(json).unwrap();
        assert_eq!(back, ctx);
    }

    #[test]
    fn slot_format_and_parse_roundtrip() {
        let slot = NaiveDateTime::parse_from_str("2026-12-07T09:05:00", "%Y-%m-%dT%H:%M:%S")
            .unwrap();
        let text = format_slot(slot);
        assert_eq!(text, "2026-12-07T09:05");
        assert_eq!(parse_slot(&text), Some(slot));
        assert_eq!(parse_slot("not-a-slot"), None);
        assert_eq!(parse_slot("2026-12-07 09:00"), None, "仅接受 T 分隔形态");
    }

    #[test]
    fn local_window_bounds_convert_to_utc_rfc3339() {
        // 固定本地日期（中国 +08:00 无 DST）：窗口 2026-12-06 全天
        let (start, end) = local_window_utc_bounds("2026-12-06", "2026-12-06").unwrap();
        let start_dt = DateTime::parse_from_rfc3339(&start).unwrap();
        let end_dt = DateTime::parse_from_rfc3339(&end).unwrap();
        // 本地 00:00 = UTC 前一天 16:00（+08:00）
        assert_eq!(start_dt.format("%Y-%m-%dT%H:%M").to_string(), "2026-12-05T16:00");
        assert_eq!(end_dt.format("%Y-%m-%dT%H:%M").to_string(), "2026-12-06T16:00");
        // 字典序成立（notes BETWEEN 依赖 UTC RFC3339 字典序 = 时间序）
        assert!(start < end);

        // 多日窗口含头含尾：end = 末日的次日 00:00
        let (start7, end12) = local_window_utc_bounds("2026-12-01", "2026-12-07").unwrap();
        let s = DateTime::parse_from_rfc3339(&start7).unwrap();
        let e = DateTime::parse_from_rfc3339(&end12).unwrap();
        assert_eq!(s.format("%Y-%m-%dT%H:%M").to_string(), "2026-11-30T16:00");
        assert_eq!(e.format("%Y-%m-%dT%H:%M").to_string(), "2026-12-07T16:00");

        // 毫秒边界换算与 RFC3339 一致
        let (ms_start, ms_end) = local_window_ms_bounds("2026-12-06", "2026-12-06").unwrap();
        assert_eq!(ms_start, start_dt.timestamp_millis());
        assert_eq!(ms_end, end_dt.timestamp_millis());

        // 非法日期拒绝
        assert!(matches!(
            local_window_utc_bounds("2026-12-06", "bad"),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn utc_display_localizes_or_passes_through() {
        // UTC 16:00 = 本地（+08:00）次日 00:00
        let text = utc_to_local_display("2026-12-05T16:00:00.000000Z");
        assert_eq!(text, "2026-12-06 00:00");
        // 非 RFC3339 原样返回（容错）
        assert_eq!(utc_to_local_display("nonsense"), "nonsense");
    }
}
