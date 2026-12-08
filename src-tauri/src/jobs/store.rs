//! 调度配置与触发历史存储（迁移 v16 `trigger_schedules` / `trigger_runs`）。
//!
//! - `save_schedule` 为 upsert：`id` 为 None/空白 = 新建（自动 uuid）；有值 = 更新
//!   该调度（保留 `last_slot` / `created_at`）；校验先行（先于任何读写）：
//!   name trim 非空、time_of_day `HH:MM` 正则 + 真实时刻、trigger_kind ∈ daily|weekly、
//!   weekly 必带 weekday 0–6 且 daily 必须 weekday 为 None、pipeline_id 必须存在；
//! - `trigger_runs` 只增改：触发时插行（outcome= fired/catch_up/skipped/failed），
//!   运行结束 `finish_trigger_run` 补写失败摘要；`schedule_id` 无外键，
//!   删调度后历史仍列（快照名保证可读）；
//! - `set_schedule_enabled` / `update_last_slot`：引擎处置路径（槽位一次性消费、
//!   关联管道缺失时自动停用）。

use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{AppError, AppResult};
use crate::notes::service::now_rfc3339;

use super::model::{
    SaveScheduleInput, TriggerRunRecord, TriggerSchedule, TRIGGER_DAILY, TRIGGER_WEEKLY,
};

// ---------------------------------------------------------------------------
// 校验（先于任何读写）
// ---------------------------------------------------------------------------

/// `HH:MM` 形状：`^\d{2}:\d{2}$`。
fn matches_time_shape(raw: &str) -> bool {
    Regex::new(r"^\d{2}:\d{2}$").is_ok_and(|re| re.is_match(raw))
}

/// time_of_day 校验：形状正则 + 真实时刻（HH 00–23、MM 00–59）。
fn validate_time_of_day(raw: &str) -> AppResult<()> {
    if !matches_time_shape(raw) {
        return Err(AppError::InvalidInput(format!(
            "触发时刻格式应为 HH:MM（收到「{raw}」）"
        )));
    }
    let (hh, mm) = raw.split_once(':').expect("shape checked");
    let hour: u32 = hh.parse().map_err(|_| {
        AppError::InvalidInput(format!("触发时刻小时非法（收到「{raw}」）"))
    })?;
    let minute: u32 = mm.parse().map_err(|_| {
        AppError::InvalidInput(format!("触发时刻分钟非法（收到「{raw}」）"))
    })?;
    if hour > 23 || minute > 59 {
        return Err(AppError::InvalidInput(format!(
            "触发时刻不是真实存在的时刻（收到「{raw}」）"
        )));
    }
    Ok(())
}

/// 调度入参全量校验：kind / weekday / time_of_day / pipeline_id 存在性。
pub(crate) fn validate_schedule_input(conn: &Connection, input: &SaveScheduleInput) -> AppResult<()> {
    if input.name.trim().is_empty() {
        return Err(AppError::InvalidInput("调度名称不能为空".to_string()));
    }
    match input.trigger_kind.as_str() {
        TRIGGER_DAILY => {
            if input.weekday.is_some() {
                return Err(AppError::InvalidInput(
                    "每日调度不应选择周几（weekday 仅每周调度使用）".to_string(),
                ));
            }
        }
        TRIGGER_WEEKLY => {
            let weekday = input.weekday.ok_or_else(|| {
                AppError::InvalidInput("每周调度必须选择周几（0=周一 … 6=周日）".to_string())
            })?;
            if weekday > 6 {
                return Err(AppError::InvalidInput(format!(
                    "周几取值应为 0–6（0=周一 … 6=周日，收到 {weekday}）"
                )));
            }
        }
        other => {
            return Err(AppError::InvalidInput(format!(
                "触发规则仅支持 daily / weekly（收到「{other}」）"
            )));
        }
    }
    validate_time_of_day(&input.time_of_day)?;
    let exists: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pipelines WHERE id = ?1)",
            params![input.pipeline_id.trim()],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(false);
    if !exists {
        return Err(AppError::InvalidInput(format!(
            "关联管道不存在: {}",
            input.pipeline_id
        )));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// trigger_schedules CRUD
// ---------------------------------------------------------------------------

fn row_to_schedule(
    id: String,
    pipeline_id: String,
    name: String,
    trigger_kind: String,
    time_of_day: String,
    weekday: Option<i64>,
    day_offset: i64,
    catch_up: i64,
    enabled: i64,
    last_slot: Option<String>,
    created_at: String,
    updated_at: String,
) -> TriggerSchedule {
    TriggerSchedule {
        id,
        pipeline_id,
        name,
        trigger_kind,
        time_of_day,
        weekday: weekday.map(|w| w.clamp(0, 255) as u8),
        day_offset: day_offset as i32,
        catch_up: catch_up != 0,
        enabled: enabled != 0,
        last_slot,
        created_at,
        updated_at,
    }
}

const SCHEDULE_COLUMNS: &str = "id, pipeline_id, name, trigger_kind, time_of_day, weekday, \
     day_offset, catch_up, enabled, last_slot, created_at, updated_at";

/// 全量调度列表（enabled 优先、created_at 升序，新建在后展示稳定）。
pub fn list_schedules(conn: &Connection) -> AppResult<Vec<TriggerSchedule>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {SCHEDULE_COLUMNS} FROM trigger_schedules \
         ORDER BY enabled DESC, created_at ASC"
    ))?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, Option<i64>>(5)?,
            row.get::<_, i64>(6)?,
            row.get::<_, i64>(7)?,
            row.get::<_, i64>(8)?,
            row.get::<_, Option<String>>(9)?,
            row.get::<_, String>(10)?,
            row.get::<_, String>(11)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (
            id,
            pipeline_id,
            name,
            trigger_kind,
            time_of_day,
            weekday,
            day_offset,
            catch_up,
            enabled,
            last_slot,
            created_at,
            updated_at,
        ) = row?;
        out.push(row_to_schedule(
            id,
            pipeline_id,
            name,
            trigger_kind,
            time_of_day,
            weekday,
            day_offset,
            catch_up,
            enabled,
            last_slot,
            created_at,
            updated_at,
        ));
    }
    Ok(out)
}

/// 读取单条调度；不存在返回 `None`（引擎容错路径用，命令层不存在时报错）。
pub fn get_schedule(conn: &Connection, id: &str) -> AppResult<Option<TriggerSchedule>> {
    let row = conn
        .query_row(
            &format!("SELECT {SCHEDULE_COLUMNS} FROM trigger_schedules WHERE id = ?1"),
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, String>(10)?,
                    row.get::<_, String>(11)?,
                ))
            },
        )
        .optional()?;
    Ok(row.map(
        |(
            id,
            pipeline_id,
            name,
            trigger_kind,
            time_of_day,
            weekday,
            day_offset,
            catch_up,
            enabled,
            last_slot,
            created_at,
            updated_at,
        )| {
            row_to_schedule(
                id,
                pipeline_id,
                name,
                trigger_kind,
                time_of_day,
                weekday,
                day_offset,
                catch_up,
                enabled,
                last_slot,
                created_at,
                updated_at,
            )
        },
    ))
}

/// 保存调度（upsert）：校验先行；`id` None/空白 = 新建（自动 uuid），
/// 有值且存在 = 更新（保留 last_slot / created_at），
/// 有值但不存在 = 视为新建（分配新 uuid，同 pipeline_save 语义）。
/// 返回最终定义。
pub fn save_schedule(
    conn: &mut Connection,
    input: &SaveScheduleInput,
) -> AppResult<TriggerSchedule> {
    validate_schedule_input(conn, input)?;
    let name = input.name.trim().to_string();
    let pipeline_id = input.pipeline_id.trim().to_string();
    let day_offset = input.day_offset.unwrap_or(-1);
    let catch_up = input.catch_up.unwrap_or(true);
    let enabled = input.enabled.unwrap_or(true);
    let weekday = input.weekday.map(i64::from);
    let now = now_rfc3339();

    let existing: Option<String> = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|id| {
            conn.query_row(
                "SELECT id FROM trigger_schedules WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten()
        });

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let id = match existing {
        Some(id) => {
            tx.execute(
                "UPDATE trigger_schedules SET pipeline_id = ?1, name = ?2, trigger_kind = ?3, \
                 time_of_day = ?4, weekday = ?5, day_offset = ?6, catch_up = ?7, enabled = ?8, \
                 updated_at = ?9 WHERE id = ?10",
                params![
                    pipeline_id,
                    name,
                    input.trigger_kind,
                    input.time_of_day,
                    weekday,
                    day_offset,
                    catch_up as i64,
                    enabled as i64,
                    now,
                    id
                ],
            )?;
            tx.commit()?;
            id
        }
        None => {
            let id = uuid::Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO trigger_schedules \
                 (id, pipeline_id, name, trigger_kind, time_of_day, weekday, day_offset, \
                  catch_up, enabled, last_slot, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?10, ?10)",
                params![
                    id,
                    pipeline_id,
                    name,
                    input.trigger_kind,
                    input.time_of_day,
                    weekday,
                    day_offset,
                    catch_up as i64,
                    enabled as i64,
                    now
                ],
            )?;
            tx.commit()?;
            id
        }
    };
    Ok(get_schedule(conn, &id)?.expect("schedule just written"))
}

/// 删除调度；不存在返回 `deleted: false`（幂等）。触发历史不级联删除
/// （`schedule_id` 无外键，历史仍列，名称靠快照可读）。
pub fn delete_schedule(conn: &mut Connection, id: &str) -> AppResult<bool> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let changed = tx.execute("DELETE FROM trigger_schedules WHERE id = ?1", params![id])?;
    tx.commit()?;
    Ok(changed > 0)
}

/// 更新启用开关（引擎「关联管道缺失自动停用」与前端启停共用）。
pub fn set_schedule_enabled(conn: &Connection, id: &str, enabled: bool) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE trigger_schedules SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
        params![enabled as i64, now_rfc3339(), id],
    )?;
    if changed == 0 {
        return Err(AppError::Storage(format!("调度不存在: {id}")));
    }
    Ok(())
}

/// 消费槽位：无论处置结果如何都推进 `last_slot`（槽位一次性消费，design §3）。
pub fn update_last_slot(conn: &Connection, id: &str, slot: &str) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE trigger_schedules SET last_slot = ?1, updated_at = ?2 WHERE id = ?3",
        params![slot, now_rfc3339(), id],
    )?;
    if changed == 0 {
        return Err(AppError::Storage(format!("调度不存在: {id}")));
    }
    Ok(())
}

/// 事务化消费槽位 + 写触发记录（引擎处置路径共用，design §3「槽位一次性消费」
/// 与历史落账原子化：任一失败整体回滚，避免「槽位已推进但历史缺行」中间态）。
/// 调度行不存在（并发删除）时回滚且报错，与 [`update_last_slot`] 语义一致。
#[allow(clippy::too_many_arguments)]
pub fn consume_slot_and_record(
    conn: &mut Connection,
    schedule_id: &str,
    slot: &str,
    trigger_run_id: &str,
    schedule_name: &str,
    pipeline_id: &str,
    outcome: &str,
    detail: &str,
    run_id: Option<&str>,
) -> AppResult<()> {
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let changed = tx.execute(
        "UPDATE trigger_schedules SET last_slot = ?1, updated_at = ?2 WHERE id = ?3",
        params![slot, now_rfc3339(), schedule_id],
    )?;
    if changed == 0 {
        return Err(AppError::Storage(format!("调度不存在: {schedule_id}")));
    }
    tx.execute(
        "INSERT INTO trigger_runs \
         (id, schedule_id, schedule_name, pipeline_id, planned_slot, outcome, detail, run_id, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            trigger_run_id,
            schedule_id,
            schedule_name,
            pipeline_id,
            slot,
            outcome,
            detail,
            run_id,
            now_rfc3339()
        ],
    )?;
    tx.commit()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// trigger_runs
// ---------------------------------------------------------------------------

/// 记录一次触发处置：`outcome` ∈ fired/catch_up/skipped/failed；
/// `run_id` 仅成功启动管道运行时给出（关联 pipeline_runs.id）。
/// （引擎处置现走事务化的 [`consume_slot_and_record`]；本函数保留为
/// 单条写入 API 供 store 测试与后续补录路径使用。）
#[allow(dead_code)]
pub fn insert_trigger_run(
    conn: &Connection,
    id: &str,
    schedule_id: &str,
    schedule_name: &str,
    pipeline_id: &str,
    planned_slot: &str,
    outcome: &str,
    detail: &str,
    run_id: Option<&str>,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO trigger_runs \
         (id, schedule_id, schedule_name, pipeline_id, planned_slot, outcome, detail, run_id, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            id,
            schedule_id,
            schedule_name,
            pipeline_id,
            planned_slot,
            outcome,
            detail,
            run_id,
            now_rfc3339()
        ],
    )?;
    Ok(())
}

/// 运行结束后补写触发记录的失败摘要（design §4：RunOutcome 非 done 时调用）。
pub fn finish_trigger_run(conn: &Connection, id: &str, detail: &str) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE trigger_runs SET detail = ?1 WHERE id = ?2",
        params![detail, id],
    )?;
    if changed == 0 {
        return Err(AppError::Storage(format!("触发记录不存在: {id}")));
    }
    Ok(())
}

/// 触发历史（`created_at` 倒序）：`schedule_id` 过滤可选，`limit` 默认 50。
pub fn list_trigger_runs(
    conn: &Connection,
    schedule_id: Option<&str>,
    limit: u32,
) -> AppResult<Vec<TriggerRunRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, schedule_id, schedule_name, pipeline_id, planned_slot, outcome, detail, \
         run_id, created_at FROM trigger_runs \
         WHERE (?1 IS NULL OR schedule_id = ?1) \
         ORDER BY created_at DESC LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![schedule_id, limit], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, Option<String>>(7)?,
            row.get::<_, String>(8)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (
            id,
            schedule_id,
            schedule_name,
            pipeline_id,
            planned_slot,
            outcome,
            detail,
            run_id,
            created_at,
        ) = row?;
        out.push(TriggerRunRecord {
            id,
            schedule_id,
            schedule_name,
            pipeline_id,
            planned_slot,
            outcome,
            detail,
            run_id,
            created_at,
        });
    }
    Ok(out)
}

/// `trigger_runs_list` 命令层的默认条数。
pub const DEFAULT_TRIGGER_RUNS_LIMIT: u32 = 50;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;

    fn setup(dir: &std::path::Path) -> Connection {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        conn
    }

    fn save_pipeline_row(conn: &mut Connection, id: &str, name: &str) {
        conn.execute(
            "INSERT INTO pipelines (id, name, steps_json, created_at, updated_at) \
             VALUES (?1, ?2, '[]', 'x', 'x')",
            params![id, name],
        )
        .unwrap();
    }

    fn daily_input(pipeline_id: &str) -> SaveScheduleInput {
        SaveScheduleInput {
            id: None,
            pipeline_id: pipeline_id.to_string(),
            name: "每日日报".to_string(),
            trigger_kind: TRIGGER_DAILY.to_string(),
            time_of_day: "09:00".to_string(),
            weekday: None,
            day_offset: Some(-1),
            catch_up: None,
            enabled: None,
        }
    }

    fn weekly_input(pipeline_id: &str) -> SaveScheduleInput {
        SaveScheduleInput {
            id: None,
            pipeline_id: pipeline_id.to_string(),
            name: "每周周报".to_string(),
            trigger_kind: TRIGGER_WEEKLY.to_string(),
            time_of_day: "18:00".to_string(),
            weekday: Some(4),
            day_offset: None,
            catch_up: Some(false),
            enabled: Some(true),
        }
    }

    // ---- save / list / get / delete CRUD ----
    #[test]
    fn save_upsert_defaults_and_delete_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        save_pipeline_row(&mut conn, "p1", "日报管道");

        // 新建：缺省 day_offset=-1、catch_up/enabled=true、last_slot NULL
        let created = save_schedule(&mut conn, &daily_input("p1")).unwrap();
        assert_eq!(created.name, "每日日报");
        assert_eq!(created.day_offset, -1);
        assert!(created.catch_up && created.enabled);
        assert_eq!(created.last_slot, None);
        assert!(uuid::Uuid::parse_str(&created.id).is_ok());

        // weekly：weekday 保留、catch_up=false
        let weekly = save_schedule(&mut conn, &weekly_input("p1")).unwrap();
        assert_eq!(weekly.weekday, Some(4));
        assert!(!weekly.catch_up);

        // 列表（enabled DESC, created_at ASC）
        let list = list_schedules(&conn).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, created.id);

        // get
        let got = get_schedule(&conn, &created.id).unwrap().unwrap();
        assert_eq!(got, created);
        assert!(get_schedule(&conn, "missing").unwrap().is_none());

        // 更新：id 命中 → 原地更新，created_at / last_slot 保留
        update_last_slot(&conn, &created.id, "2026-12-06T09:00").unwrap();
        let mut edit = daily_input("p1");
        edit.id = Some(created.id.clone());
        edit.name = "每日日报（改）".to_string();
        edit.time_of_day = "10:30".to_string();
        let updated = save_schedule(&mut conn, &edit).unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.name, "每日日报（改）");
        assert_eq!(updated.time_of_day, "10:30");
        assert_eq!(updated.last_slot.as_deref(), Some("2026-12-06T09:00"), "更新保留 last_slot");
        assert_eq!(updated.created_at, created.created_at, "更新保留 created_at");

        // 不存在的 id 视为新建
        let mut ghost = daily_input("p1");
        ghost.id = Some("ghost".to_string());
        let fresh = save_schedule(&mut conn, &ghost).unwrap();
        assert_ne!(fresh.id, "ghost");

        // delete：命中 true、重复 false（幂等）；触发历史不级联
        assert!(delete_schedule(&mut conn, &created.id).unwrap());
        assert!(!delete_schedule(&mut conn, &created.id).unwrap());
        assert_eq!(list_schedules(&conn).unwrap().len(), 2);

        // 启停开关
        set_schedule_enabled(&conn, &weekly.id, false).unwrap();
        assert!(!get_schedule(&conn, &weekly.id).unwrap().unwrap().enabled);
        assert!(matches!(
            set_schedule_enabled(&conn, "missing", true).unwrap_err(),
            AppError::Storage(_)
        ));
    }

    // ---- 校验矩阵（非法输入先于任何读写拒绝）----
    #[test]
    fn validation_matrix_rejects_invalid_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        save_pipeline_row(&mut conn, "p1", "日报管道");

        let bad_cases: Vec<SaveScheduleInput> = vec![
            // 空名
            SaveScheduleInput {
                name: "  ".to_string(),
                ..daily_input("p1")
            },
            // 非法 trigger_kind
            SaveScheduleInput {
                trigger_kind: "hourly".to_string(),
                ..daily_input("p1")
            },
            // daily 带 weekday
            SaveScheduleInput {
                weekday: Some(1),
                ..daily_input("p1")
            },
            // weekly 缺 weekday
            SaveScheduleInput {
                weekday: None,
                ..weekly_input("p1")
            },
            // weekly weekday 越界
            SaveScheduleInput {
                weekday: Some(7),
                ..weekly_input("p1")
            },
            // time_of_day 形状非法
            SaveScheduleInput {
                time_of_day: "9:00".to_string(),
                ..daily_input("p1")
            },
            SaveScheduleInput {
                time_of_day: "09:00:00".to_string(),
                ..daily_input("p1")
            },
            // time_of_day 时刻非法
            SaveScheduleInput {
                time_of_day: "24:00".to_string(),
                ..daily_input("p1")
            },
            SaveScheduleInput {
                time_of_day: "09:60".to_string(),
                ..daily_input("p1")
            },
            // pipeline_id 不存在
            daily_input("ghost"),
        ];
        for bad in bad_cases {
            let err = save_schedule(&mut conn, &bad).unwrap_err();
            assert!(
                matches!(err, AppError::InvalidInput(_)),
                "应为 InvalidInput: {err:?}（name={} kind={} tod={})",
                bad.name,
                bad.trigger_kind,
                bad.time_of_day
            );
        }
        assert_eq!(
            list_schedules(&conn).unwrap().len(),
            0,
            "校验失败不落任何行"
        );
    }

    // ---- 触发历史 ----
    #[test]
    fn trigger_runs_insert_finish_list_and_schedule_filter() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        save_pipeline_row(&mut conn, "p1", "日报管道");
        let s1 = save_schedule(&mut conn, &daily_input("p1")).unwrap();
        let s2 = save_schedule(&mut conn, &weekly_input("p1")).unwrap();

        insert_trigger_run(
            &conn, "t1", &s1.id, "每日日报", "p1", "2026-12-06T09:00", "fired", "", Some("r1"),
        )
        .unwrap();
        insert_trigger_run(
            &conn, "t2", &s1.id, "每日日报", "p1", "2026-12-07T09:00", "failed",
            "请先在偏好设置中填写 API Key", None,
        )
        .unwrap();
        insert_trigger_run(
            &conn, "t3", &s2.id, "每周周报", "p1", "2026-12-04T18:00", "skipped",
            "错过触发时刻，补跑已关闭", None,
        )
        .unwrap();

        // 全量倒序
        let all = list_trigger_runs(&conn, None, DEFAULT_TRIGGER_RUNS_LIMIT).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].id, "t3", "created_at 同刻时按插入序倒序稳定");
        assert_eq!(all[2].outcome, "fired");

        // 按调度过滤
        let of_s1 = list_trigger_runs(&conn, Some(&s1.id), 50).unwrap();
        assert_eq!(of_s1.len(), 2);
        assert!(of_s1.iter().all(|r| r.schedule_id == s1.id));

        // limit 生效
        assert_eq!(list_trigger_runs(&conn, None, 1).unwrap().len(), 1);

        // finish_trigger_run 补写摘要
        finish_trigger_run(&conn, "t1", "运行失败：全部文件处理失败").unwrap();
        let t1 = list_trigger_runs(&conn, Some(&s1.id), 50)
            .unwrap()
            .into_iter()
            .find(|r| r.id == "t1")
            .unwrap();
        assert_eq!(t1.outcome, "fired", "outcome 不变，仅补 detail");
        assert_eq!(t1.run_id.as_deref(), Some("r1"));
        assert!(t1.detail.contains("失败"));
        assert!(matches!(
            finish_trigger_run(&conn, "missing", "x").unwrap_err(),
            AppError::Storage(_)
        ));

        // 删调度后历史仍列（无外键）
        delete_schedule(&mut conn, &s1.id).unwrap();
        assert_eq!(list_trigger_runs(&conn, None, 50).unwrap().len(), 3);
    }

    // ---- 事务化消费槽位 + 写触发记录（引擎处置路径）----
    #[test]
    fn consume_slot_and_record_atomic_and_missing_schedule_rolls_back() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        save_pipeline_row(&mut conn, "p1", "日报管道");
        let s1 = save_schedule(&mut conn, &daily_input("p1")).unwrap();

        // 正常：槽位推进 + 历史落账同事务生效
        consume_slot_and_record(
            &mut conn, &s1.id, "2026-12-06T09:00", "t10", "每日日报", "p1", "fired", "", Some("r10"),
        )
        .unwrap();
        assert_eq!(
            get_schedule(&conn, &s1.id).unwrap().unwrap().last_slot.as_deref(),
            Some("2026-12-06T09:00")
        );
        let runs = list_trigger_runs(&conn, Some(&s1.id), 50).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].planned_slot, "2026-12-06T09:00");

        // 调度不存在：整体回滚，不落历史行
        let err = consume_slot_and_record(
            &mut conn, "ghost", "2026-12-07T09:00", "t11", "每日日报", "p1", "fired", "", None,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::Storage(_)));
        assert_eq!(
            list_trigger_runs(&conn, None, 50).unwrap().len(),
            1,
            "回滚后不得残留触发记录"
        );
    }
}
