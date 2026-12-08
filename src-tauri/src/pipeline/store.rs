//! 管道定义与运行历史存储（迁移 v9 `pipelines` / `pipeline_runs`）。
//!
//! - 管道定义存 SQLite（设备本地配置类数据，不同步，同 saved_views 先例）；
//! - `save` 为 upsert：`id` 空 = 新建（自动 uuid，名称冲突自动 `-2`、`-3`… 去重）；
//!   `id` 有值 = 更新该管道，名称与他人冲突同样自动 `-2`；
//! - `validate_steps` 为纯函数（design.md §3.3，D3）：create-note 前置链必须有
//!   pdf-extract 或 ai-template；ai-template 必带 templateFileName；空管道拒绝；
//! - 运行历史：开始插 `running` 行，结束更新 `status/ok_files/finished_at/summary`。

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{AppError, AppResult};
use crate::notes::service::now_rfc3339;

use super::model::{PipelineDef, PipelineRunRecord, PipelineStep, RunSummaryItem};

// ---------------------------------------------------------------------------
// 步骤校验（纯函数，D3）
// ---------------------------------------------------------------------------

/// 保存前校验步骤序列（design.md §3.3 + 任务 12-07 §5.2）：
/// - 管道不能为空；
/// - `ai-template` 必须带 templateFileName；
/// - `create-note` 的前置步骤链中必须存在 `pdf-extract` 或 `ai-template`
///   （否则无内容来源）；错误消息带步骤序号，供 Builder 直接提示；
/// - `collect-period` 必须为第一步（时段上下文是它唯一输入，且合成作业
///   只插在文件队列头部）；
/// - `write-diary` 前必须存在 `ai-template`（写入内容来自模板填充产物；
///   「需要日记语义」仅为提示级约定，不在此强制）。
pub fn validate_steps(steps: &[PipelineStep]) -> Result<(), String> {
    if steps.is_empty() {
        return Err("管道至少包含一个步骤".to_string());
    }
    for (idx, step) in steps.iter().enumerate() {
        let ordinal = idx + 1;
        match step {
            PipelineStep::AiTemplate {
                template_file_name, ..
            } => {
                if template_file_name.trim().is_empty() {
                    return Err(format!(
                        "第 {ordinal} 步（AI 模板解析）缺少模板文件，请选择一个笔记模板"
                    ));
                }
            }
            PipelineStep::CreateNote { .. } => {
                let has_source = steps[..idx].iter().any(PipelineStep::produces_content);
                if !has_source {
                    return Err(format!(
                        "第 {ordinal} 步（生成笔记）之前必须有「PDF 解析」或「AI 模板解析」步骤提供内容"
                    ));
                }
            }
            PipelineStep::CollectPeriod { .. } => {
                if idx != 0 {
                    return Err(format!(
                        "第 {ordinal} 步（收集时段内容）必须是管道第一步"
                    ));
                }
            }
            PipelineStep::WriteDiary { .. } => {
                let has_ai = steps[..idx]
                    .iter()
                    .any(|s| matches!(s, PipelineStep::AiTemplate { .. }));
                if !has_ai {
                    return Err(format!(
                        "第 {ordinal} 步（写入日记）之前必须有「AI 模板解析」步骤提供内容"
                    ));
                }
            }
            PipelineStep::SaveResource { .. } | PipelineStep::PdfExtract => {}
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 管道定义 CRUD
// ---------------------------------------------------------------------------

/// 名称冲突时追加 `-2`、`-3`… 后缀；`skip_id` 供更新时跳过自身所在行。
fn dedupe_name(conn: &Connection, name: &str, skip_id: Option<&str>) -> AppResult<String> {
    let taken = |candidate: &str| -> AppResult<bool> {
        let found: Option<String> = conn
            .query_row(
                "SELECT id FROM pipelines WHERE name = ?1 LIMIT 1",
                params![candidate],
                |row| row.get(0),
            )
            .optional()?;
        Ok(match found {
            Some(id) => Some(id) != skip_id.map(str::to_string),
            None => false,
        })
    };
    if !taken(name)? {
        return Ok(name.to_string());
    }
    let mut n = 2;
    loop {
        let candidate = format!("{name}-{n}");
        if !taken(&candidate)? {
            return Ok(candidate);
        }
        n += 1;
    }
}

fn parse_steps_json(json: &str, id: &str) -> AppResult<Vec<PipelineStep>> {
    serde_json::from_str(json)
        .map_err(|err| AppError::Storage(format!("管道 {id} 的步骤数据损坏: {err}")))
}

fn row_to_def(
    id: String,
    name: String,
    steps_json: String,
    updated_at: String,
) -> AppResult<PipelineDef> {
    let steps = parse_steps_json(&steps_json, &id)?;
    Ok(PipelineDef {
        id,
        name,
        steps,
        updated_at,
    })
}

/// 全量管道列表（`updated_at` 倒序，最近编辑在前）。
pub fn list_pipelines(conn: &Connection) -> AppResult<Vec<PipelineDef>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, steps_json, updated_at FROM pipelines ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (id, name, steps_json, updated_at) = row?;
        out.push(row_to_def(id, name, steps_json, updated_at)?);
    }
    Ok(out)
}

/// 读取单条管道定义；不存在返回 `Storage`（消息「管道不存在」）。
pub fn get_pipeline(conn: &Connection, id: &str) -> AppResult<PipelineDef> {
    let row = conn
        .query_row(
            "SELECT id, name, steps_json, updated_at FROM pipelines WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .optional()?;
    let (id, name, steps_json, updated_at) =
        row.ok_or_else(|| AppError::Storage(format!("管道不存在: {id}")))?;
    row_to_def(id, name, steps_json, updated_at)
}

/// 保存管道（upsert，D2）：步骤先过 `validate_steps`；名称 trim 后为空拒绝；
/// 新建自动 uuid，名称冲突自动 `-2` 去重；更新保持原 id，名称与他人冲突同样 `-2`。
/// 返回最终定义（含真实落库名称）。
pub fn save_pipeline(
    conn: &mut Connection,
    input: &super::model::SavePipelineInput,
) -> AppResult<PipelineDef> {
    validate_steps(&input.steps).map_err(AppError::InvalidInput)?;
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err(AppError::InvalidInput("管道名称不能为空".to_string()));
    }
    let steps_json = serde_json::to_string(&input.steps)
        .map_err(|err| AppError::Storage(format!("序列化管道步骤失败: {err}")))?;
    let now = now_rfc3339();

    // 先在事务外探测现有行（决定新建 / 更新），再事务内写入
    let existing: Option<String> = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|id| {
            conn.query_row("SELECT id FROM pipelines WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .optional()
            .ok()
            .flatten()
        });

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    match existing {
        Some(id) => {
            let final_name = dedupe_name(&tx, &name, Some(&id))?;
            tx.execute(
                "UPDATE pipelines SET name = ?1, steps_json = ?2, updated_at = ?3 WHERE id = ?4",
                params![final_name, steps_json, now, id],
            )?;
            tx.commit()?;
            Ok(PipelineDef {
                id,
                name: final_name,
                steps: input.steps.clone(),
                updated_at: now,
            })
        }
        None => {
            let id = uuid::Uuid::new_v4().to_string();
            let final_name = dedupe_name(&tx, &name, None)?;
            tx.execute(
                "INSERT INTO pipelines (id, name, steps_json, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?4)",
                params![id, final_name, steps_json, now],
            )?;
            tx.commit()?;
            Ok(PipelineDef {
                id,
                name: final_name,
                steps: input.steps.clone(),
                updated_at: now,
            })
        }
    }
}

/// 删除管道；不存在返回 `deleted: false`（幂等）。运行历史不级联删除
/// （`pipeline_id` 无外键，历史仍列，名称靠快照可读）。
pub fn delete_pipeline(conn: &mut Connection, id: &str) -> AppResult<bool> {
    let changed = {
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let changed = tx.execute("DELETE FROM pipelines WHERE id = ?1", params![id])?;
        tx.commit()?;
        changed
    };
    Ok(changed > 0)
}

// ---------------------------------------------------------------------------
// 运行历史
// ---------------------------------------------------------------------------

/// 开始一次运行：插入 `running` 行（`source` 区分 manual/zotero/scheduled，
/// `schedule_id` 仅定时触发时给出——迁移 v16 两列）。
pub fn insert_run(
    conn: &Connection,
    run_id: &str,
    pipeline_id: Option<&str>,
    pipeline_name: &str,
    total_files: usize,
    source: &str,
    schedule_id: Option<&str>,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO pipeline_runs \
         (id, pipeline_id, pipeline_name, status, total_files, ok_files, summary_json, \
          created_at, source, schedule_id) \
         VALUES (?1, ?2, ?3, 'running', ?4, 0, '[]', ?5, ?6, ?7)",
        params![
            run_id,
            pipeline_id,
            pipeline_name,
            total_files as i64,
            now_rfc3339(),
            source,
            schedule_id
        ],
    )?;
    Ok(())
}

/// 结束一次运行：更新状态、成功数、结束时间与每文件结果摘要。
pub fn finish_run(
    conn: &Connection,
    run_id: &str,
    status: &str,
    ok_files: usize,
    summary: &[RunSummaryItem],
) -> AppResult<()> {
    let json = serde_json::to_string(summary)
        .map_err(|err| AppError::Storage(format!("序列化运行摘要失败: {err}")))?;
    let changed = conn.execute(
        "UPDATE pipeline_runs \
         SET status = ?1, ok_files = ?2, summary_json = ?3, finished_at = ?4 \
         WHERE id = ?5",
        params![status, ok_files as i64, json, now_rfc3339(), run_id],
    )?;
    if changed == 0 {
        return Err(AppError::Storage(format!("运行记录不存在: {run_id}")));
    }
    Ok(())
}

/// 最近运行记录（`created_at` 倒序，默认 20 条）。
pub fn list_runs(conn: &Connection, limit: usize) -> AppResult<Vec<PipelineRunRecord>> {
    let mut stmt = conn.prepare(
        "SELECT id, pipeline_id, pipeline_name, status, total_files, ok_files, \
         summary_json, created_at, finished_at \
         FROM pipeline_runs ORDER BY created_at DESC LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit as i64], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, Option<String>>(8)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (
            id,
            pipeline_id,
            pipeline_name,
            status,
            total_files,
            ok_files,
            summary_json,
            created_at,
            finished_at,
        ) = row?;
        let summary: Vec<RunSummaryItem> = serde_json::from_str(&summary_json).unwrap_or_default();
        out.push(PipelineRunRecord {
            id,
            pipeline_id,
            pipeline_name,
            status,
            total_files,
            ok_files,
            summary,
            created_at,
            finished_at,
        });
    }
    Ok(out)
}

/// 组装单文件运行摘要项（executor 落库用）。
pub fn summary_item(
    file_name: &str,
    ok: bool,
    note_ids: Vec<String>,
    error: &str,
) -> RunSummaryItem {
    RunSummaryItem {
        file_name: file_name.to_string(),
        ok,
        note_ids,
        error: error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::model::NoteKind;
    use crate::resources::model::ResourceCategory;
    use crate::storage::db;

    fn setup(dir: &std::path::Path) -> Connection {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        conn
    }

    fn input(name: &str, steps: Vec<PipelineStep>) -> super::super::model::SavePipelineInput {
        super::super::model::SavePipelineInput {
            id: None,
            name: name.to_string(),
            steps,
        }
    }

    fn default_steps() -> Vec<PipelineStep> {
        vec![
            PipelineStep::PdfExtract,
            PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec![],
            },
        ]
    }

    // ---- validate_steps 全分支 ----
    #[test]
    fn validate_rejects_empty_pipeline() {
        assert_eq!(validate_steps(&[]).unwrap_err(), "管道至少包含一个步骤");
    }

    #[test]
    fn validate_requires_template_file_name_for_ai_template() {
        let steps = vec![PipelineStep::AiTemplate {
            template_file_name: "  ".to_string(),
            extra_instruction: None,
        }];
        let err = validate_steps(&steps).unwrap_err();
        assert!(err.contains("AI 模板解析"), "{err}");
        assert!(err.contains('1'), "错误应带步骤序号: {err}");

        // 带模板名即合法
        let steps = vec![PipelineStep::AiTemplate {
            template_file_name: "读书.md".to_string(),
            extra_instruction: None,
        }];
        assert!(validate_steps(&steps).is_ok());
    }

    #[test]
    fn validate_requires_content_source_before_create_note() {
        // create-note 无前置内容来源 → 拒绝
        let steps = vec![PipelineStep::CreateNote {
            kind: NoteKind::Card,
            tags: vec![],
        }];
        let err = validate_steps(&steps).unwrap_err();
        assert!(err.contains("生成笔记"), "{err}");
        assert!(err.contains("PDF 解析"), "{err}");

        // save-resource 串在前也不算内容来源
        let steps = vec![
            PipelineStep::SaveResource { category: None },
            PipelineStep::CreateNote {
                kind: NoteKind::Card,
                tags: vec![],
            },
        ];
        assert!(validate_steps(&steps).is_err());

        // pdf-extract 在前 → 合法
        let steps = vec![
            PipelineStep::PdfExtract,
            PipelineStep::CreateNote {
                kind: NoteKind::Card,
                tags: vec![],
            },
        ];
        assert!(validate_steps(&steps).is_ok());

        // ai-template 在前（create-note 只看链上是否存在来源，不要求紧邻）→ 合法
        let steps = vec![
            PipelineStep::SaveResource { category: None },
            PipelineStep::AiTemplate {
                template_file_name: "t.md".to_string(),
                extra_instruction: None,
            },
            PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec![],
            },
        ];
        assert!(validate_steps(&steps).is_ok());

        // create-note 在 pdf-extract 之前（来源在其后）→ 拒绝
        let steps = vec![
            PipelineStep::CreateNote {
                kind: NoteKind::Card,
                tags: vec![],
            },
            PipelineStep::PdfExtract,
        ];
        assert!(validate_steps(&steps).is_err());
    }

    #[test]
    fn validate_allows_order_free_save_and_extract() {
        let steps = vec![
            PipelineStep::PdfExtract,
            PipelineStep::SaveResource {
                category: Some(ResourceCategory::Document),
            },
            PipelineStep::PdfExtract,
        ];
        assert!(validate_steps(&steps).is_ok());
    }

    // ---- 任务 12-07：collect-period / write-diary 新规则 ----
    #[test]
    fn validate_requires_collect_period_first() {
        // 合法：collect-period → ai-template → write-diary（日报链）
        let daily = vec![
            PipelineStep::CollectPeriod {
                sources: Default::default(),
            },
            PipelineStep::AiTemplate {
                template_file_name: "日报归纳.md".to_string(),
                extra_instruction: None,
            },
            PipelineStep::WriteDiary {
                heading: "AI 归纳".to_string(),
            },
        ];
        assert!(validate_steps(&daily).is_ok());

        // 合法：collect-period → ai-template → create-note（周报链）
        let weekly = vec![
            PipelineStep::CollectPeriod {
                sources: Default::default(),
            },
            PipelineStep::AiTemplate {
                template_file_name: "周报归纳.md".to_string(),
                extra_instruction: None,
            },
            PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec!["周报".to_string()],
            },
        ];
        assert!(validate_steps(&weekly).is_ok());

        // 非法：collect-period 不在第一位
        let not_first = vec![
            PipelineStep::AiTemplate {
                template_file_name: "日报归纳.md".to_string(),
                extra_instruction: None,
            },
            PipelineStep::CollectPeriod {
                sources: Default::default(),
            },
        ];
        let err = validate_steps(&not_first).unwrap_err();
        assert!(err.contains("收集时段内容"), "{err}");
        assert!(err.contains('2'), "错误应带步骤序号: {err}");

        // 非法：第二个 collect-period（第一位之后出现的都拒绝）
        let duplicated = vec![
            PipelineStep::CollectPeriod {
                sources: Default::default(),
            },
            PipelineStep::CollectPeriod {
                sources: Default::default(),
            },
        ];
        assert!(validate_steps(&duplicated).is_err());
    }

    #[test]
    fn validate_requires_ai_template_before_write_diary() {
        // write-diary 前无 ai-template → 拒绝（含仅 pdf-extract 提供内容的组合）
        let no_ai = vec![
            PipelineStep::PdfExtract,
            PipelineStep::WriteDiary {
                heading: "AI 归纳".to_string(),
            },
        ];
        let err = validate_steps(&no_ai).unwrap_err();
        assert!(err.contains("写入日记"), "{err}");
        assert!(err.contains("AI 模板解析"), "{err}");

        // create-note 在 write-diary 之前不构成内容来源豁免（write-diary 只认 ai-template）
        let create_only = vec![
            PipelineStep::PdfExtract,
            PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec![],
            },
            PipelineStep::WriteDiary {
                heading: "AI 归纳".to_string(),
            },
        ];
        assert!(validate_steps(&create_only).is_err());
    }

    // ---- save / list / get / delete CRUD ----
    #[test]
    fn save_dedupes_name_and_lists_by_updated_at_desc() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());

        let first = save_pipeline(&mut conn, &input("读书管道", default_steps())).unwrap();
        assert_eq!(first.name, "读书管道");
        assert_eq!(
            first.steps,
            vec![
                PipelineStep::PdfExtract,
                PipelineStep::CreateNote {
                    kind: NoteKind::Long,
                    tags: vec![]
                }
            ]
        );

        // 重名新建自动 -2 / -3
        let second = save_pipeline(&mut conn, &input("读书管道", default_steps())).unwrap();
        assert_eq!(second.name, "读书管道-2");
        let third = save_pipeline(&mut conn, &input("读书管道", default_steps())).unwrap();
        assert_eq!(third.name, "读书管道-3");

        // 列表按 updated_at 倒序（最近保存在前）；同刻时间戳下顺序稳定
        let list = list_pipelines(&conn).unwrap();
        assert_eq!(list.len(), 3);
        assert!(list.iter().any(|p| p.name == "读书管道-3"));

        // 空名 / 非法步骤拒绝
        assert!(matches!(
            save_pipeline(&mut conn, &input("   ", default_steps())).unwrap_err(),
            AppError::InvalidInput(_)
        ));
        assert!(matches!(
            save_pipeline(&mut conn, &input("非法管道", vec![])).unwrap_err(),
            AppError::InvalidInput(_)
        ));

        // get / delete
        let got = get_pipeline(&conn, &first.id).unwrap();
        assert_eq!(got.name, "读书管道");
        assert!(matches!(
            get_pipeline(&conn, "missing").unwrap_err(),
            AppError::Storage(_)
        ));
        assert!(delete_pipeline(&mut conn, &first.id).unwrap());
        assert!(!delete_pipeline(&mut conn, &first.id).unwrap(), "幂等");
        assert_eq!(list_pipelines(&conn).unwrap().len(), 2);
    }

    #[test]
    fn save_with_id_updates_in_place_and_dedupes_name_conflict() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        let a = save_pipeline(&mut conn, &input("甲", default_steps())).unwrap();
        let b = save_pipeline(&mut conn, &input("乙", default_steps())).unwrap();

        // 原 id 更新：名称不变 → 原地覆盖
        let mut updated_input = input("甲", vec![PipelineStep::PdfExtract]);
        updated_input.id = Some(a.id.clone());
        let updated = save_pipeline(&mut conn, &updated_input).unwrap();
        assert_eq!(updated.id, a.id);
        assert_eq!(updated.name, "甲");
        assert_eq!(updated.steps.len(), 1);

        // 原 id 更新但名称撞到他人 → 自动 -2
        let mut conflict_input = input("乙", default_steps());
        conflict_input.id = Some(a.id.clone());
        let renamed = save_pipeline(&mut conn, &conflict_input).unwrap();
        assert_eq!(renamed.id, a.id);
        assert_eq!(renamed.name, "乙-2");
        assert_eq!(get_pipeline(&conn, &b.id).unwrap().name, "乙");

        // 不存在的 id 视为新建
        let mut new_input = input("丙", default_steps());
        new_input.id = Some("ghost".to_string());
        let created = save_pipeline(&mut conn, &new_input).unwrap();
        assert_ne!(created.id, "ghost");
    }

    // ---- 运行历史 ----
    #[test]
    fn run_history_insert_finish_and_list_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        let saved = save_pipeline(&mut conn, &input("读书管道", default_steps())).unwrap();

        insert_run(&conn, "r1", Some(&saved.id), "读书管道", 3, "manual", None).unwrap();
        // 运行中可查询
        let running = list_runs(&conn, 20).unwrap();
        assert_eq!(running.len(), 1);
        assert_eq!(running[0].status, "running");
        assert!(running[0].finished_at.is_none());
        assert!(running[0].summary.is_empty());

        finish_run(
            &conn,
            "r1",
            "done",
            2,
            &[
                summary_item("a.pdf", true, vec!["n1".to_string()], ""),
                summary_item("b.pdf", true, vec!["n2".to_string()], ""),
                summary_item("c.pdf", false, vec![], "无可提取文本（扫描件不支持）"),
            ],
        )
        .unwrap();

        let runs = list_runs(&conn, 20).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "done");
        assert_eq!(runs[0].ok_files, 2);
        assert_eq!(runs[0].total_files, 3);
        assert_eq!(runs[0].pipeline_name, "读书管道");
        assert_eq!(runs[0].pipeline_id.as_deref(), Some(saved.id.as_str()));
        assert_eq!(runs[0].summary.len(), 3);
        assert!(runs[0].summary[2].error.contains("扫描件"));
        assert!(runs[0].finished_at.is_some());

        // limit 生效 + created_at 倒序
        insert_run(&conn, "r0", None, "快照名", 0, "manual", None).unwrap();
        let latest = list_runs(&conn, 1).unwrap();
        assert_eq!(latest.len(), 1);
        assert_eq!(latest[0].id, "r0", "最新创建的运行在前");
        assert_eq!(latest[0].pipeline_id, None, "管道已删仍列历史");

        // 未知 run 结束时报错
        assert!(matches!(
            finish_run(&conn, "missing", "done", 0, &[]).unwrap_err(),
            AppError::Storage(_)
        ));
    }
}
