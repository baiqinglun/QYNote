//! Zotero 导入域（PRD D4/D5/D6，design.md §3.3）。
//!
//! 导入流程：payload 校验 → PDF 入资料库（`add_resource_from_path`）→
//! 文献元数据笔记（`create_note`，kind=long，R4 固定结构）→
//! （自动模式）复用管道编程入口后台跑默认管道。
//!
//! - 资源/笔记走既有写路径（含 pending 恢复协议），与 Tauri 命令同源；
//! - 自动模式任一前置条件缺失（管道不存在/步骤非法/AI 配置无效/已有运行）
//!   发 `skipped` 事件（带中文 reason，前端提示）并保留元数据笔记，
//!   不影响导入本身的成功响应；
//! - `handle_import` 是唯一生产入口（接收服务工作线程调用）；
//!   核心落库逻辑在 `import_item`（裸 Connection，可注入 tempdir 单测）。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::ai::agent::AbortRegistry;
use crate::error::{AppError, AppResult};
use crate::notes::model::{CreateNoteInput, NoteKind, NoteProperty};
use crate::notes::service as notes_service;
use crate::pipeline::executor::{
    self, AppProgressSink, AppStepDeps, JobSeedContext, PipelineRunSpec, PipelineRunningGuard,
};
use crate::pipeline::model::RUN_SOURCE_ZOTERO;
use crate::pipeline::store as pipeline_store;
use crate::resources::model::ResourceCategory;
use crate::resources::service as resources_service;
use crate::storage::library::{LibraryRuntime, LibraryState};
use crate::zotero::config::{load_zotero_config, ZoteroConfig};

/// 元数据笔记的固定标签后缀（PRD D6）。
pub const LITERATURE_TAG: &str = "文献";
pub const ZOTERO_TEMPLATE: &str = "Zotero 文献阅读.md";

/// 内置文献导入管道名（`ensure_literature_pipeline` 创建；
/// 自动模式未选默认管道时按该名称回退，PRD D5）。
pub const LITERATURE_PIPELINE_NAME: &str = "Zotero 文献导入";

const OLD_TEMPLATE: &str = "## 研究问题\n\n## 研究方法\n\n## 主要发现\n\n## 局限与启发\n";
const READING_TEMPLATE: &str = include_str!("literature.md");

pub fn ensure_literature_template(dir: &Path) -> AppResult<()> {
    use crate::templates::store::{get_template, upsert_template, TemplateUpsertInput};
    let file_name = if dir.join(ZOTERO_TEMPLATE).exists() {
        let previous = get_template(dir, ZOTERO_TEMPLATE)?;
        if previous.content.replace("\r\n", "\n") != OLD_TEMPLATE
            || previous.kind != NoteKind::Long
            || previous.tags != [LITERATURE_TAG]
        {
            return Ok(());
        }
        Some(previous.file_name)
    } else {
        None
    };
    upsert_template(
        dir,
        &TemplateUpsertInput {
            file_name,
            name: "Zotero 文献阅读".into(),
            kind: NoteKind::Long,
            tags: vec![LITERATURE_TAG.into()],
            content: READING_TEMPLATE.into(),
        },
    )?;
    Ok(())
}

pub fn ensure_literature_pipeline(
    conn: &mut rusqlite::Connection,
    templates_dir: &Path,
) -> AppResult<()> {
    use crate::pipeline::model::{PipelineStep, SavePipelineInput};
    const INITIALIZED: &str = "zotero_literature_defaults_initialized";
    if crate::sync::config::get_setting(conn, INITIALIZED).is_some() {
        if templates_dir.join(ZOTERO_TEMPLATE).is_file() {
            ensure_literature_template(templates_dir)?;
        }
        return Ok(());
    }
    ensure_literature_template(templates_dir)?;
    if !pipeline_store::list_pipelines(conn)?
        .iter()
        .any(|p| p.name == LITERATURE_PIPELINE_NAME)
    {
        pipeline_store::save_pipeline(
            conn,
            &SavePipelineInput {
                id: None,
                name: LITERATURE_PIPELINE_NAME.to_string(),
                steps: vec![
                    PipelineStep::PdfExtract,
                    PipelineStep::AiTemplate {
                        template_file_name: ZOTERO_TEMPLATE.to_string(),
                        extra_instruction: None,
                    },
                    PipelineStep::CreateNote {
                        kind: NoteKind::Long,
                        tags: vec![LITERATURE_TAG.to_string()],
                    },
                ],
            },
        )?;
    }
    crate::sync::config::save_setting(conn, INITIALIZED, "1")?;
    Ok(())
}

/// 导入完成后推送给前端的事件名，用于即时刷新笔记/标签/资料库缓存。
pub const ZOTERO_IMPORTED_EVENT: &str = "zotero://imported";

// ---------------------------------------------------------------------------
// payload 与结果（camelCase，插件侧契约）
// ---------------------------------------------------------------------------

/// Zotero 条目元数据（插件收集自 `item.getField` / `getCreators` / `getTags`）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ZoteroItemMeta {
    pub item_type: String,
    pub select_uri: String,
    pub publication: String,
    pub url: String,
    /// 条目标题（必填非空，PRD R2 校验分支）。
    pub title: String,
    /// 作者列表，每项 "Family, Given" 或纯名字字符串（原样保存）。
    #[serde(default)]
    pub creators: Vec<String>,
    /// 条目日期字段原文（Zotero 的 date，形如 "2023" 或 "2023-05-01"）。
    #[serde(default)]
    pub date: String,
    /// 摘要原文。
    #[serde(default)]
    pub abstract_note: String,
    /// DOI。
    #[serde(default)]
    pub doi: String,
    /// Zotero 标签原文（导入时追加「文献」固定标签）。
    #[serde(default)]
    pub tags: Vec<String>,
}

/// `POST /zotero/import` 请求体（design.md §1）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ZoteroImportPayload {
    pub item: ZoteroItemMeta,
    /// 第一个 PDF 附件的本机绝对路径；无附件/非 PDF 条目为空。
    #[serde(default)]
    pub pdf_path: Option<String>,
}

/// 导入结果（PRD R2 成功响应 `{ok:true, noteId, resourceId}`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub ok: bool,
    pub note_id: String,
    pub resource_id: Option<String>,
}

/// payload 校验（PRD R2）：title 必填非空；pdfPath 有值时必须存在且为 .pdf
/// 后缀（否则 `InvalidInput`，HTTP 侧落为 400 语义）。纯检查，不落库。
pub fn validate_payload(payload: &ZoteroImportPayload) -> AppResult<()> {
    if payload.item.title.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "条目标题不能为空（Zotero 条目缺少 title 字段）".to_string(),
        ));
    }
    if let Some(raw) = payload.pdf_path.as_deref() {
        let path = Path::new(raw.trim());
        if path.as_os_str().is_empty() || !path.is_file() {
            return Err(AppError::InvalidInput(format!(
                "PDF 附件路径不存在或不是文件: {}",
                raw.trim()
            )));
        }
        let is_pdf = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
        if !is_pdf {
            return Err(AppError::InvalidInput(format!(
                "附件不是 PDF 文件（仅支持 .pdf）: {}",
                raw.trim()
            )));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 核心导入（裸 Connection，tempdir 可测）
// ---------------------------------------------------------------------------

fn opening_links(item: &ZoteroItemMeta, resource_id: Option<&str>) -> Option<String> {
    let mut links = Vec::new();
    let select = item.select_uri.trim();
    if regex::Regex::new(r"^zotero://select/(?:library|groups/[0-9]+)/items/[A-Z0-9]{8}$")
        .expect("valid Zotero URI pattern")
        .is_match(select)
    {
        links.push(format!("[在 Zotero 中打开]({select})"));
    }
    if let Some(id) = resource_id {
        links.push(format!("[打开 PDF 原文](resource://{id})"));
    }
    let web = reqwest::Url::parse(item.url.trim())
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .or_else(|| {
            let doi = item
                .doi
                .trim()
                .strip_prefix("https://doi.org/")
                .unwrap_or(item.doi.trim());
            doi.starts_with("10.")
                .then(|| reqwest::Url::parse(&format!("https://doi.org/{doi}")).ok())
                .flatten()
        });
    if let Some(url) = web {
        let href = url.as_str().replace('(', "%28").replace(')', "%29");
        links.push(format!("[文献网页]({href})"));
    }
    (!links.is_empty()).then(|| links.join(" · "))
}

/// 元数据笔记正文（PRD R4 固定结构；无 PDF 时省略 PDF 行）。
/// 「Zotero 导入」为人类可读展示时间（本地时区，参照 ai/agent.rs 先例）。
/// `pub(crate)`：自动模式的管道种子（`JobSeedContext.metadata_note_md`）复用同一结构。
pub(crate) fn build_metadata_note(
    payload: &ZoteroImportPayload,
    resource_name: Option<&str>,
) -> String {
    let item = &payload.item;
    let mut lines = Vec::with_capacity(12);
    lines.push(format!("# 文献：{}", item.title.trim()));
    lines.push(String::new());
    lines.push(format!(
        "- **作者**：{}",
        item.creators
            .iter()
            .map(|c| c.trim())
            .filter(|c| !c.is_empty())
            .collect::<Vec<_>>()
            .join("、")
    ));
    lines.push(format!("- **年份**：{}", item.date.trim()));
    lines.push(format!("- **DOI**：{}", item.doi.trim()));
    lines.push(format!(
        "- **Zotero 导入**：{}",
        chrono::Local::now().format("%Y-%m-%d %H:%M")
    ));
    if let Some(name) = resource_name {
        lines.push(format!("- **PDF**：资料库《{name}》"));
    }
    lines.push(String::new());
    lines.push("## 摘要".to_string());
    lines.push(String::new());
    lines.push(item.abstract_note.trim().to_string());
    lines.join("\n")
}

/// 标签 = Zotero tags 原文 + 固定「文献」（顺序保留，`create_note` 内再做规范化）。
fn merged_tags(item: &ZoteroItemMeta) -> Vec<String> {
    let mut tags: Vec<String> = item
        .tags
        .iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    if !tags.iter().any(|t| t == LITERATURE_TAG) {
        tags.push(LITERATURE_TAG.to_string());
    }
    tags
}

fn item_properties(item: &ZoteroItemMeta) -> Vec<NoteProperty> {
    let year = item
        .date
        .split(|c: char| !c.is_ascii_digit())
        .find(|s| s.len() == 4)
        .unwrap_or(&item.date);
    [
        ("条目类型", "text", item.item_type.clone()),
        ("标题", "text", item.title.clone()),
        ("作者", "text", item.creators.join("、")),
        ("出版物", "text", item.publication.clone()),
        ("年份", "text", year.to_string()),
        ("DOI", "text", item.doi.clone()),
        ("网址", "url", item.url.clone()),
    ]
    .into_iter()
    .map(|(key, prop_type, value)| NoteProperty {
        key: key.to_string(),
        prop_type: prop_type.to_string(),
        value,
    })
    .collect()
}

/// 核心导入：PDF 入资料库 + 元数据笔记（design.md §3.3 第 1–3 步）。
///
/// 在 `LibraryState` 锁内调用（生产）或裸 Connection 上调用（测试）；
/// 资源入库与建笔记共用一把锁，保证两步同库一致。
/// 资源名 = `<条目标题>.pdf`，分类固定 `document`（现有枚举中最贴切者）。
pub fn import_item(
    conn: &mut rusqlite::Connection,
    notes_dir: &Path,
    resources_dir: &Path,
    payload: &ZoteroImportPayload,
) -> AppResult<ImportResult> {
    validate_payload(payload)?;
    let title = payload.item.title.trim().to_string();

    // 1. PDF → 资料库（有附件时；失败即整体失败，不建孤儿笔记）
    let resource_id = match payload.pdf_path.as_deref() {
        Some(raw) => {
            let source = PathBuf::from(raw.trim());
            let display_name = format!("{title}.pdf");
            let item = resources_service::add_resource_from_path(
                conn,
                resources_dir,
                &source,
                &display_name,
                Some(ResourceCategory::Document),
            )?;
            Some(item.id)
        }
        None => None,
    };

    // 2. 元数据笔记（kind=long，标题「文献：<标题>」，标签 = Zotero tags + 文献）
    let resource_name = payload.pdf_path.is_some().then(|| format!("{title}.pdf"));
    let body = build_metadata_note(payload, resource_name.as_deref());
    let content = match opening_links(&payload.item, resource_id.as_deref()) {
        Some(links) => format!("{links}\n\n{body}"),
        None => body,
    };
    let note = notes_service::create_note(
        conn,
        notes_dir,
        CreateNoteInput {
            kind: NoteKind::Long,
            title: format!("{LITERATURE_TAG}：{title}"),
            content: Some(content),
            tags: merged_tags(&payload.item),
            properties: item_properties(&payload.item),
        },
    )?;

    Ok(ImportResult {
        ok: true,
        note_id: note.summary.id,
        resource_id,
    })
}

// ---------------------------------------------------------------------------
// 生产入口：锁内导入 + 自动模式触发
// ---------------------------------------------------------------------------

/// 接收服务工作线程调用的生产入口（design.md §3.3）：
/// 短暂持 `LibraryState` 锁完成导入（文件 IO 在锁内但为单请求串行场景），
/// 随后（自动模式）后台触发默认管道。自动模式任一条件缺失仅记日志。
pub fn handle_import(app: &AppHandle, payload: ZoteroImportPayload) -> AppResult<ImportResult> {
    let result = {
        let state = app.state::<LibraryState>();
        let mut rt = lock_library(&state)?;
        let notes_dir = rt.paths.notes_dir.clone();
        let resources_dir = rt.paths.resources_dir.clone();
        import_item(&mut rt.conn, &notes_dir, &resources_dir, &payload)?
    };

    let _ = app.emit(ZOTERO_IMPORTED_EVENT, &result);
    maybe_spawn_auto_pipeline(app, &payload, &result);
    Ok(result)
}

/// 自动模式（PRD D5，2026-12-01 变更）：armed = `enabled && autoRunPipeline`；
/// 默认管道未选时按名称回退内置「Zotero 文献导入」。管道存在且步骤合法、
///（含 ai-template 时）AI 配置有效才执行——条件缺一发 `skipped` 事件
/// （带中文 reason，供前端提示）并保留元数据笔记；全局互斥沿用
/// `PipelineRunGuard`（进行中发 skipped 事件跳过本轮）。锁不可用仅记日志。
fn maybe_spawn_auto_pipeline(
    app: &AppHandle,
    payload: &ZoteroImportPayload,
    result: &ImportResult,
) {
    // skipped 统一出口：log + `zotero://imported` 事件（前端据此提示，元数据笔记保留）
    let emit_skipped = |reason: &str| {
        log::warn!("Zotero 自动管道：{reason}，跳过自动执行");
        let _ = app.emit(
            ZOTERO_IMPORTED_EVENT,
            serde_json::json!({
                "noteId": result.note_id,
                "status": "skipped",
                "reason": reason,
            }),
        );
    };
    // 前置开关（读配置 + 管道定义，短暂持锁）
    let Some(pdf_path) = payload
        .pdf_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return; // 无 PDF 条目没有管道处理对象
    };
    let (pipeline, run_guard_state, abort_registry) = {
        let state = app.state::<LibraryState>();
        let Ok(rt) = state.0.lock() else {
            log::warn!("Zotero 自动管道：库状态不可用，跳过自动执行");
            return;
        };
        let config: ZoteroConfig = load_zotero_config(&rt.conn);
        if !config.auto_mode_armed() {
            return;
        }
        // 管道解析：默认管道 id 非空 → 按 id 取；否则按名称回退内置管道
        let pipeline = match config
            .default_pipeline_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => pipeline_store::get_pipeline(&rt.conn, id).ok(),
            None => pipeline_store::list_pipelines(&rt.conn)
                .ok()
                .and_then(|list| {
                    list.into_iter()
                        .find(|p| p.name == LITERATURE_PIPELINE_NAME)
                }),
        };
        let Some(pipeline) = pipeline else {
            emit_skipped("默认管道不存在");
            return;
        };
        if let Err(err) = pipeline_store::validate_steps(&pipeline.steps) {
            log::warn!("Zotero 自动管道：步骤校验失败: {err}");
            emit_skipped("默认管道步骤非法");
            return;
        }
        if pipeline
            .steps
            .iter()
            .any(|s| matches!(s, crate::pipeline::model::PipelineStep::AiTemplate { .. }))
        {
            let ai_config = crate::ai::model::load_ai_config(&rt.conn);
            if let Err(err) = ai_config.validate() {
                log::warn!("Zotero 自动管道：AI 配置校验失败: {err}");
                emit_skipped("AI 配置无效");
                return;
            }
        }
        (
            pipeline,
            app.state::<crate::pipeline::executor::PipelineRunGuard>(),
            app.state::<AbortRegistry>(),
        )
    };

    // 全局互斥：已有运行进行中 → 本轮跳过（导入本身已成功，发事件提示）
    let running: PipelineRunningGuard = match executor::try_begin_run(&run_guard_state) {
        Ok(running) => running,
        Err(err) => {
            log::warn!("Zotero 自动管道：{err}");
            emit_skipped("已有管道运行中");
            return;
        }
    };

    let run_id = uuid::Uuid::new_v4().to_string();
    let abort_flag = abort_registry.register(&run_id);
    let resource_name = payload
        .pdf_path
        .is_some()
        .then(|| format!("{}.pdf", payload.item.title.trim()));
    let spec = PipelineRunSpec {
        run_id: run_id.clone(),
        pipeline,
        file_paths: vec![PathBuf::from(pdf_path)],
        // Zotero 运行记录标注来源（迁移 v16 pipeline_runs.source）
        job_context: Some(JobSeedContext {
            target_note_id: Some(result.note_id.clone()),
            existing_resource_id: result.resource_id.clone(),
            preferred_title: Some(format!("{LITERATURE_TAG}：{}", payload.item.title.trim())),
            extra_tags: merged_tags(&payload.item),
            properties: item_properties(&payload.item),
            metadata_context: Some(format!(
                "标题：{}\n作者：{}\n出版物：{}\n日期：{}\nDOI：{}\n网址：{}\n摘要：{}",
                payload.item.title,
                payload.item.creators.join("、"),
                payload.item.publication,
                payload.item.date,
                payload.item.doi,
                payload.item.url,
                payload.item.abstract_note
            )),
            resource_link_md: opening_links(&payload.item, result.resource_id.as_deref()),
            // R4 占位正文（与导入生成的元数据笔记同构）：create-note 与 AI 内容以分隔线共存
            metadata_note_md: Some(build_metadata_note(payload, resource_name.as_deref())),
        }),
        period_context: None,
        source: RUN_SOURCE_ZOTERO,
        schedule_id: None,
    };
    let completed_note_id = result.note_id.clone();
    let app_for_thread = app.clone();
    let run_id_in_thread = run_id.clone();
    log::info!("Zotero 自动管道启动：runId={run_id}");
    std::thread::spawn(move || {
        let deps = std::sync::Arc::new(AppStepDeps::new(app_for_thread.clone()));
        let sink = std::sync::Arc::new(AppProgressSink::new(app_for_thread.clone()));
        let registry = std::sync::Arc::new(executor::ExecutorRegistry::default_registry());
        let outcome = executor::run_pipeline(deps, registry, spec, abort_flag, sink);
        let _ = app_for_thread.emit(
            ZOTERO_IMPORTED_EVENT,
            serde_json::json!({
                "noteId": completed_note_id,
                "status": outcome.status,
            }),
        );
        app_for_thread
            .state::<AbortRegistry>()
            .unregister(&run_id_in_thread);
        drop(running);
        log::info!(
            "Zotero 自动管道结束：status={} ok={}/{}",
            outcome.status,
            outcome.ok_files,
            outcome.total_files
        );
    });
}

/// `LibraryState` 锁恢复（与 commands/pipeline.rs 同款文案）。
fn lock_library<'a>(
    state: &'a tauri::State<'_, LibraryState>,
) -> AppResult<std::sync::MutexGuard<'a, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))
}

// ---------------------------------------------------------------------------
// 测试：payload 校验全分支 + tempdir 假 PDF 导入断言
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipeline::pdf::{build_min_pdf, write_pdf};
    use crate::resources::service as resources_service;
    use crate::storage::db;

    fn setup(dir: &std::path::Path) -> (rusqlite::Connection, PathBuf, PathBuf) {
        let conn = rusqlite::Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        let notes_dir = dir.join("notes");
        let resources_dir = dir.join("resources");
        std::fs::create_dir_all(&notes_dir).unwrap();
        std::fs::create_dir_all(&resources_dir).unwrap();
        (conn, notes_dir, resources_dir)
    }

    #[test]
    fn default_literature_assets_are_created_once() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, _, _) = setup(dir.path());
        let templates = dir.path().join("templates");
        ensure_literature_pipeline(&mut conn, &templates).unwrap();
        let path = templates.join(ZOTERO_TEMPLATE);
        assert!(path.exists());
        let pipelines = pipeline_store::list_pipelines(&conn).unwrap();
        assert_eq!(pipelines.len(), 1);
        std::fs::write(&path, "custom").unwrap();
        ensure_literature_pipeline(&mut conn, &templates).unwrap();
        assert_eq!(std::fs::read_to_string(path).unwrap(), "custom");
        assert_eq!(pipeline_store::list_pipelines(&conn).unwrap().len(), 1);
    }

    #[test]
    fn upgrades_legacy_template_but_respects_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, _, _) = setup(dir.path());
        let templates = dir.path().join("templates");
        ensure_literature_pipeline(&mut conn, &templates).unwrap();
        let path = templates.join(ZOTERO_TEMPLATE);
        let old = crate::templates::frontmatter::compose(
            NoteKind::Long,
            &[LITERATURE_TAG.into()],
            OLD_TEMPLATE,
        );
        std::fs::write(&path, old).unwrap();
        ensure_literature_pipeline(&mut conn, &templates).unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("关键图与证据"));
        std::fs::remove_file(&path).unwrap();
        ensure_literature_pipeline(&mut conn, &templates).unwrap();
        assert!(!path.exists());
    }

    fn payload_with_pdf(title: &str, pdf_path: Option<PathBuf>) -> ZoteroImportPayload {
        ZoteroImportPayload {
            item: ZoteroItemMeta {
                title: title.to_string(),
                creators: vec!["Zhang, San".to_string(), "李四".to_string()],
                date: "2023-05-01".to_string(),
                abstract_note: "这是一篇测试论文的摘要。".to_string(),
                doi: "10.1234/test".to_string(),
                tags: vec!["机器学习".to_string()],
                item_type: "journalArticle".to_string(),
                select_uri: "zotero://select/library/items/ABCDEFGH".into(),
                publication: "Test Journal".to_string(),
                url: "https://example.com".to_string(),
            },
            pdf_path: pdf_path.map(|path| path.to_string_lossy().to_string()),
        }
    }

    // ---- payload 校验全分支 ----

    #[test]
    fn validate_rejects_empty_title() {
        let mut payload = payload_with_pdf("  ", None);
        assert!(matches!(
            validate_payload(&payload),
            Err(AppError::InvalidInput(_))
        ));
        payload.item.title = String::new();
        assert!(matches!(
            validate_payload(&payload),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn validate_rejects_missing_pdf_path() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("不存在.pdf");
        let payload = payload_with_pdf("标题", Some(missing));
        let err = validate_payload(&payload).unwrap_err();
        assert!(
            matches!(err, AppError::InvalidInput(ref m) if m.contains("不存在")),
            "{err}"
        );
    }

    #[test]
    fn validate_rejects_non_pdf_extension() {
        let dir = tempfile::tempdir().unwrap();
        let txt = dir.path().join("笔记.txt");
        std::fs::write(&txt, b"text").unwrap();
        let payload = payload_with_pdf("标题", Some(txt));
        let err = validate_payload(&payload).unwrap_err();
        assert!(
            matches!(err, AppError::InvalidInput(ref m) if m.contains("不是 PDF")),
            "{err}"
        );
    }

    #[test]
    fn validate_accepts_no_pdf_and_case_insensitive_pdf() {
        let dir = tempfile::tempdir().unwrap();
        // 无附件合法
        assert!(validate_payload(&payload_with_pdf("标题", None)).is_ok());

        // 大小写 .PDF 合法
        let upper = write_pdf(dir.path(), "论文.PDF", b"%PDF-1.4 fake");
        let payload = payload_with_pdf("标题", Some(upper));
        assert!(validate_payload(&payload).is_ok());
    }

    #[test]
    fn payload_parses_camel_case_json() {
        let raw = r#"{
            "item": {
                "title": "Deep Learning",
                "creators": ["Goodfellow, Ian"],
                "date": "2016",
                "abstractNote": "An introduction",
                "doi": "10.1/x",
                "tags": ["deep learning"]
            },
            "pdfPath": "C:\\paper.pdf"
        }"#;
        let payload: ZoteroImportPayload = serde_json::from_str(raw).unwrap();
        assert_eq!(payload.item.title, "Deep Learning");
        assert_eq!(payload.item.abstract_note, "An introduction");
        assert_eq!(payload.pdf_path.as_deref(), Some(r"C:\paper.pdf"));

        // 全字段可省略（缺省结构）
        let bare: ZoteroImportPayload = serde_json::from_str("{}").unwrap();
        assert!(bare.item.title.is_empty());
        assert_eq!(bare.pdf_path, None);
    }

    // ---- 导入处理：资源 + 笔记断言 ----

    #[test]
    fn import_with_pdf_creates_resource_and_metadata_note() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, notes_dir, resources_dir) = setup(dir.path());
        let pdf_path = write_pdf(
            dir.path(),
            "源文件.pdf",
            &build_min_pdf(b"BT /F1 12 Tf 72 720 Td (Hello) Tj ET\n"),
        );

        let payload = payload_with_pdf("测试论文", Some(pdf_path));
        let result = import_item(&mut conn, &notes_dir, &resources_dir, &payload).unwrap();

        assert!(result.ok);
        assert!(result.resource_id.is_some());
        let resource_id = result.resource_id.unwrap();

        // 资源：名称 = <标题>.pdf，分类 document，文件已落盘
        let items = resources_service::list_resources(&conn, None).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, resource_id);
        assert_eq!(items[0].name, "测试论文.pdf");
        assert_eq!(items[0].category, ResourceCategory::Document);
        assert!(resources_dir.join(format!("{resource_id}.pdf")).exists());

        // 笔记：kind=long，标题「文献：<标题>」，标签 = Zotero tags + 文献
        let note_id = result.note_id.clone();
        let detail = notes_service::get_note(&conn, &notes_dir, &note_id).unwrap();
        for (key, expected) in [
            ("条目类型", "journalArticle"),
            ("标题", "测试论文"),
            ("作者", "Zhang, San、李四"),
            ("出版物", "Test Journal"),
            ("年份", "2023"),
            ("DOI", "10.1234/test"),
            ("网址", "https://example.com"),
        ] {
            assert!(
                detail
                    .properties
                    .iter()
                    .any(|p| p.key == key && p.value == expected),
                "missing {key}"
            );
        }
        let (title, kind): (String, String) = conn
            .query_row(
                "SELECT title, kind FROM notes WHERE id = ?1",
                rusqlite::params![note_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(title, "文献：测试论文");
        assert_eq!(kind, "long");

        let mut stmt = conn
            .prepare(
                "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
                 WHERE nt.note_id = ?1 ORDER BY nt.rowid",
            )
            .unwrap();
        let tags: Vec<String> = stmt
            .query_map(rusqlite::params![note_id], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        drop(stmt);
        assert_eq!(tags, vec!["机器学习".to_string(), "文献".to_string()]);

        assert!(detail
            .content
            .contains("[在 Zotero 中打开](zotero://select/library/items/ABCDEFGH)"));
        assert!(detail
            .content
            .contains(&format!("[打开 PDF 原文](resource://{resource_id})")));

        // 正文：R4 固定结构（标题行/作者/年份/DOI/导入时间/PDF 引用/摘要）
        let content = std::fs::read_to_string(notes_dir.join(format!("{note_id}.md"))).unwrap();
        assert!(content.contains("# 文献：测试论文"), "{content}");
        assert!(
            content.contains("- **作者**：Zhang, San、李四"),
            "{content}"
        );
        assert!(content.contains("- **年份**：2023-05-01"), "{content}");
        assert!(content.contains("- **DOI**：10.1234/test"), "{content}");
        assert!(
            content.contains("- **PDF**：资料库《测试论文.pdf》"),
            "{content}"
        );
        assert!(
            content.contains("## 摘要") && content.contains("这是一篇测试论文的摘要。"),
            "{content}"
        );
        // 导入时间行存在且格式 yyyy-MM-dd HH:mm
        let import_line = content
            .lines()
            .find(|l| l.starts_with("- **Zotero 导入**："))
            .unwrap();
        let stamp = import_line.trim_start_matches("- **Zotero 导入**：").trim();
        assert_eq!(stamp.len(), 16, "应为 yyyy-MM-dd HH:mm: {stamp}");
        assert_eq!(&stamp[4..5], "-", "{stamp}");
    }

    #[test]
    fn import_without_pdf_creates_note_only() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, notes_dir, resources_dir) = setup(dir.path());

        let payload = payload_with_pdf("纯元数据条目", None);
        let result = import_item(&mut conn, &notes_dir, &resources_dir, &payload).unwrap();

        assert!(result.ok);
        assert_eq!(result.resource_id, None, "无 PDF 时不建资源");
        assert_eq!(
            resources_service::list_resources(&conn, None)
                .unwrap()
                .len(),
            0
        );

        let content =
            std::fs::read_to_string(notes_dir.join(format!("{}.md", result.note_id))).unwrap();
        assert!(content.contains("# 文献：纯元数据条目"));
        assert!(
            !content.contains("**PDF**"),
            "无 PDF 时省略 PDF 行: {content}"
        );
    }

    #[test]
    fn import_with_bad_pdf_path_fails_without_partial_writes() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, notes_dir, resources_dir) = setup(dir.path());
        let missing = dir.path().join("缺失.pdf");

        let payload = payload_with_pdf("标题", Some(missing));
        let err = import_item(&mut conn, &notes_dir, &resources_dir, &payload).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));

        // 400 语义：整体失败，不落资源也不落笔记
        assert_eq!(
            resources_service::list_resources(&conn, None)
                .unwrap()
                .len(),
            0
        );
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn import_dedupes_literature_tag_when_zotero_already_has_it() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, notes_dir, resources_dir) = setup(dir.path());
        let mut payload = payload_with_pdf("去重条目", None);
        payload.item.tags.push("文献".to_string());

        let result = import_item(&mut conn, &notes_dir, &resources_dir, &payload).unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
                 WHERE nt.note_id = ?1",
            )
            .unwrap();
        let tags: Vec<String> = stmt
            .query_map(rusqlite::params![result.note_id], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        drop(stmt);
        let lit_count = tags.iter().filter(|t| t.as_str() == "文献").count();
        assert_eq!(lit_count, 1, "「文献」标签不重复: {tags:?}");
    }
}
