//! 流程管道执行引擎（PRD D7 / design.md §3.1–§3.4）。
//!
//! 编排模型：文件队列 `Arc<Mutex<VecDeque<..>>>` + 手写 2 个工作线程
//! （不引 tokio 直依赖，参照 sync/engine 的做法）；逐文件逐步骤执行，
//! 步骤按序传递 `FileJob`（textBuf / filledContent 等中间产物累积在 job 上）。
//!
//! - 失败隔离：单文件某步骤失败 → 该文件 `Failed(原因，含步骤类型)`，
//!   跳过其后续步骤，其余文件不受影响；已产生的中间产物不回滚（§3.4）；
//! - 中止：`AbortRegistry` 同款 AtomicBool，检查点在每个步骤边界——
//!   当前步骤跑完即停（run 状态 `aborted`），未执行文件保持 pending；
//! - 进度：`pipeline://progress` 事件（camelCase 负载）
//!   `{ runId, fileName, stepIndex, stepType, state: "queued"|"running"|"ok"|"failed",
//!      okFiles, totalFiles, message }`；另有一条**运行级收尾事件**
//!   （`fileName = ""`、`stepType = "run"`、`state = done|aborted|failed`）供前端
//!   感知整次运行结束；
//! - 运行落库：开始插 `pipeline_runs(running)` 行，结束更新
//!   `status/ok_files/finished_at/summary`；
//! - 全局互斥：`PipelineRunGuard`（同 SyncRunGuard 先例），进行中再触发 → `InvalidInput`。
//!
//! 与 Tauri 解耦：`StepDeps` 抽象库内操作（生产实现短暂持 `LibraryState` 锁，
//! 测试注入裸 Connection），`ProgressSink` 抽象事件推送，`LlmCaller` 抽象 LLM——
//! 全流程可注入假实现做单测。

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::ai::consolidate;
use crate::ai::model::AiConfig;
use crate::diary;
use crate::error::{AppError, AppResult};
use crate::jobs::model::{
    local_window_ms_bounds, local_window_utc_bounds, utc_to_local_display, PeriodContext,
    PeriodSources,
};
use crate::notes::model::{CreateNoteInput, NoteProperty, SaveInput};
use crate::notes::service as notes_service;
use crate::resources::model::ResourceCategory;
use crate::resources::service as resources_service;
use crate::storage::library::LibraryState;
use crate::templates::store::{self as templates_store, NoteTemplate};
use crate::todos;

use super::model::{
    PipelineDef, PipelineStep, RunSummaryItem, STEP_AI_TEMPLATE, STEP_COLLECT_PERIOD,
    STEP_CREATE_NOTE, STEP_PDF_EXTRACT, STEP_SAVE_RESOURCE, STEP_WRITE_DIARY,
};
use super::{pdf, store};

/// 进度事件名（design.md §2）。
pub const PIPELINE_PROGRESS_EVENT: &str = "pipeline://progress";

/// 文件级并发上限（PRD D7）。
const MAX_WORKERS: usize = 2;

// ---------------------------------------------------------------------------
// 进度事件与运行结果
// ---------------------------------------------------------------------------

/// `pipeline://progress` 事件负载（camelCase）。
/// `state`：文件级为 queued | running | ok | failed；运行级收尾事件
/// （`fileName` 空、`stepType = "run"`）为 done | aborted | failed。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PipelineProgress {
    pub run_id: String,
    pub file_name: String,
    pub step_index: usize,
    pub step_type: String,
    pub state: String,
    pub ok_files: usize,
    pub total_files: usize,
    pub message: String,
}

/// 一次运行的最终结果（`pipeline_runs` 结束行的内存形态）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunOutcome {
    /// done | aborted | failed
    pub status: String,
    pub total_files: usize,
    pub ok_files: usize,
}

/// 事件推送抽象：生产实现走 `app.emit`，测试收集到内存缓冲。
pub trait ProgressSink: Send + Sync {
    fn emit(&self, progress: PipelineProgress);
}

/// 生产实现：`pipeline://progress` 事件推送。
pub struct AppProgressSink {
    app: AppHandle,
}

impl AppProgressSink {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl ProgressSink for AppProgressSink {
    fn emit(&self, progress: PipelineProgress) {
        if let Ok(value) = serde_json::to_value(&progress) {
            let _ = self.app.emit(PIPELINE_PROGRESS_EVENT, value);
        }
    }
}

// ---------------------------------------------------------------------------
// 库内操作抽象（生产：LibraryState 短锁；测试：裸 Connection）
// ---------------------------------------------------------------------------

/// 步骤执行所需的库内操作 + 运行历史落库。
pub trait StepDeps: Send + Sync {
    /// 新建笔记，返回笔记 id。
    fn create_note(&self, input: CreateNoteInput) -> AppResult<String>;
    /// 原地更新既有笔记（Zotero 自动解析场景：把模板解析正文写回导入的文献笔记）。
    fn update_note_in_place(
        &self,
        note_id: &str,
        title: Option<&str>,
        content: String,
        tags: Vec<String>,
        properties: Vec<NoteProperty>,
    ) -> AppResult<String>;
    /// 原件导入资料库，返回资源 id。
    fn import_resource(
        &self,
        source_path: &Path,
        display_name: &str,
        category: Option<ResourceCategory>,
    ) -> AppResult<String>;
    /// 按模板文件名（含 `.md`）读取笔记模板。
    fn load_template(&self, file_name: &str) -> AppResult<NoteTemplate>;
    /// 读取并校验 AI 配置。
    fn ai_config(&self) -> AppResult<AiConfig>;
    /// 运行开始：插入 `running` 行（`source` 区分 manual/zotero/scheduled，
    /// `schedule_id` 仅定时触发时关联调度）。
    fn begin_run(
        &self,
        run_id: &str,
        pipeline_id: Option<&str>,
        pipeline_name: &str,
        total_files: usize,
        source: &str,
        schedule_id: Option<&str>,
    ) -> AppResult<()>;
    /// 运行结束：更新状态与摘要。
    fn finish_run(
        &self,
        run_id: &str,
        status: &str,
        ok_files: usize,
        summary: &[RunSummaryItem],
    ) -> AppResult<()>;
    /// 收集时段内容（collect-period，任务 12-07 §5.2）：按时间窗与来源开关
    /// 汇总日记 / 已完成待办 / 笔记动态；无内容的来源返回 `None`。
    fn collect_period(&self, context: &PeriodContext, sources: &PeriodSources)
        -> AppResult<CollectedPeriod>;
    /// 写日记小节（write-diary）：目标日日记的 `## {heading}` 小节存在则整节
    /// 替换，否则文末追加（不破坏用户原文）。
    fn write_diary_section(&self, date: &str, heading: &str, section_md: &str) -> AppResult<()>;
}

/// 生产实现：每次调用各自短暂持 `LibraryState` 锁（跨线程安全，不跨 await 持锁）。
pub struct AppStepDeps {
    app: AppHandle,
}

impl AppStepDeps {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl StepDeps for AppStepDeps {
    // 各方法内先绑定 State（borrow 落在方法作用域），短暂持锁、不跨 await
    fn create_note(&self, input: CreateNoteInput) -> AppResult<String> {
        let state = self.app.state::<LibraryState>();
        let mut rt = state
            .0
            .lock()
            .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
        let notes_dir = rt.paths.notes_dir.clone();
        notes_service::create_note(&mut rt.conn, &notes_dir, input).map(|detail| detail.summary.id)
    }

    fn update_note_in_place(
        &self,
        note_id: &str,
        title: Option<&str>,
        content: String,
        tags: Vec<String>,
        properties: Vec<NoteProperty>,
    ) -> AppResult<String> {
        let state = self.app.state::<LibraryState>();
        let mut rt = state
            .0
            .lock()
            .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
        let notes_dir = rt.paths.notes_dir.clone();
        update_note_in_place_conn(
            &mut rt.conn,
            &notes_dir,
            note_id,
            title,
            content,
            tags,
            properties,
        )
    }

    fn import_resource(
        &self,
        source_path: &Path,
        display_name: &str,
        category: Option<ResourceCategory>,
    ) -> AppResult<String> {
        let state = self.app.state::<LibraryState>();
        let mut rt = state
            .0
            .lock()
            .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
        let resources_dir = rt.paths.resources_dir.clone();
        resources_service::add_resource_from_path(
            &mut rt.conn,
            &resources_dir,
            source_path,
            display_name,
            category,
        )
        .map(|item| item.id)
    }

    fn load_template(&self, file_name: &str) -> AppResult<NoteTemplate> {
        let state = self.app.state::<LibraryState>();
        let rt = state
            .0
            .lock()
            .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
        templates_store::get_template(&rt.paths.templates_dir, file_name)
    }

    fn ai_config(&self) -> AppResult<AiConfig> {
        let state = self.app.state::<LibraryState>();
        let rt = state
            .0
            .lock()
            .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
        let config = crate::ai::model::load_ai_config(&rt.conn);
        config.validate()?;
        Ok(config)
    }

    fn begin_run(
        &self,
        run_id: &str,
        pipeline_id: Option<&str>,
        pipeline_name: &str,
        total_files: usize,
        source: &str,
        schedule_id: Option<&str>,
    ) -> AppResult<()> {
        let state = self.app.state::<LibraryState>();
        let rt = state
            .0
            .lock()
            .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
        store::insert_run(
            &rt.conn,
            run_id,
            pipeline_id,
            pipeline_name,
            total_files,
            source,
            schedule_id,
        )
    }

    fn finish_run(
        &self,
        run_id: &str,
        status: &str,
        ok_files: usize,
        summary: &[RunSummaryItem],
    ) -> AppResult<()> {
        let state = self.app.state::<LibraryState>();
        let rt = state
            .0
            .lock()
            .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
        store::finish_run(&rt.conn, run_id, status, ok_files, summary)
    }

    fn collect_period(
        &self,
        context: &PeriodContext,
        sources: &PeriodSources,
    ) -> AppResult<CollectedPeriod> {
        // 短锁只取路径；notes 查询在回调内再次短暂持锁
        let (diary_dir, todos_dir) = {
            let state = self.app.state::<LibraryState>();
            let rt = state
                .0
                .lock()
                .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
            (rt.paths.diary_dir.clone(), rt.paths.todos_dir.clone())
        };
        collect_period_impl(&diary_dir, &todos_dir, |start, end| {
            let state = self.app.state::<LibraryState>();
            let rt = state
                .0
                .lock()
                .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
            notes_service::list_notes_in_window(&rt.conn, start, end)
        }, context, sources)
    }

    fn write_diary_section(&self, date: &str, heading: &str, section_md: &str) -> AppResult<()> {
        let state = self.app.state::<LibraryState>();
        let rt = state
            .0
            .lock()
            .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))?;
        let diary_dir = rt.paths.diary_dir.clone();
        write_diary_section_at(&diary_dir, date, heading, section_md)
    }
}

// ---------------------------------------------------------------------------
// 文件作业与执行器
// ---------------------------------------------------------------------------

/// 文件级状态：Pending（排队）/ Running(步骤下标) / Ok / Failed(原因)。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobState {
    Pending,
    Running(usize),
    Ok,
    Failed(String),
}

/// Zotero 等调用方传入的初始上下文：支持就地更新已有文献笔记、复用已导入 PDF 并保留元数据/属性。
#[derive(Debug, Clone, Default)]
pub struct JobSeedContext {
    pub target_note_id: Option<String>,
    pub existing_resource_id: Option<String>,
    pub preferred_title: Option<String>,
    pub extra_tags: Vec<String>,
    pub properties: Vec<NoteProperty>,
    pub metadata_context: Option<String>,
    pub resource_link_md: Option<String>,
    /// 文献元数据区正文（R4 固定结构）。create-note 时置于 AI 填充内容之上，
    /// 以 `\n\n---\n\n` 分隔线共存（PRD D4 最终态）；None 保持原行为。
    pub metadata_note_md: Option<String>,
}

/// 在已持有连接时原地更新笔记正文并合并标签/属性（bump_version = false）。
pub(crate) fn update_note_in_place_conn(
    conn: &mut rusqlite::Connection,
    notes_dir: &Path,
    note_id: &str,
    title: Option<&str>,
    content: String,
    tags: Vec<String>,
    properties: Vec<NoteProperty>,
) -> AppResult<String> {
    let existing = notes_service::get_note(conn, notes_dir, note_id)?;
    let mut merged_tags = existing.tags.clone();
    for tag in tags {
        let trimmed = tag.trim().to_string();
        if !trimmed.is_empty() && !merged_tags.contains(&trimmed) {
            merged_tags.push(trimmed);
        }
    }
    let mut next_properties = existing.properties.clone();
    for property in properties {
        if !next_properties.iter().any(|p| p.key == property.key) {
            next_properties.push(property);
        }
    }
    let next_title = title
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or(existing.summary.title);
    notes_service::save_note(
        conn,
        notes_dir,
        SaveInput {
            id: existing.summary.id.clone(),
            base_version: existing.summary.save_version,
            title: next_title,
            kind: existing.summary.kind,
            status: Some(existing.summary.status),
            content,
            tags: merged_tags,
            properties: Some(next_properties),
            change_summary: Some("按管道解析 PDF".into()),
            bump_version: true,
        },
    )?;
    Ok(existing.summary.id)
}

/// 单文件作业：步骤按序处理时累积中间产物。
#[derive(Debug)]
pub struct FileJob {
    pub file_name: String,
    pub source_path: PathBuf,
    pub state: JobState,
    /// pdf-extract 产物（可能已截断）。
    pub text_buf: Option<String>,
    /// 文本是否被截断（进度消息标注「已截断」）。
    pub truncated: bool,
    /// ai-template 产物（LLM 按模板填充的 markdown）。
    pub filled_content: Option<String>,
    figure_pages: Vec<(usize, String)>,
    /// ai-template 读到的模板 frontmatter tags（create-note 合并用）。
    pub template_tags: Vec<String>,
    /// create-note 生成的笔记 id（重试摘要展示与打开用）。
    pub note_ids: Vec<String>,
    /// save-resource 生成的资料库 id。
    pub resource_id: Option<String>,
    /// 若设置，create-note 就地更新此笔记而不是新建。
    pub target_note_id: Option<String>,
    /// 优先使用的笔记标题（否则取去扩展名的文件名）。
    pub preferred_title: Option<String>,
    /// 额外合并的标签（如 Zotero 条目标签 + 「文献」）。
    pub extra_tags: Vec<String>,
    /// 写入笔记属性列表的自定义属性。
    pub properties: Vec<NoteProperty>,
    /// 传给 AI 模板填充的参考元数据上下文（标题/作者/出版物/年份/DOI/摘要）。
    pub metadata_context: Option<String>,
    /// 需保留/前置到笔记正文的资料原件引用行。
    pub resource_link_md: Option<String>,
    /// 文献元数据区正文（R4）：有值时 create-note 组合为「元数据区 + 分隔线 + AI 内容」。
    pub metadata_note_md: Option<String>,
    /// 时段上下文（任务 12-07）：仅 collect-period 的合成作业携带；普通文件作业
    /// 为 `None`（collect-period / write-diary 据此明确失败）。
    pub period_context: Option<PeriodContext>,
    /// 是否为时段合成作业（不对应磁盘文件，免于 PDF 预过滤）。
    synthetic: bool,
}

impl FileJob {
    fn new(file_name: String, source_path: PathBuf) -> Self {
        Self {
            file_name,
            source_path,
            state: JobState::Pending,
            text_buf: None,
            truncated: false,
            filled_content: None,
            figure_pages: Vec::new(),
            template_tags: Vec::new(),
            note_ids: Vec::new(),
            resource_id: None,
            target_note_id: None,
            preferred_title: None,
            extra_tags: Vec::new(),
            properties: Vec::new(),
            metadata_context: None,
            resource_link_md: None,
            metadata_note_md: None,
            period_context: None,
            synthetic: false,
        }
    }

    fn read_pdf(&mut self) -> Result<pdf::ExtractedText, String> {
        if self.target_note_id.is_some() && self.resource_id.is_some() {
            let (text, figures) = pdf::extract_figure_pages(&self.source_path)?;
            self.figure_pages = figures;
            Ok(text)
        } else {
            pdf::extract_pdf_text(&self.source_path)
        }
    }

    fn apply_seed_context(&mut self, ctx: &JobSeedContext) {
        self.target_note_id = ctx.target_note_id.clone();
        if ctx.existing_resource_id.is_some() {
            self.resource_id = ctx.existing_resource_id.clone();
        }
        self.preferred_title = ctx.preferred_title.clone();
        self.extra_tags = ctx.extra_tags.clone();
        self.properties = ctx.properties.clone();
        self.metadata_context = ctx.metadata_context.clone();
        self.resource_link_md = ctx.resource_link_md.clone();
        self.metadata_note_md = ctx.metadata_note_md.clone();
    }

    /// 笔记标题：文件名去扩展名（PRD D6）。
    fn title_stem(&self) -> String {
        Path::new(&self.file_name)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| self.file_name.clone())
    }

    fn is_pdf(&self) -> bool {
        Path::new(&self.file_name)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
    }
}

/// LLM 调用抽象：生产实现 block_on 桥接 `ai::consolidate::call_llm`（复用
/// AiConfig + reqwest 非流式 + 错误映射），测试注入假实现。
pub trait LlmCaller: Send + Sync {
    fn call(&self, config: AiConfig, prompt: String) -> Result<String, String>;
}

/// 生产实现：复用整理记忆同款非流式调用（120s 超时在 call_llm 内置）。
pub struct RealLlm;

impl LlmCaller for RealLlm {
    fn call(&self, config: AiConfig, prompt: String) -> Result<String, String> {
        tauri::async_runtime::block_on(consolidate::call_llm(config, prompt))
            .map_err(|err| err.to_string())
    }
}

/// 单步骤执行器：处理一个文件的一个步骤，产物写回 job。
/// 失败以用户可读原因返回（编排层会带上步骤类型前缀）。
pub trait StepExecutor: Send + Sync {
    fn run(
        &self,
        step: &PipelineStep,
        deps: &dyn StepDeps,
        job: &mut FileJob,
    ) -> Result<String, String>;
}

/// 步骤类型的中文标签（失败原因可读性，design.md §3.4）。
pub fn step_label(step_type: &str) -> &'static str {
    match step_type {
        STEP_SAVE_RESOURCE => "原件入库",
        STEP_PDF_EXTRACT => "PDF 解析",
        STEP_AI_TEMPLATE => "AI 模板解析",
        STEP_CREATE_NOTE => "生成笔记",
        STEP_COLLECT_PERIOD => "收集时段内容",
        STEP_WRITE_DIARY => "写入日记",
        _ => "步骤",
    }
}

// ---- 四类步骤实现 ----

/// `save-resource`：原件复制入库（分类显式指定或按扩展名自动归纳）。
pub struct SaveResourceStep;

impl StepExecutor for SaveResourceStep {
    fn run(
        &self,
        step: &PipelineStep,
        deps: &dyn StepDeps,
        job: &mut FileJob,
    ) -> Result<String, String> {
        let PipelineStep::SaveResource { category } = step else {
            return Err("步骤参数与执行器不匹配".to_string());
        };
        if job.resource_id.is_some() {
            return Ok("原件已存入资料库（复用已导入文件）".to_string());
        }
        let id = deps
            .import_resource(&job.source_path, &job.file_name, *category)
            .map_err(|err| err.to_string())?;
        job.resource_id = Some(id);
        Ok("原件已存入资料库".to_string())
    }
}

/// `pdf-extract`：提取文本层（截断 24k 标注；扫描件报可辨识错误）。
pub struct PdfExtractStep;

impl StepExecutor for PdfExtractStep {
    fn run(
        &self,
        step: &PipelineStep,
        _deps: &dyn StepDeps,
        job: &mut FileJob,
    ) -> Result<String, String> {
        if !matches!(step, PipelineStep::PdfExtract) {
            return Err("步骤参数与执行器不匹配".to_string());
        }
        let extracted = job.read_pdf()?;
        let chars = extracted.text.chars().count();
        job.text_buf = Some(extracted.text);
        job.truncated = extracted.truncated;
        let mut message = format!("已提取文本 {chars} 字符");
        if extracted.truncated {
            message.push_str(&format!("（超长已截断至 {} 字符）", pdf::MAX_TEXT_CHARS));
        }
        Ok(message)
    }
}

/// `ai-template`：模板正文 + 附加指令 + 截断文本 → LLM 按模板结构填充。
pub struct AiTemplateStep {
    llm: Arc<dyn LlmCaller>,
}

impl AiTemplateStep {
    pub fn new(llm: Arc<dyn LlmCaller>) -> Self {
        Self { llm }
    }
}

/// 剥离 LLM 可能外包的一层 ```markdown ... ``` / ``` ... ``` 围栏，避免破坏 Markdown 预览。
pub fn strip_markdown_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        if let Some(newline_idx) = rest.find('\n') {
            let lang = rest[..newline_idx].trim().to_ascii_lowercase();
            if lang.is_empty() || lang == "markdown" || lang == "md" {
                let inner = &rest[newline_idx + 1..];
                if let Some(stripped) = inner.trim_end().strip_suffix("```") {
                    return stripped.trim().to_string();
                }
            }
        }
    }
    trimmed.to_string()
}

/// 组装 ai-template prompt（design.md §3.2）。便捷形态：生产路径走
/// `build_template_prompt_with_metadata`，本包装当前仅测试使用。
#[allow(dead_code)]
pub fn build_template_prompt(
    template_content: &str,
    extra_instruction: Option<&str>,
    text: &str,
) -> String {
    build_template_prompt_with_metadata(template_content, extra_instruction, None, text)
}

/// 组装带可选条目元数据上下文的 ai-template prompt（供 Zotero 等场景补充结构化文献背景）。
pub fn build_template_prompt_with_metadata(
    template_content: &str,
    extra_instruction: Option<&str>,
    metadata_context: Option<&str>,
    text: &str,
) -> String {
    let mut prompt = format!(
        "你是结构化笔记助手。严格按照以下模板结构输出 markdown（保留模板的标题层级与段落骨架，\n\
         用给定内容填充；模板中的说明性注释删除，不要外包 ```markdown 代码块）：\n{}\n",
        template_content.trim()
    );
    if let Some(extra) = extra_instruction.map(str::trim).filter(|s| !s.is_empty()) {
        prompt.push_str(extra);
        prompt.push('\n');
    }
    if let Some(meta) = metadata_context.map(str::trim).filter(|s| !s.is_empty()) {
        prompt.push_str("\n文献条目元数据（请结合核对）：\n");
        prompt.push_str(meta);
        prompt.push('\n');
    }
    prompt.push_str("\n待处理内容：\n");
    prompt.push_str(text);
    prompt
}

impl StepExecutor for AiTemplateStep {
    fn run(
        &self,
        step: &PipelineStep,
        deps: &dyn StepDeps,
        job: &mut FileJob,
    ) -> Result<String, String> {
        let PipelineStep::AiTemplate {
            template_file_name,
            extra_instruction,
        } = step
        else {
            return Err("步骤参数与执行器不匹配".to_string());
        };
        if job.text_buf.is_none() && job.is_pdf() && job.source_path.is_file() {
            // 兼容未显式前置 pdf-extract 的管道：自动提取 PDF 文本层
            let extracted = job.read_pdf()?;
            job.text_buf = Some(extracted.text);
            job.truncated = extracted.truncated;
        }
        let Some(text) = job.text_buf.as_deref() else {
            return Err("缺少输入文本，前面必须有「PDF 解析」步骤".to_string());
        };
        let template = deps
            .load_template(template_file_name)
            .map_err(|err| err.to_string())?;
        let config = deps.ai_config().map_err(|err| err.to_string())?;
        let mut prompt = build_template_prompt_with_metadata(
            &template.content,
            extra_instruction.as_deref(),
            job.metadata_context.as_deref(),
            text,
        );
        let with_figures =
            template.content.contains("关键图与证据") && !job.figure_pages.is_empty();
        if with_figures {
            prompt.push_str("\n候选原图页（只在对应图的解读下逐字复制图页标记）：\n");
            for (page, caption) in &job.figure_pages {
                prompt.push_str(&format!("[[图页{page}]] {caption}\n"));
            }
        }
        let raw_filled = self.llm.call(config, prompt)?;
        let filled = strip_markdown_fence(&raw_filled);
        if filled.is_empty() {
            return Err("AI 返回内容为空".to_string());
        }
        let filled = match (&job.resource_id, with_figures) {
            (Some(id), true) => embed_figure_pages(&filled, id, &job.figure_pages),
            _ => filled,
        };
        job.filled_content = Some(filled);
        job.template_tags = template.tags.clone();
        Ok(format!("AI 已按模板「{}」填充内容", template.name))
    }
}

fn embed_figure_pages(body: &str, id: &str, candidates: &[(usize, String)]) -> String {
    let marker = regex::Regex::new(r"\[\[图页([0-9]+)\]\]").expect("valid figure marker");
    let mut embedded = Vec::new();
    let page_embed = |page| format!("![PDF 原图页 · 第 {page} 页](resource://{id}#page={page})");
    let mut content = marker
        .replace_all(body, |m: &regex::Captures<'_>| {
            let page = m[1].parse::<usize>().unwrap_or(0);
            if candidates.iter().any(|(n, _)| *n == page)
                && !embedded.contains(&page)
                && embedded.len() < 3
            {
                embedded.push(page);
                page_embed(page)
            } else {
                String::new()
            }
        })
        .into_owned();
    if embedded.is_empty() {
        content.push_str("\n\n## 原文图页");
        for (page, _) in candidates.iter().take(3) {
            content.push_str(&format!("\n\n{}", page_embed(*page)));
        }
    }
    content
}

/// `create-note`：内容 → 笔记（标题 = 文件名去扩展名或 Zotero 标题；
/// tags = 步骤 tags ∪ 模板 tags ∪ 额外标签去重，步骤 tags 在前）。
pub struct CreateNoteStep;

impl StepExecutor for CreateNoteStep {
    fn run(
        &self,
        step: &PipelineStep,
        deps: &dyn StepDeps,
        job: &mut FileJob,
    ) -> Result<String, String> {
        let PipelineStep::CreateNote { kind, tags } = step else {
            return Err("步骤参数与执行器不匹配".to_string());
        };
        let content = job
            .filled_content
            .clone()
            .or_else(|| job.text_buf.clone())
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty());
        let Some(mut content) = content else {
            return Err("没有可用的内容来源（前置步骤未生成文本或填充内容）".to_string());
        };
        // Zotero 等场景的文献元数据区（PRD R4 最终态，2026-12-01 变更）：
        // AI 填充内容置于元数据区之下，以「---」分隔线共存，元数据区在上
        if let Some(meta) = job
            .metadata_note_md
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            content = format!("{meta}\n\n---\n\n{content}");
        }
        let link_line = job.resource_link_md.clone().or_else(|| {
            job.resource_id
                .as_deref()
                .map(|id| format!("> PDF 原件：[{}](resource://{id})", job.file_name))
        });
        if let Some(link) = link_line {
            if !content.contains(&link) {
                content = format!("{link}\n\n{content}");
            }
        }
        // tags 合并去重：步骤参数 tags 优先，模板 tags、额外标签顺序补充
        let mut merged = tags.clone();
        for tag in job.template_tags.iter().chain(job.extra_tags.iter()) {
            let trimmed = tag.trim();
            if !trimmed.is_empty() && !merged.iter().any(|t| t == trimmed) {
                merged.push(trimmed.to_string());
            }
        }
        let title = job
            .preferred_title
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| job.title_stem());
        let id = if let Some(target_id) = job.target_note_id.as_deref() {
            deps.update_note_in_place(
                target_id,
                Some(&title),
                content,
                merged,
                job.properties.clone(),
            )
            .map_err(|err| err.to_string())?
        } else {
            deps.create_note(CreateNoteInput {
                kind: *kind,
                title: title.clone(),
                content: Some(content),
                tags: merged,
                properties: job.properties.clone(),
            })
            .map_err(|err| err.to_string())?
        };
        job.note_ids.push(id);
        Ok(format!("已生成笔记《{title}》"))
    }
}

// ---------------------------------------------------------------------------
// 时段收集（collect-period / write-diary，任务 12-07 §5.2–§5.3）
// ---------------------------------------------------------------------------

/// collect-period 三来源收集结果（`None` = 该来源窗口内无内容）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CollectedPeriod {
    /// 日记片段（多日以 `### 日期` 分节）。
    pub diary_md: Option<String>,
    /// 已完成待办列表片段（`- [x] 标题（四象限标签）`）。
    pub todos_md: Option<String>,
    /// 笔记动态片段（`- 《标题》（本地时间）`）。
    pub notes_md: Option<String>,
}

impl CollectedPeriod {
    /// 三来源全空。
    fn all_empty(&self) -> bool {
        self.diary_md.is_none() && self.todos_md.is_none() && self.notes_md.is_none()
    }
}

/// 四象限类型 → 中文标签（归纳输入展示用）。
fn todo_type_label(todo_type: todos::store::TodoType) -> &'static str {
    match todo_type {
        todos::store::TodoType::ImportantUrgent => "重要紧急",
        todos::store::TodoType::ImportantNotUrgent => "重要不紧急",
        todos::store::TodoType::UrgentNotImportant => "紧急不重要",
        todos::store::TodoType::Normal => "普通",
    }
}

/// 日记片段：窗口内（含头含尾，`YYYY-MM-DD` 字典序）非空日记按日期升序，
/// 多日以 `### 日期` 分节拼接；无内容返回 `None`。
pub(crate) fn collect_diary_markdown(
    dir: &Path,
    start_date: &str,
    end_date: &str,
) -> AppResult<Option<String>> {
    let entries = diary::store::list_entries(dir)?;
    let mut sections = Vec::new();
    for meta in entries {
        if meta.entry_date.as_str() < start_date || meta.entry_date.as_str() > end_date {
            continue;
        }
        let date = diary::store::parse_entry_date(&meta.entry_date)?;
        let entry = diary::store::get_entry(dir, date)?;
        let content = entry.content.trim();
        if content.is_empty() {
            continue;
        }
        sections.push(format!("### {}\n\n{content}", meta.entry_date));
    }
    Ok((!sections.is_empty()).then(|| sections.join("\n\n")))
}

/// 已完成待办片段：`done && completed_at` 落在 `[ms_start, ms_end)` 的条目，
/// 升序输出 `- [x] 标题（四象限标签）`；无内容返回 `None`。
/// 旧数据（done 但无 completedAt）不参与窗口收集（PRD 不追溯历史）；
/// done=false 的条目即使残留 completed_at 也排除（以服务端 done 标志为准）。
pub(crate) fn collect_todos_markdown(
    dir: &Path,
    ms_start: i64,
    ms_end: i64,
) -> AppResult<Option<String>> {
    let items = todos::store::list(dir)?;
    let mut lines = Vec::new();
    for item in items {
        if !item.done {
            continue;
        }
        let Some(completed_at) = item.completed_at else {
            continue;
        };
        let ts = completed_at as i64;
        if ts < ms_start || ts >= ms_end {
            continue;
        }
        lines.push(format!(
            "- [x] {}（{}）",
            item.title.trim(),
            todo_type_label(item.todo_type)
        ));
    }
    Ok((!lines.is_empty()).then(|| lines.join("\n")))
}

/// 笔记动态片段：窗口查询结果（title, updated_at UTC RFC3339）按 updated_at
/// 升序输出 `- 《标题》（本地时间）`；无内容返回 `None`。
pub(crate) fn collect_notes_markdown(items: Vec<(String, String)>) -> Option<String> {
    if items.is_empty() {
        return None;
    }
    let lines: Vec<String> = items
        .into_iter()
        .map(|(title, updated_at)| {
            format!("- 《{}》（{}）", title.trim(), utc_to_local_display(&updated_at))
        })
        .collect();
    Some(lines.join("\n"))
}

/// collect-period 共享实现：diary/todos 走目录，notes 经回调短暂持锁查询
/// （生产传入 LibraryState 短锁闭包，测试注入裸数据）。
pub(crate) fn collect_period_impl(
    diary_dir: &Path,
    todos_dir: &Path,
    notes_fetch: impl FnOnce(&str, &str) -> AppResult<Vec<(String, String)>>,
    context: &PeriodContext,
    sources: &PeriodSources,
) -> AppResult<CollectedPeriod> {
    let (start_utc, end_utc) =
        local_window_utc_bounds(&context.window_start_date, &context.window_end_date)?;
    let (ms_start, ms_end) =
        local_window_ms_bounds(&context.window_start_date, &context.window_end_date)?;
    let diary_md = if sources.diary {
        collect_diary_markdown(diary_dir, &context.window_start_date, &context.window_end_date)?
    } else {
        None
    };
    let todos_md = if sources.todos {
        collect_todos_markdown(todos_dir, ms_start, ms_end)?
    } else {
        None
    };
    let notes_md = if sources.notes {
        collect_notes_markdown(notes_fetch(&start_utc, &end_utc)?)
    } else {
        None
    };
    Ok(CollectedPeriod {
        diary_md,
        todos_md,
        notes_md,
    })
}

/// write-diary 小节写入（共享实现，纯目录操作）：读原文 → 小节合并 → 原子写回。
/// `date` 经 `parse_entry_date` 校验（先于任何路径构造）。
pub(crate) fn write_diary_section_at(
    diary_dir: &Path,
    date: &str,
    heading: &str,
    section_md: &str,
) -> AppResult<()> {
    let date = diary::store::parse_entry_date(date)?;
    let entry = diary::store::get_entry(diary_dir, date)?;
    let merged = diary::store::merge_section(&entry.content, heading, section_md);
    diary::store::save_entry(diary_dir, date, &merged)?;
    Ok(())
}

/// 组装 collect-period 的 Markdown（design §5.3）：无内容的来源该节写
/// 「（本时段无记录）」；三节全空 → `Err`（对应 JobState::Failed）。
pub fn assemble_period_markdown(
    context: &PeriodContext,
    collected: &CollectedPeriod,
) -> Result<String, String> {
    if collected.all_empty() {
        return Err("时段内无任何可归纳内容".to_string());
    }
    let range = if context.window_start_date == context.window_end_date {
        context.window_start_date.clone()
    } else {
        format!("{} ~ {}", context.window_start_date, context.window_end_date)
    };
    let section = |title: &str, body: Option<&String>| -> String {
        format!(
            "## {title}\n\n{}\n",
            body.map(String::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("（本时段无记录）")
        )
    };
    let mut out = format!("# 时段内容（{range}）\n\n");
    out.push_str(&section("日记", collected.diary_md.as_ref()));
    out.push('\n');
    out.push_str(&section("已完成待办", collected.todos_md.as_ref()));
    out.push('\n');
    out.push_str(&section("笔记动态", collected.notes_md.as_ref()));
    Ok(out)
}

/// `collect-period`：时段内容 → 合成 Markdown（job.text_buf）。
/// 需要 `PeriodContext`（定时触发或运行对话框注入）；普通文件作业缺上下文即失败。
pub struct CollectPeriodStep;

impl StepExecutor for CollectPeriodStep {
    fn run(
        &self,
        step: &PipelineStep,
        deps: &dyn StepDeps,
        job: &mut FileJob,
    ) -> Result<String, String> {
        let PipelineStep::CollectPeriod { sources } = step else {
            return Err("步骤参数与执行器不匹配".to_string());
        };
        let Some(context) = job.period_context.as_ref() else {
            return Err("collect-period 需要时段上下文（定时触发或运行对话框选择时间窗）".to_string());
        };
        // 生效来源 = 步骤配置 ∩ 上下文允许（两者都开才收集）
        let effective = PeriodSources {
            diary: sources.diary && context.sources.diary,
            todos: sources.todos && context.sources.todos,
            notes: sources.notes && context.sources.notes,
        };
        let collected = deps
            .collect_period(context, &effective)
            .map_err(|err| err.to_string())?;
        let markdown = assemble_period_markdown(context, &collected)?;
        let chars = markdown.chars().count();
        job.text_buf = Some(markdown);
        Ok(format!("已收集时段内容 {chars} 字符"))
    }
}

/// `write-diary`：上游 ai-template 产物 → 目标日记小节（存在则整节替换）。
/// 需要 `filled_content` + `PeriodContext.diaryTargetDate`，二者缺一即失败。
pub struct WriteDiaryStep;

impl StepExecutor for WriteDiaryStep {
    fn run(
        &self,
        step: &PipelineStep,
        deps: &dyn StepDeps,
        job: &mut FileJob,
    ) -> Result<String, String> {
        let PipelineStep::WriteDiary { heading } = step else {
            return Err("步骤参数与执行器不匹配".to_string());
        };
        let Some(filled) = job.filled_content.as_deref().map(str::trim).filter(|s| !s.is_empty())
        else {
            return Err("缺少写入内容，前面必须有「AI 模板解析」步骤".to_string());
        };
        let Some(date) = job
            .period_context
            .as_ref()
            .and_then(|ctx| ctx.diary_target_date.clone())
        else {
            return Err(
                "需要目标日记日期（定时触发或运行对话框的时间窗提供）".to_string(),
            );
        };
        deps.write_diary_section(&date, heading, filled)
            .map_err(|err| err.to_string())?;
        Ok(format!("已写入日记 {date} 的「{heading}」小节"))
    }
}

// ---------------------------------------------------------------------------
// 执行器注册表
// ---------------------------------------------------------------------------

/// 步骤类型 → 执行器。测试可为任一槽位注入假实现。
pub struct ExecutorRegistry {
    save_resource: Arc<dyn StepExecutor>,
    pdf_extract: Arc<dyn StepExecutor>,
    ai_template: Arc<dyn StepExecutor>,
    create_note: Arc<dyn StepExecutor>,
    collect_period: Arc<dyn StepExecutor>,
    write_diary: Arc<dyn StepExecutor>,
}

impl ExecutorRegistry {
    /// 生产注册表（真实 LLM）。
    pub fn default_registry() -> Self {
        Self::with_llm(Arc::new(RealLlm))
    }

    /// 指定 LLM 实现的注册表（测试注入假 LLM）。
    pub fn with_llm(llm: Arc<dyn LlmCaller>) -> Self {
        Self {
            save_resource: Arc::new(SaveResourceStep),
            pdf_extract: Arc::new(PdfExtractStep),
            ai_template: Arc::new(AiTemplateStep::new(llm)),
            create_note: Arc::new(CreateNoteStep),
            collect_period: Arc::new(CollectPeriodStep),
            write_diary: Arc::new(WriteDiaryStep),
        }
    }

    fn get(&self, step_type: &str) -> Option<&Arc<dyn StepExecutor>> {
        match step_type {
            STEP_SAVE_RESOURCE => Some(&self.save_resource),
            STEP_PDF_EXTRACT => Some(&self.pdf_extract),
            STEP_AI_TEMPLATE => Some(&self.ai_template),
            STEP_CREATE_NOTE => Some(&self.create_note),
            STEP_COLLECT_PERIOD => Some(&self.collect_period),
            STEP_WRITE_DIARY => Some(&self.write_diary),
            _ => None,
        }
    }
}

// ---------------------------------------------------------------------------
// 全局互斥（同 SyncRunGuard 先例）
// ---------------------------------------------------------------------------

/// managed state：全局管道运行标志（同时仅一个运行，PRD R3）。
/// 占用/释放经 `try_begin_run`（CAS 置位）与 `PipelineRunningGuard::drop`。
pub struct PipelineRunGuard(pub Arc<AtomicBool>);

impl PipelineRunGuard {
    pub fn new() -> Self {
        Self(Arc::new(AtomicBool::new(false)))
    }
}

impl Default for PipelineRunGuard {
    fn default() -> Self {
        Self::new()
    }
}

/// RAII 运行标记：构造时已 CAS 置位，Drop 释放。
#[derive(Debug)]
pub struct PipelineRunningGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for PipelineRunningGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

/// 尝试占用运行标志；已有运行进行中时返回 `InvalidInput`。
pub fn try_begin_run(guard: &PipelineRunGuard) -> AppResult<PipelineRunningGuard> {
    guard
        .0
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .map_err(|_| AppError::InvalidInput("已有流程管道正在执行，请等待其完成".to_string()))?;
    Ok(PipelineRunningGuard {
        flag: Arc::clone(&guard.0),
    })
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

/// 一次运行的输入（命令层组装）。
pub struct PipelineRunSpec {
    pub run_id: String,
    pub pipeline: PipelineDef,
    pub file_paths: Vec<PathBuf>,
    pub job_context: Option<JobSeedContext>,
    /// 时段上下文（任务 12-07）：定时触发 / 运行对话框选择时间窗时给出，
    /// 含 collect-period 的管道据此插入合成作业；其余保持 `None`。
    pub period_context: Option<PeriodContext>,
    /// 运行来源（pipeline_runs.source 列）：manual | zotero | scheduled。
    pub source: &'static str,
    /// 关联调度 id（仅定时触发时给出；pipeline_runs.schedule_id 列）。
    pub schedule_id: Option<String>,
}

/// Mutex 锁恢复：锁被污染（工作线程 panic 后）时取回内部数据继续，
/// 队列/作业互斥只保护本引擎自有状态，恢复语义安全。
fn lock_or_recover<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 判断运行输入（已截断文本不做二次截断；截断标注由 pdf.rs 负责）。
///
/// 执行完整管道（design.md §3.1）：
/// 预过滤（D3 扩展名）→ 每文件逐步骤（并发 2）→ 汇总落库 → 收尾事件。
/// 阻塞直到运行结束（命令层在线程中调用）。
pub fn run_pipeline(
    deps: Arc<dyn StepDeps>,
    registry: Arc<ExecutorRegistry>,
    spec: PipelineRunSpec,
    abort_flag: Arc<AtomicBool>,
    sink: Arc<dyn ProgressSink>,
) -> RunOutcome {
    let steps = spec.pipeline.steps.clone();
    let run_id = spec.run_id.clone();
    let pipeline_id = spec.pipeline.id.clone();
    let pipeline_name = spec.pipeline.name.clone();

    // ---- 时段合成作业（任务 12-07 §5.1）：有 PeriodContext 且管道含
    // collect-period 时，在文件队列头部插入一个不对应磁盘文件的合成 FileJob，
    // 文件名 = 周报标题（无则「时段内容」）+ `.md`（周报链的 create-note
    // 标题 = 文件名去扩展名 → 自动得到「周报 2026-W49」）；file_paths 不变。 ----
    let mut synthetic_job: Option<FileJob> = None;
    if let Some(context) = spec.period_context.as_ref() {
        if steps
            .iter()
            .any(|s| matches!(s, PipelineStep::CollectPeriod { .. }))
        {
            let title = context
                .report_title
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "时段内容".to_string());
            let mut job = FileJob::new(format!("{title}.md"), PathBuf::new());
            job.period_context = Some(context.clone());
            job.synthetic = true;
            synthetic_job = Some(job);
        }
    }

    let mut jobs: Vec<Arc<Mutex<FileJob>>> = Vec::with_capacity(spec.file_paths.len() + 1);
    if let Some(job) = synthetic_job {
        jobs.push(Arc::new(Mutex::new(job)));
    }
    for path in &spec.file_paths {
        let file_name = path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| path.display().to_string());
        let mut job = FileJob::new(file_name, path.clone());
        if let Some(ctx) = &spec.job_context {
            job.apply_seed_context(ctx);
        }
        jobs.push(Arc::new(Mutex::new(job)));
    }
    let total_files = jobs.len();

    if let Err(err) = deps.begin_run(
        &run_id,
        Some(&pipeline_id),
        &pipeline_name,
        total_files,
        spec.source,
        spec.schedule_id.as_deref(),
    ) {
        log::warn!("登记管道运行失败（继续执行）: {err}");
    }

    let ok_count = Arc::new(AtomicUsize::new(0));
    let first_step_type = steps
        .first()
        .map(|s| s.step_type().to_string())
        .unwrap_or_else(|| "run".to_string());

    // ---- 预过滤（D3）：管道含 pdf-extract 时按扩展名跳过非 PDF 文件
    //（时段合成作业不对应磁盘文件，豁免预过滤） ----
    let has_pdf_extract = steps.iter().any(|s| matches!(s, PipelineStep::PdfExtract));
    let queue = Arc::new(Mutex::new(VecDeque::<Arc<Mutex<FileJob>>>::new()));
    for job in &jobs {
        let skip =
            has_pdf_extract && !lock_or_recover(job).synthetic && !lock_or_recover(job).is_pdf();
        if skip {
            let reason = "非 PDF 文件，已跳过".to_string();
            {
                let mut j = lock_or_recover(job);
                j.state = JobState::Failed(reason.clone());
            }
            sink.emit(progress_event(
                &run_id,
                job,
                0,
                STEP_PDF_EXTRACT,
                "failed",
                ok_count.load(Ordering::SeqCst),
                total_files,
                &reason,
            ));
        } else {
            lock_or_recover(&queue).push_back(Arc::clone(job));
            sink.emit(progress_event(
                &run_id,
                job,
                0,
                &first_step_type,
                "queued",
                0,
                total_files,
                "",
            ));
        }
    }

    // ---- 工作线程：并发 2 消费队列 ----
    let queue_len = lock_or_recover(&queue).len();
    let worker_count = queue_len.min(MAX_WORKERS);
    let mut handles = Vec::with_capacity(worker_count);
    for _ in 0..worker_count {
        let queue = Arc::clone(&queue);
        let steps = steps.clone();
        let registry = Arc::clone(&registry);
        let deps = Arc::clone(&deps);
        let abort_flag = Arc::clone(&abort_flag);
        let sink = Arc::clone(&sink);
        let run_id = run_id.clone();
        let ok_count = Arc::clone(&ok_count);
        let first_step_type = first_step_type.clone();
        handles.push(std::thread::spawn(move || {
            loop {
                // 中止即不再领取新文件
                if abort_flag.load(Ordering::SeqCst) {
                    break;
                }
                let job = lock_or_recover(&queue).pop_front();
                let Some(job) = job else {
                    break;
                };
                run_file_through_steps(
                    &steps,
                    &registry,
                    deps.as_ref(),
                    &job,
                    &abort_flag,
                    sink.as_ref(),
                    &run_id,
                    &ok_count,
                    total_files,
                    &first_step_type,
                );
            }
        }));
    }
    for handle in handles {
        let _ = handle.join();
    }

    // ---- 汇总落库与收尾 ----
    let ok_files = ok_count.load(Ordering::SeqCst);
    let aborted = abort_flag.load(Ordering::SeqCst);
    let status = if aborted {
        "aborted"
    } else if total_files > 0 && ok_files == 0 {
        "failed"
    } else {
        "done"
    };

    let mut summary: Vec<RunSummaryItem> = Vec::with_capacity(total_files);
    for job in &jobs {
        let j = lock_or_recover(job);
        summary.push(match &j.state {
            JobState::Ok => store::summary_item(&j.file_name, true, j.note_ids.clone(), ""),
            JobState::Failed(reason) => {
                store::summary_item(&j.file_name, false, j.note_ids.clone(), reason)
            }
            // 中止时尚未完成 / 未领取的文件
            JobState::Pending | JobState::Running(_) => {
                store::summary_item(&j.file_name, false, j.note_ids.clone(), "已中止，未完成")
            }
        });
    }
    if let Err(err) = deps.finish_run(&run_id, status, ok_files, &summary) {
        log::warn!("写入管道运行结果失败: {err}");
    }

    let message = match status {
        "done" => format!("运行完成：成功 {ok_files}/{total_files}"),
        "aborted" => format!("已中止：完成 {ok_files}/{total_files}"),
        _ => "运行失败：全部文件处理失败".to_string(),
    };
    sink.emit(PipelineProgress {
        run_id: run_id.clone(),
        file_name: String::new(),
        step_index: steps.len(),
        step_type: "run".to_string(),
        state: status.to_string(),
        ok_files,
        total_files,
        message,
    });

    RunOutcome {
        status: status.to_string(),
        total_files,
        ok_files,
    }
}

/// 单文件逐步骤执行：失败隔离 + 步骤边界中止检查点。
#[allow(clippy::too_many_arguments)]
fn run_file_through_steps(
    steps: &[PipelineStep],
    registry: &ExecutorRegistry,
    deps: &dyn StepDeps,
    job: &Arc<Mutex<FileJob>>,
    abort_flag: &AtomicBool,
    sink: &dyn ProgressSink,
    run_id: &str,
    ok_count: &AtomicUsize,
    total_files: usize,
    first_step_type: &str,
) {
    let mut aborted_mid = false;
    let mut fail_reason: Option<String> = None;
    let mut step_messages: Vec<String> = Vec::new();

    for (idx, step) in steps.iter().enumerate() {
        // 中止检查点：当前步骤已跑完，边界处停下
        if abort_flag.load(Ordering::SeqCst) {
            aborted_mid = true;
            break;
        }
        {
            let mut j = lock_or_recover(job);
            j.state = JobState::Running(idx);
        }
        sink.emit(progress_event(
            run_id,
            job,
            idx,
            step.step_type(),
            "running",
            ok_count.load(Ordering::SeqCst),
            total_files,
            "",
        ));

        let executor = registry.get(step.step_type());
        let result = match executor {
            Some(executor) => {
                let mut j = lock_or_recover(job);
                executor.run(step, deps, &mut j)
            }
            None => Err(format!("未知步骤类型: {}", step.step_type())),
        };
        match result {
            // 步骤成功不单独发事件（文件级「完成」在全部步骤结束后统一发一次，
            // 避免前端把中间步骤的 ok 误读为整文件完成）；步骤消息累积进收尾消息
            Ok(message) => {
                step_messages.push(message);
            }
            Err(reason) => {
                // 失败原因带步骤类型（design.md §3.4）
                let reason = format!("{}失败：{}", step_label(step.step_type()), reason);
                lock_or_recover(job).state = JobState::Failed(reason.clone());
                sink.emit(progress_event(
                    run_id,
                    job,
                    idx,
                    step.step_type(),
                    "failed",
                    ok_count.load(Ordering::SeqCst),
                    total_files,
                    &reason,
                ));
                fail_reason = Some(reason);
                break;
            }
        }
    }

    if fail_reason.is_none() && !aborted_mid {
        // 全部步骤完成 → 文件 Ok（一次性发「完成」事件，消息为各步骤消息串联，
        // 含截断标注等报告信息）
        lock_or_recover(job).state = JobState::Ok;
        ok_count.fetch_add(1, Ordering::SeqCst);
        let mut message = step_messages.join("；");
        if !message.is_empty() {
            message.push_str("；文件处理完成");
        } else {
            message = "文件处理完成".to_string();
        }
        sink.emit(progress_event(
            run_id,
            job,
            steps.len().saturating_sub(1),
            steps
                .last()
                .map(|s| s.step_type())
                .unwrap_or(first_step_type),
            "ok",
            ok_count.load(Ordering::SeqCst),
            total_files,
            &message,
        ));
    }
    // aborted_mid 时状态保持 Pending/Running，由收尾汇总标注「已中止，未完成」
}

/// 组装进度事件（从 job 读文件名，不长时间持锁）。
#[allow(clippy::too_many_arguments)]
fn progress_event(
    run_id: &str,
    job: &Arc<Mutex<FileJob>>,
    step_index: usize,
    step_type: &str,
    state: &str,
    ok_files: usize,
    total_files: usize,
    message: &str,
) -> PipelineProgress {
    let file_name = lock_or_recover(job).file_name.clone();
    PipelineProgress {
        run_id: run_id.to_string(),
        file_name,
        step_index,
        step_type: step_type.to_string(),
        state: state.to_string(),
        ok_files,
        total_files,
        message: message.to_string(),
    }
}

// ---------------------------------------------------------------------------
// 测试：假执行器 / 假 LLM 全流程（成功 / 失败隔离 / 中止 / 并发 2 / 预过滤）、
// 真实步骤 + 假 LLM 端到端、validate 之外的编排分支
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::model::{CreateNoteInput, NoteKind};
    use crate::storage::db;
    use std::sync::mpsc;
    use std::time::Duration;

    // ---- 测试设施 ----

    /// 裸 Connection + 目录的测试 deps（每方法各自持锁）。
    struct TestDeps {
        conn: Mutex<rusqlite::Connection>,
        notes_dir: PathBuf,
        resources_dir: PathBuf,
        templates_dir: PathBuf,
        diary_dir: PathBuf,
        todos_dir: PathBuf,
        config: AiConfig,
        /// collect-period 的注入结果（返回前逐次弹出，空则全空）。
        collected_queue: Mutex<Vec<CollectedPeriod>>,
        /// write-diary 的调用记录 (date, heading, section)。
        diary_writes: Mutex<Vec<(String, String, String)>>,
    }

    impl TestDeps {
        fn new(dir: &tempfile::TempDir) -> Self {
            let conn = rusqlite::Connection::open(dir.path().join("test.db")).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            db::run_migrations(&conn).unwrap();
            Self {
                conn: Mutex::new(conn),
                notes_dir: dir.path().join("notes"),
                resources_dir: dir.path().join("resources"),
                templates_dir: dir.path().join("templates"),
                diary_dir: dir.path().join("diary"),
                todos_dir: dir.path().join("todos"),
                config: AiConfig {
                    api_key: "sk-test".to_string(),
                    base_url: "https://ai.example.com".to_string(),
                    model: "test-model".to_string(),
                },
                collected_queue: Mutex::new(Vec::new()),
                diary_writes: Mutex::new(Vec::new()),
            }
        }
    }

    impl StepDeps for TestDeps {
        fn create_note(&self, input: CreateNoteInput) -> AppResult<String> {
            let mut conn = self.conn.lock().unwrap();
            notes_service::create_note(&mut conn, &self.notes_dir, input)
                .map(|detail| detail.summary.id)
        }

        fn update_note_in_place(
            &self,
            note_id: &str,
            title: Option<&str>,
            content: String,
            tags: Vec<String>,
            properties: Vec<NoteProperty>,
        ) -> AppResult<String> {
            let mut conn = self.conn.lock().unwrap();
            update_note_in_place_conn(
                &mut conn,
                &self.notes_dir,
                note_id,
                title,
                content,
                tags,
                properties,
            )
        }

        fn import_resource(
            &self,
            source_path: &Path,
            display_name: &str,
            category: Option<ResourceCategory>,
        ) -> AppResult<String> {
            let mut conn = self.conn.lock().unwrap();
            resources_service::add_resource_from_path(
                &mut conn,
                &self.resources_dir,
                source_path,
                display_name,
                category,
            )
            .map(|item| item.id)
        }

        fn load_template(&self, file_name: &str) -> AppResult<NoteTemplate> {
            templates_store::get_template(&self.templates_dir, file_name)
        }

        fn ai_config(&self) -> AppResult<AiConfig> {
            self.config.validate()?;
            Ok(self.config.clone())
        }

        fn begin_run(
            &self,
            run_id: &str,
            pipeline_id: Option<&str>,
            pipeline_name: &str,
            total_files: usize,
            source: &str,
            schedule_id: Option<&str>,
        ) -> AppResult<()> {
            let conn = self.conn.lock().unwrap();
            store::insert_run(
                &conn,
                run_id,
                pipeline_id,
                pipeline_name,
                total_files,
                source,
                schedule_id,
            )
        }

        fn finish_run(
            &self,
            run_id: &str,
            status: &str,
            ok_files: usize,
            summary: &[RunSummaryItem],
        ) -> AppResult<()> {
            let conn = self.conn.lock().unwrap();
            store::finish_run(&conn, run_id, status, ok_files, summary)
        }

        fn collect_period(
            &self,
            context: &PeriodContext,
            sources: &PeriodSources,
        ) -> AppResult<CollectedPeriod> {
            // 优先弹出预置结果；否则走真实收集器（tempdir fixture）
            let preset = self.collected_queue.lock().unwrap().pop();
            if let Some(collected) = preset {
                // 来源开关仍生效：关闭的来源强制置空，保持与生产一致的语义
                return Ok(CollectedPeriod {
                    diary_md: sources.diary.then(|| collected.diary_md).flatten(),
                    todos_md: sources.todos.then(|| collected.todos_md).flatten(),
                    notes_md: sources.notes.then(|| collected.notes_md).flatten(),
                });
            }
            collect_period_impl(
                &self.diary_dir,
                &self.todos_dir,
                |start, end| {
                    let conn = self.conn.lock().unwrap();
                    notes_service::list_notes_in_window(&conn, start, end)
                },
                context,
                sources,
            )
        }

        fn write_diary_section(&self, date: &str, heading: &str, section_md: &str) -> AppResult<()> {
            self.diary_writes
                .lock()
                .unwrap()
                .push((date.to_string(), heading.to_string(), section_md.to_string()));
            write_diary_section_at(&self.diary_dir, date, heading, section_md)
        }
    }

    /// 假 LLM：按 prompt 记录并返回固定正文（可配置失败）。
    struct FakeLlm {
        prompts: Mutex<Vec<String>>,
        output: Result<String, String>,
    }

    impl FakeLlm {
        fn ok(output: &str) -> Arc<Self> {
            Arc::new(Self {
                prompts: Mutex::new(Vec::new()),
                output: Ok(output.to_string()),
            })
        }

        fn fail(message: &str) -> Arc<Self> {
            Arc::new(Self {
                prompts: Mutex::new(Vec::new()),
                output: Err(message.to_string()),
            })
        }
    }

    impl LlmCaller for FakeLlm {
        fn call(&self, _config: AiConfig, prompt: String) -> Result<String, String> {
            self.prompts.lock().unwrap().push(prompt);
            self.output.clone()
        }
    }

    /// 收集事件缓冲。
    struct CollectingSink {
        events: Mutex<Vec<PipelineProgress>>,
    }

    impl CollectingSink {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                events: Mutex::new(Vec::new()),
            })
        }

        fn states(&self) -> Vec<(String, String, String)> {
            // (fileName, state, stepType)
            self.events
                .lock()
                .unwrap()
                .iter()
                .map(|e| (e.file_name.clone(), e.state.clone(), e.step_type.clone()))
                .collect()
        }
    }

    impl ProgressSink for CollectingSink {
        fn emit(&self, progress: PipelineProgress) {
            self.events.lock().unwrap().push(progress);
        }
    }

    /// 假步骤：记录 (fileName, slot) 调用，可指定对某文件失败。
    struct FakeStep {
        slot: &'static str,
        log: Arc<Mutex<Vec<(String, &'static str)>>>,
        fail_on: Option<String>,
    }

    impl FakeStep {
        fn ok(slot: &'static str, log: &Arc<Mutex<Vec<(String, &'static str)>>>) -> Arc<Self> {
            Arc::new(Self {
                slot,
                log: Arc::clone(log),
                fail_on: None,
            })
        }

        fn failing(
            slot: &'static str,
            log: &Arc<Mutex<Vec<(String, &'static str)>>>,
            fail_on: &str,
        ) -> Arc<Self> {
            Arc::new(Self {
                slot,
                log: Arc::clone(log),
                fail_on: Some(fail_on.to_string()),
            })
        }
    }

    impl StepExecutor for FakeStep {
        fn run(
            &self,
            _step: &PipelineStep,
            _deps: &dyn StepDeps,
            job: &mut FileJob,
        ) -> Result<String, String> {
            self.log
                .lock()
                .unwrap()
                .push((job.file_name.clone(), self.slot));
            if self.fail_on.as_deref() == Some(job.file_name.as_str()) {
                return Err("模拟步骤失败".to_string());
            }
            Ok(format!("{} 完成", self.slot))
        }
    }

    /// 并发计数步骤：进入 +1 / 离开 -1，记录峰值与总调用。
    struct CountingStep {
        in_flight: Arc<AtomicUsize>,
        max_seen: Arc<AtomicUsize>,
        calls: Arc<AtomicUsize>,
        sleep_ms: u64,
    }

    impl StepExecutor for CountingStep {
        fn run(
            &self,
            _step: &PipelineStep,
            _deps: &dyn StepDeps,
            _job: &mut FileJob,
        ) -> Result<String, String> {
            let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            self.max_seen.fetch_max(now, Ordering::SeqCst);
            self.calls.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(self.sleep_ms));
            self.in_flight.fetch_sub(1, Ordering::SeqCst);
            Ok("counted".to_string())
        }
    }

    /// 中止闸门步骤：处理到 gate_files 中的文件时发出信号并等待测试置位中止标志。
    struct AbortGateStep {
        slot: &'static str,
        log: Arc<Mutex<Vec<(String, &'static str)>>>,
        gate_files: Vec<String>,
        abort_flag: Arc<AtomicBool>,
        started_tx: Mutex<mpsc::Sender<()>>,
    }

    impl StepExecutor for AbortGateStep {
        fn run(
            &self,
            _step: &PipelineStep,
            _deps: &dyn StepDeps,
            job: &mut FileJob,
        ) -> Result<String, String> {
            self.log
                .lock()
                .unwrap()
                .push((job.file_name.clone(), self.slot));
            if self.gate_files.contains(&job.file_name) {
                let _ = self.started_tx.lock().unwrap().send(());
                // 模拟长任务：直到测试置位中止标志才结束（当前步骤跑完即停）
                while !self.abort_flag.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            Ok("gated".to_string())
        }
    }

    // ---- 工具 ----

    fn def(steps: Vec<PipelineStep>) -> PipelineDef {
        PipelineDef {
            id: "p1".to_string(),
            name: "测试管道".to_string(),
            steps,
            updated_at: "x".to_string(),
        }
    }

    fn simple_steps() -> Vec<PipelineStep> {
        vec![
            PipelineStep::SaveResource { category: None },
            PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec![],
            },
        ]
    }

    /// 与注册表四槽位一一对应的四步管道。
    fn four_steps() -> Vec<PipelineStep> {
        vec![
            PipelineStep::SaveResource { category: None },
            PipelineStep::PdfExtract,
            PipelineStep::AiTemplate {
                template_file_name: "t.md".to_string(),
                extra_instruction: None,
            },
            PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec![],
            },
        ]
    }

    fn plain_file(dir: &Path, name: &str) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, b"plain").unwrap();
        path
    }

    fn run_with<D: StepDeps + 'static>(
        deps: Arc<D>,
        registry: ExecutorRegistry,
        pipeline: PipelineDef,
        files: Vec<PathBuf>,
    ) -> (RunOutcome, Arc<CollectingSink>, Arc<AtomicBool>) {
        let sink = CollectingSink::new();
        let abort = Arc::new(AtomicBool::new(false));
        let outcome = run_pipeline(
            deps as Arc<dyn StepDeps>,
            Arc::new(registry),
            PipelineRunSpec {
                run_id: "run-1".to_string(),
                pipeline,
                file_paths: files,
                job_context: None,
                period_context: None,
                source: "manual",
                schedule_id: None,
            },
            Arc::clone(&abort),
            Arc::clone(&sink) as Arc<dyn ProgressSink>,
        );
        (outcome, sink, abort)
    }

    // ---- 编排：成功 / 失败隔离 / 中止 / 并发 / 预过滤 ----

    #[test]
    fn orchestrates_all_files_through_all_steps() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let log: Arc<Mutex<Vec<(String, &'static str)>>> = Arc::new(Mutex::new(Vec::new()));
        let registry_slots: Vec<Arc<dyn StepExecutor>> = vec![
            FakeStep::ok("s1", &log),
            FakeStep::ok("s2", &log),
            FakeStep::ok("s3", &log),
            FakeStep::ok("s4", &log),
        ];
        let registry = ExecutorRegistry {
            save_resource: Arc::clone(&registry_slots[0]),
            pdf_extract: Arc::clone(&registry_slots[1]),
            ai_template: Arc::clone(&registry_slots[2]),
            create_note: Arc::clone(&registry_slots[3]),
            collect_period: FakeStep::ok("s5", &log),
            write_diary: FakeStep::ok("s6", &log),
        };

        let files: Vec<PathBuf> = ["a.pdf", "b.pdf"]
            .iter()
            .map(|n| plain_file(dir.path(), n))
            .collect();
        let (outcome, sink, _abort) = run_with(deps.clone(), registry, def(simple_steps()), files);

        assert_eq!(outcome.status, "done");
        assert_eq!((outcome.ok_files, outcome.total_files), (2, 2));

        // 事件序列：每文件 queued → running(s1) → running(s2) → ok(文件级)
        let events = sink.events.lock().unwrap();
        let file_events: Vec<&PipelineProgress> =
            events.iter().filter(|e| e.file_name == "a.pdf").collect();
        let states: Vec<&str> = file_events.iter().map(|e| e.state.as_str()).collect();
        assert_eq!(states, vec!["queued", "running", "running", "ok"]);
        assert_eq!(file_events[1].step_index, 0);
        assert_eq!(file_events[2].step_index, 1);
        // 文件级 ok 事件带 okFiles 快照与串联消息
        assert_eq!(file_events[3].ok_files, 1);
        assert!(file_events[3].message.contains("s1 完成"));
        // 运行级收尾事件
        let last = events.last().unwrap();
        assert_eq!(last.file_name, "");
        assert_eq!(last.step_type, "run");
        assert_eq!(last.state, "done");
        assert_eq!((last.ok_files, last.total_files), (2, 2));

        // 运行历史落库
        let conn = deps.conn.lock().unwrap();
        let runs = store::list_runs(&conn, 10).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, "done");
        assert_eq!(runs[0].ok_files, 2);
        assert_eq!(runs[0].summary.len(), 2);
        assert!(runs[0].summary.iter().all(|s| s.ok));
        assert!(runs[0].finished_at.is_some());
    }

    #[test]
    fn isolates_single_file_failure_and_skips_its_later_steps() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let log: Arc<Mutex<Vec<(String, &'static str)>>> = Arc::new(Mutex::new(Vec::new()));
        let registry = ExecutorRegistry {
            save_resource: FakeStep::ok("s1", &log),
            pdf_extract: FakeStep::failing("s2", &log, "b.pdf"),
            ai_template: FakeStep::ok("s3", &log),
            create_note: FakeStep::ok("s4", &log),
            // 新槽位（任务 12-07）：本测试管道不含这两类步骤，仅补全注册表
            collect_period: FakeStep::ok("s5", &log),
            write_diary: FakeStep::ok("s6", &log),
        };

        let files: Vec<PathBuf> = ["a.pdf", "b.pdf", "c.pdf"]
            .iter()
            .map(|n| plain_file(dir.path(), n))
            .collect();
        let (outcome, _sink, _abort) = run_with(deps, registry, def(four_steps()), files);

        assert_eq!(outcome.status, "done", "失败隔离后其余文件完成仍算 done");
        assert_eq!((outcome.ok_files, outcome.total_files), (2, 3));

        let log_snapshot = log.lock().unwrap().clone();
        // b.pdf 在 s2 失败后不再执行 s3 / s4
        let b_slots: Vec<&str> = log_snapshot
            .iter()
            .filter(|(f, _)| f == "b.pdf")
            .map(|(_, s)| *s)
            .collect();
        assert_eq!(b_slots, vec!["s1", "s2"], "失败文件跳过后续步骤");
        assert_eq!(log_snapshot.len(), 4 + 4 + 2, "a/c 各 4 次 + b 2 次");
    }

    #[test]
    fn all_files_failed_marks_run_failed() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let log: Arc<Mutex<Vec<(String, &'static str)>>> = Arc::new(Mutex::new(Vec::new()));
        let registry = ExecutorRegistry {
            save_resource: FakeStep::failing("s1", &log, "a.pdf"),
            pdf_extract: FakeStep::failing("s2", &log, "b.pdf"),
            ai_template: FakeStep::ok("s3", &log),
            create_note: FakeStep::ok("s4", &log),
            // 新槽位（任务 12-07）：本测试管道不含这两类步骤，仅补全注册表
            collect_period: FakeStep::ok("s5", &log),
            write_diary: FakeStep::ok("s6", &log),
        };
        let files: Vec<PathBuf> = ["a.pdf", "b.pdf"]
            .iter()
            .map(|n| plain_file(dir.path(), n))
            .collect();
        let (outcome, _sink, _abort) = run_with(deps.clone(), registry, def(four_steps()), files);
        assert_eq!(outcome.status, "failed");
        assert_eq!(outcome.ok_files, 0);
    }

    #[test]
    fn abort_stops_at_step_boundary_and_records_aborted() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let log: Arc<Mutex<Vec<(String, &'static str)>>> = Arc::new(Mutex::new(Vec::new()));
        let abort = Arc::new(AtomicBool::new(false));
        let (started_tx, started_rx) = mpsc::channel();
        let registry = ExecutorRegistry {
            // 闸门挡住并发 2 的两个在跑文件（a、b），保证确定性：
            // c 未被领取；置位中止后 a/b 当前步骤跑完即停（边界检查点）
            save_resource: Arc::new(AbortGateStep {
                slot: "gate",
                log: Arc::clone(&log),
                gate_files: vec!["a.pdf".to_string(), "b.pdf".to_string()],
                abort_flag: Arc::clone(&abort),
                started_tx: Mutex::new(started_tx),
            }),
            pdf_extract: FakeStep::ok("s2", &log),
            ai_template: FakeStep::ok("s3", &log),
            create_note: FakeStep::ok("s4", &log),
            // 新槽位（任务 12-07）：本测试管道不含这两类步骤，仅补全注册表
            collect_period: FakeStep::ok("s5", &log),
            write_diary: FakeStep::ok("s6", &log),
        };

        let files: Vec<PathBuf> = ["a.pdf", "b.pdf", "c.pdf"]
            .iter()
            .map(|n| plain_file(dir.path(), n))
            .collect();
        let sink = CollectingSink::new();
        let spec = PipelineRunSpec {
            run_id: "run-abort".to_string(),
            pipeline: def(simple_steps()),
            file_paths: files,
            job_context: None,
            period_context: None,
            source: "manual",
            schedule_id: None,
        };
        let handle = std::thread::spawn({
            let deps = Arc::clone(&deps);
            let sink = Arc::clone(&sink);
            let abort = Arc::clone(&abort);
            move || {
                run_pipeline(
                    deps as Arc<dyn StepDeps>,
                    Arc::new(registry),
                    spec,
                    abort,
                    Arc::clone(&sink) as Arc<dyn ProgressSink>,
                )
            }
        });

        // 等并发 2 的两个文件（a/b）都进入闸门步骤后置位中止
        for _ in 0..2 {
            started_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("闸门步骤应发出已启动信号");
        }
        abort.store(true, Ordering::SeqCst);
        let outcome = handle.join().unwrap();

        assert_eq!(outcome.status, "aborted");
        // a/b 当前步骤跑完即停（边界检查点未过）→ 未完成；c 从未被领取
        assert_eq!(outcome.ok_files, 0);
        let conn = deps.conn.lock().unwrap();
        let runs = store::list_runs(&conn, 10).unwrap();
        assert_eq!(runs[0].status, "aborted");
        let summary = &runs[0].summary;
        assert_eq!(summary.len(), 3);
        assert!(
            summary.iter().all(|s| !s.ok),
            "全部文件均未完成: {summary:?}"
        );
        assert!(
            summary.iter().all(|s| s.error.contains("已中止")),
            "{}",
            summary[0].error
        );

        // 收尾事件为 aborted
        let last = sink.events.lock().unwrap().last().unwrap().clone();
        assert_eq!(last.state, "aborted");
        assert_eq!(last.file_name, "");
    }

    #[test]
    fn concurrency_is_limited_to_two_workers() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));
        let calls = Arc::new(AtomicUsize::new(0));
        let step = Arc::new(CountingStep {
            in_flight: Arc::clone(&in_flight),
            max_seen: Arc::clone(&max_seen),
            calls: Arc::clone(&calls),
            sleep_ms: 30,
        });
        let registry = ExecutorRegistry {
            save_resource: step.clone(),
            pdf_extract: step.clone(),
            ai_template: step.clone(),
            create_note: step.clone(),
            collect_period: step.clone(),
            write_diary: step,
        };
        let files: Vec<PathBuf> = ["a.pdf", "b.pdf", "c.pdf", "d.pdf"]
            .iter()
            .map(|n| plain_file(dir.path(), n))
            .collect();
        let (outcome, _sink, _abort) = run_with(deps, registry, def(simple_steps()), files);

        assert_eq!(outcome.status, "done");
        assert_eq!(outcome.ok_files, 4);
        assert_eq!(calls.load(Ordering::SeqCst), 8, "4 文件 × 2 步骤");
        assert_eq!(
            max_seen.load(Ordering::SeqCst),
            2,
            "文件级并发应恰为 2（4 个文件 2 个工作线程）"
        );
    }

    #[test]
    fn skips_non_pdf_files_only_when_pipeline_extracts_pdf() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let log: Arc<Mutex<Vec<(String, &'static str)>>> = Arc::new(Mutex::new(Vec::new()));
        let registry = ExecutorRegistry {
            save_resource: FakeStep::ok("s1", &log),
            pdf_extract: FakeStep::ok("s2", &log),
            ai_template: FakeStep::ok("s3", &log),
            create_note: FakeStep::ok("s4", &log),
            // 新槽位（任务 12-07）：本测试管道不含这两类步骤，仅补全注册表
            collect_period: FakeStep::ok("s5", &log),
            write_diary: FakeStep::ok("s6", &log),
        };

        // 含 pdf-extract：txt 被预过滤跳过，大小写 .PDF 通过
        let steps = vec![
            PipelineStep::PdfExtract,
            PipelineStep::CreateNote {
                kind: NoteKind::Card,
                tags: vec![],
            },
        ];
        let files: Vec<PathBuf> = ["a.pdf", "b.txt", "c.PDF"]
            .iter()
            .map(|n| plain_file(dir.path(), n))
            .collect();
        let (outcome, sink, _abort) = run_with(Arc::clone(&deps), registry, def(steps), files);

        assert_eq!(outcome.status, "done");
        assert_eq!(outcome.ok_files, 2);
        let summary_runs = store::list_runs(&deps.conn.lock().unwrap(), 10).unwrap();
        let b = summary_runs[0]
            .summary
            .iter()
            .find(|s| s.file_name == "b.txt")
            .unwrap();
        assert!(!b.ok);
        assert_eq!(b.error, "非 PDF 文件，已跳过");

        // 跳过文件有 failed 事件，且不进入执行（无 running 事件）
        let states = sink.states();
        assert!(states.contains(&(
            "b.txt".to_string(),
            "failed".to_string(),
            STEP_PDF_EXTRACT.to_string()
        )));
        assert!(!states.contains(&("b.txt".to_string(), "running".to_string(), "s1".to_string())));
        // c.PDF 正常执行
        assert!(states.contains(&(
            "c.PDF".to_string(),
            "ok".to_string(),
            STEP_CREATE_NOTE.to_string()
        )));

        // 管道无 pdf-extract 时 txt 不被跳过
        let log2: Arc<Mutex<Vec<(String, &'static str)>>> = Arc::new(Mutex::new(Vec::new()));
        let registry2 = ExecutorRegistry {
            save_resource: FakeStep::ok("s1", &log2),
            pdf_extract: FakeStep::ok("s2", &log2),
            ai_template: FakeStep::ok("s3", &log2),
            create_note: FakeStep::ok("s4", &log2),
            // 新槽位（任务 12-07）：本测试管道不含这两类步骤，仅补全注册表
            collect_period: FakeStep::ok("s5", &log2),
            write_diary: FakeStep::ok("s6", &log2),
        };
        let files2 = vec![plain_file(dir.path(), "b.txt")];
        let (outcome2, _sink2, _abort2) =
            run_with(Arc::clone(&deps), registry2, def(simple_steps()), files2);
        assert_eq!(outcome2.ok_files, 1);
    }

    #[test]
    fn registry_resolves_known_step_types_only() {
        let registry = ExecutorRegistry::default_registry();
        // 未知步骤类型（serde 已拒绝非法 type，此处验证注册表解析路径本身）
        assert!(registry.get("ocr").is_none());
        assert!(registry.get(STEP_SAVE_RESOURCE).is_some());
        assert!(registry.get(STEP_PDF_EXTRACT).is_some());
        assert!(registry.get(STEP_AI_TEMPLATE).is_some());
        assert!(registry.get(STEP_CREATE_NOTE).is_some());
        assert!(registry.get(STEP_COLLECT_PERIOD).is_some());
        assert!(registry.get(STEP_WRITE_DIARY).is_some());
    }

    // ---- 真实步骤 + 假 LLM 端到端（pdf fixture → ai-template → create-note）----

    #[test]
    fn real_steps_end_to_end_with_fake_llm() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));

        // 模板（含 frontmatter tags）
        std::fs::create_dir_all(&deps.templates_dir).unwrap();
        templates_store::upsert_template(
            &deps.templates_dir,
            &crate::templates::store::TemplateUpsertInput {
                file_name: None,
                name: "读书笔记".to_string(),
                kind: NoteKind::Long,
                tags: vec!["读书".to_string(), "输出".to_string()],
                content: "## 一句话总结\n\n## 要点\n".to_string(),
            },
        )
        .unwrap();

        // 假 LLM：校验 prompt 含模板正文 + 附加指令 + PDF 文本，返回填充结果
        let llm = FakeLlm::ok("## 一句话总结\n\n这本书讲 X。\n\n## 要点\n\n- 要点一");
        let registry = ExecutorRegistry::with_llm(llm.clone());

        // PDF fixture（含文本层）
        let pdf_path = pdf::write_pdf(
            dir.path(),
            "样例论文.pdf",
            &pdf::build_min_pdf(b"BT /F1 12 Tf 72 720 Td (Hello QYNote) Tj ET\n"),
        );

        let steps = vec![
            PipelineStep::SaveResource {
                category: Some(ResourceCategory::Document),
            },
            PipelineStep::PdfExtract,
            PipelineStep::AiTemplate {
                template_file_name: "读书笔记.md".to_string(),
                extra_instruction: Some("要点式表达".to_string()),
            },
            PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec!["读书".to_string()],
            },
        ];
        let (outcome, _sink, _abort) = run_with(deps.clone(), registry, def(steps), vec![pdf_path]);

        assert_eq!(outcome.status, "done");
        assert_eq!((outcome.ok_files, outcome.total_files), (1, 1));

        // prompt 组装（design §3.2）
        let prompts = llm.prompts.lock().unwrap();
        assert_eq!(prompts.len(), 1);
        let prompt = &prompts[0];
        assert!(prompt.contains("结构化笔记助手"));
        assert!(prompt.contains("## 一句话总结"), "应含模板正文");
        assert!(prompt.contains("要点式表达"), "应含附加指令");
        assert!(prompt.contains("Hello"), "应含 PDF 提取文本");

        // 笔记：标题 = 文件名去扩展名；tags = 步骤 ∪ 模板去重；正文 = LLM 输出
        let conn = deps.conn.lock().unwrap();
        let note_id = {
            let mut stmt = conn
                .prepare("SELECT id FROM notes WHERE title = '样例论文' AND kind = 'long'")
                .unwrap();
            let mut rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.next().unwrap().unwrap()
        };
        {
            let mut stmt = conn
                .prepare(
                    "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
                     WHERE nt.note_id = ?1 ORDER BY t.name",
                )
                .unwrap();
            let tags: Vec<String> = stmt
                .query_map(rusqlite::params![note_id], |r| r.get(0))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            assert_eq!(
                tags,
                vec!["读书".to_string(), "输出".to_string()],
                "tags = 步骤 tags ∪ 模板 tags（去重）"
            );
        }

        // 资源已入库（分类 document）
        let res_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM resources WHERE category = 'document'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(res_count, 1);

        // 运行摘要含 noteIds
        drop(conn);
        let runs = {
            let conn = deps.conn.lock().unwrap();
            store::list_runs(&conn, 10).unwrap()
        };
        assert_eq!(runs[0].summary[0].note_ids.len(), 1);
    }

    // ---- 步骤单测：ai-template / create-note ----

    #[test]
    fn ai_template_requires_text_and_non_empty_output() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let step = AiTemplateStep::new(FakeLlm::ok("  "));

        // 无文本来源 → 明确错误
        let mut job = FileJob::new("a.pdf".to_string(), dir.path().join("a.pdf"));
        let err = step
            .run(
                &PipelineStep::AiTemplate {
                    template_file_name: "t.md".to_string(),
                    extra_instruction: None,
                },
                deps.as_ref() as &dyn StepDeps,
                &mut job,
            )
            .unwrap_err();
        assert!(err.contains("PDF 解析"), "{err}");

        // LLM 输出全空白 → 拒绝
        std::fs::create_dir_all(&deps.templates_dir).unwrap();
        templates_store::upsert_template(
            &deps.templates_dir,
            &crate::templates::store::TemplateUpsertInput {
                file_name: None,
                name: "t".to_string(),
                kind: NoteKind::Card,
                tags: vec![],
                content: "模板正文".to_string(),
            },
        )
        .unwrap();
        job.text_buf = Some("正文".to_string());
        let err = step
            .run(
                &PipelineStep::AiTemplate {
                    template_file_name: "t.md".to_string(),
                    extra_instruction: None,
                },
                deps.as_ref() as &dyn StepDeps,
                &mut job,
            )
            .unwrap_err();
        assert!(err.contains("AI 返回内容为空"), "{err}");

        // LLM 失败原因透传
        let failing = AiTemplateStep::new(FakeLlm::fail("模拟断网"));
        let err = failing
            .run(
                &PipelineStep::AiTemplate {
                    template_file_name: "t.md".to_string(),
                    extra_instruction: None,
                },
                deps.as_ref() as &dyn StepDeps,
                &mut job,
            )
            .unwrap_err();
        assert!(err.contains("断网"), "{err}");

        // 模板缺失 → 可读错误
        let ok_step = AiTemplateStep::new(FakeLlm::ok("结果"));
        let err = ok_step
            .run(
                &PipelineStep::AiTemplate {
                    template_file_name: "缺.md".to_string(),
                    extra_instruction: None,
                },
                deps.as_ref() as &dyn StepDeps,
                &mut job,
            )
            .unwrap_err();
        assert!(err.contains("模板不存在"), "{err}");
    }

    #[test]
    fn create_note_merges_step_and_template_tags_and_requires_content() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let step = CreateNoteStep;

        // 无内容来源 → 错误
        let mut job = FileJob::new("读书摘要.pdf".to_string(), dir.path().join("读书摘要.pdf"));
        let err = step
            .run(
                &PipelineStep::CreateNote {
                    kind: NoteKind::Card,
                    tags: vec![],
                },
                deps.as_ref() as &dyn StepDeps,
                &mut job,
            )
            .unwrap_err();
        assert!(err.contains("内容来源"), "{err}");

        // 步骤 tags ∪ 模板 tags 去重（步骤在前），标题去扩展名
        job.text_buf = Some("从 PDF 提取的文本".to_string());
        job.filled_content = Some("  AI 填充正文  ".to_string());
        job.template_tags = vec!["读书".to_string(), "输出".to_string()];
        let message = step
            .run(
                &PipelineStep::CreateNote {
                    kind: NoteKind::Long,
                    tags: vec!["读书".to_string(), "摘录".to_string()],
                },
                deps.as_ref() as &dyn StepDeps,
                &mut job,
            )
            .unwrap();
        assert!(message.contains("读书摘要"), "{message}");
        assert_eq!(job.note_ids.len(), 1);

        let conn = deps.conn.lock().unwrap();
        let note_id = job.note_ids[0].clone();
        let (title, kind): (String, String) = conn
            .query_row(
                "SELECT title, kind FROM notes WHERE id = ?1",
                rusqlite::params![note_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(title, "读书摘要");
        assert_eq!(kind, "long");
        // 步骤 tags ∪ 模板 tags 去重：步骤在前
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
        assert_eq!(
            tags,
            vec!["读书".to_string(), "摘录".to_string(), "输出".to_string()]
        );
        drop(stmt);
        drop(conn);
        let content =
            std::fs::read_to_string(deps.notes_dir.join(format!("{note_id}.md"))).unwrap();
        assert_eq!(
            content.trim(),
            "AI 填充正文",
            "filledContent 优先于 textBuf"
        );
    }

    #[test]
    fn create_note_composes_metadata_seed_separator_and_ai_content() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        std::fs::create_dir_all(&deps.templates_dir).unwrap();
        templates_store::upsert_template(
            &deps.templates_dir,
            &crate::templates::store::TemplateUpsertInput {
                file_name: None,
                name: "t".to_string(),
                kind: NoteKind::Long,
                tags: vec![],
                content: "## 要点\n".to_string(),
            },
        )
        .unwrap();

        // 假 LLM 填充 → create-note：seed 元数据区经 apply_seed_context 传入
        let ai = AiTemplateStep::new(FakeLlm::ok("## 要点\n\n假 LLM 填充的研究要点"));
        let create = CreateNoteStep;
        let mut job = FileJob::new("论文.pdf".to_string(), dir.path().join("论文.pdf"));
        job.apply_seed_context(&JobSeedContext {
            metadata_note_md: Some(
                "# 文献：测试论文\n\n- **作者**：张三\n\n## 摘要\n\n这是摘要原文。".to_string(),
            ),
            resource_link_md: Some("[打开 PDF 原文](resource://r1)".to_string()),
            ..JobSeedContext::default()
        });
        job.text_buf = Some("PDF 提取文本".to_string());

        let ai_step = PipelineStep::AiTemplate {
            template_file_name: "t.md".to_string(),
            extra_instruction: None,
        };
        ai.run(&ai_step, deps.as_ref() as &dyn StepDeps, &mut job)
            .unwrap();
        create
            .run(
                &PipelineStep::CreateNote {
                    kind: NoteKind::Long,
                    tags: vec![],
                },
                deps.as_ref() as &dyn StepDeps,
                &mut job,
            )
            .unwrap();

        let content =
            std::fs::read_to_string(deps.notes_dir.join(format!("{}.md", job.note_ids[0])))
                .unwrap();
        // 顺序：链接行 → 元数据区（## 摘要）→ 分隔线 → AI 填充内容
        let link_pos = content.find("[打开 PDF 原文]").expect("链接行应前置保留");
        let meta_pos = content.find("## 摘要").expect("应含元数据区摘要标题");
        let sep_pos = content
            .find("\n\n---\n\n")
            .expect("元数据区与 AI 内容间应有分隔线");
        let ai_pos = content
            .find("假 LLM 填充的研究要点")
            .expect("应含假 LLM 填充内容");
        assert!(
            link_pos < meta_pos && meta_pos < sep_pos && sep_pos < ai_pos,
            "顺序应为 链接行 → 元数据区 → 分隔线 → AI 内容: {content}"
        );
        assert!(
            content.contains("这是摘要原文。"),
            "元数据区原文保留: {content}"
        );
    }

    #[test]
    fn create_note_without_metadata_seed_matches_previous_shape() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        let step = CreateNoteStep;

        // 无 seed：与原行为一致（正文即填充内容，不含元数据区与分隔线）
        let mut job = FileJob::new("普通文件.pdf".to_string(), dir.path().join("普通文件.pdf"));
        job.filled_content = Some("AI 填充正文".to_string());
        step.run(
            &PipelineStep::CreateNote {
                kind: NoteKind::Long,
                tags: vec![],
            },
            deps.as_ref() as &dyn StepDeps,
            &mut job,
        )
        .unwrap();

        let content =
            std::fs::read_to_string(deps.notes_dir.join(format!("{}.md", job.note_ids[0])))
                .unwrap();
        assert_eq!(content.trim(), "AI 填充正文");
        assert!(
            !content.contains("## 摘要"),
            "无 seed 不应出现元数据区: {content}"
        );
        assert!(
            !content.contains("\n\n---\n\n"),
            "无 seed 不应出现分隔线: {content}"
        );
    }

    #[test]
    fn embeds_selected_figure_page_only_once_and_rejects_unknown_pages() {
        let body = "图 3 给出了主要对照。\n[[图页7]]\n[[图页99]]\n[[图页7]]";
        let result = embed_figure_pages(body, "paper", &[(2, "Fig. 1".into()), (7, "图 3".into())]);
        assert_eq!(result.matches("resource://paper#page=7").count(), 1);
        assert!(!result.contains("#page=2") && !result.contains("[[图页"));
    }

    #[test]
    fn template_prompt_includes_template_instruction_and_text() {
        let prompt = build_template_prompt("## 模板\n", Some(" 附加指令 "), "正文文本");
        assert!(prompt.contains("严格按照以下模板结构"));
        assert!(prompt.contains("## 模板"));
        assert!(prompt.contains("附加指令"));
        assert!(prompt.starts_with("你是结构化笔记助手"));
        assert!(prompt.ends_with("正文文本"));

        // 无附加指令时不出现空段
        let bare = build_template_prompt("模板", None, "内容");
        assert!(!bare.contains("附加指令"));
    }

    // ---- 全局互斥 ----

    #[test]
    fn try_begin_run_is_exclusive() {
        let guard = PipelineRunGuard::new();
        let running = try_begin_run(&guard).unwrap();
        let err = try_begin_run(&guard).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(ref m) if m.contains("正在执行")));
        drop(running);
        // 释放后可再次占用
        let _again = try_begin_run(&guard).unwrap();
    }

    // ---- 任务 12-07：时段收集 / 写日记 / 合成作业 ----

    use crate::jobs::model::local_window_ms_bounds;

    /// 造时段上下文：单日窗口 2026-12-06（diary_target_date 同日）。
    fn daily_context(date: &str) -> PeriodContext {
        PeriodContext {
            window_start_date: date.to_string(),
            window_end_date: date.to_string(),
            diary_target_date: Some(date.to_string()),
            report_title: None,
            sources: PeriodSources::default(),
            catch_up: false,
        }
    }

    /// 造日记条目。
    fn write_diary(dir: &Path, date: &str, content: &str) {
        let parsed = diary::store::parse_entry_date(date).unwrap();
        diary::store::save_entry(dir, parsed, content).unwrap();
    }

    /// 直接写 todos.json（可控制 completed_at，绕过 upsert 的 now 推断）。
    fn write_todos_fixture(dir: &Path, entries: &[serde_json::Value]) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(
            dir.join("todos.json"),
            serde_json::to_string(entries).unwrap(),
        )
        .unwrap();
    }

    fn todo_fixture(
        id: &str,
        title: &str,
        done: bool,
        todo_type: &str,
        completed_at: Option<u64>,
    ) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "title": title,
            "done": done,
            "type": todo_type,
            "date": null,
            "createdAt": 1u64,
            "updatedAt": 2u64,
            "completedAt": completed_at,
        })
    }

    fn period_collector_test_setup() -> (tempfile::TempDir, TestDeps) {
        let dir = tempfile::tempdir().unwrap();
        let deps = TestDeps::new(&dir);
        (dir, deps)
    }

    #[test]
    fn collect_period_collectors_filter_by_window() {
        let (_dir, deps) = period_collector_test_setup();

        // 日记：窗口内一天 + 窗口外一天 + 窗口内空内容一天
        write_diary(&deps.diary_dir, "2026-12-06", "今天写了周报。");
        write_diary(&deps.diary_dir, "2026-12-01", "窗口外的日记不应出现。");
        write_diary(&deps.diary_dir, "2026-12-07", "");

        // 待办：窗口内完成 / 窗口外完成 / 旧数据 done 无完成时间 / 未完成
        let (ms_start, _ms_end) = local_window_ms_bounds("2026-12-06", "2026-12-06").unwrap();
        write_todos_fixture(
            &deps.todos_dir,
            &[
                todo_fixture(
                    "11111111-2222-4333-8444-555555555555",
                    "整理书桌",
                    true,
                    "important-urgent",
                    Some((ms_start + 1000) as u64),
                ),
                todo_fixture(
                    "22222222-3333-4ccc-8ddd-444444444444",
                    "窗口外完成",
                    true,
                    "normal",
                    Some((ms_start - 1000) as u64),
                ),
                todo_fixture(
                    "33333333-4444-4ccc-8ddd-444444444444",
                    "旧数据无完成时间",
                    true,
                    "normal",
                    None,
                ),
                todo_fixture(
                    "44444444-5555-4ccc-8ddd-444444444444",
                    "未完成待办",
                    false,
                    "normal",
                    Some((ms_start + 1000) as u64),
                ),
            ],
        );

        // 笔记：一条窗口内（updated_at = 窗口起点）、一条窗口外
        let note_in = notes_service::create_note(
            &mut deps.conn.lock().unwrap(),
            &deps.notes_dir,
            CreateNoteInput {
                kind: crate::notes::model::NoteKind::Long,
                title: "窗口内笔记".to_string(),
                content: Some("x".to_string()),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap();
        let note_out = notes_service::create_note(
            &mut deps.conn.lock().unwrap(),
            &deps.notes_dir,
            CreateNoteInput {
                kind: crate::notes::model::NoteKind::Card,
                title: "窗口外笔记".to_string(),
                content: Some("x".to_string()),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap();
        {
            let conn = deps.conn.lock().unwrap();
            let (start_utc, _end) =
                crate::jobs::model::local_window_utc_bounds("2026-12-06", "2026-12-06").unwrap();
            conn.execute(
                "UPDATE notes SET updated_at = ?1 WHERE id = ?2",
                rusqlite::params![start_utc, note_in.summary.id],
            )
            .unwrap();
            conn.execute(
                "UPDATE notes SET updated_at = '2020-01-01T00:00:00.000000Z' WHERE id = ?1",
                rusqlite::params![note_out.summary.id],
            )
            .unwrap();
        }

        let context = daily_context("2026-12-06");
        let collected = collect_period_impl(
            &deps.diary_dir,
            &deps.todos_dir,
            |start, end| {
                let conn = deps.conn.lock().unwrap();
                notes_service::list_notes_in_window(&conn, start, end)
            },
            &context,
            &PeriodSources::default(),
        )
        .unwrap();

        // 日记：窗口内非空一天，`### 日期` 分节
        let diary_md = collected.diary_md.clone().unwrap();
        assert!(diary_md.contains("### 2026-12-06"), "{diary_md}");
        assert!(diary_md.contains("今天写了周报。"));
        assert!(!diary_md.contains("窗口外"), "{diary_md}");

        // 待办：仅窗口内完成的条目（旧数据与未完成不参与）
        let todos_md = collected.todos_md.clone().unwrap();
        assert!(todos_md.contains("- [x] 整理书桌（重要紧急）"), "{todos_md}");
        assert!(!todos_md.contains("窗口外完成"));
        assert!(!todos_md.contains("旧数据无完成时间"));
        assert!(!todos_md.contains("未完成待办"));

        // 笔记：仅窗口内 updated_at
        let notes_md = collected.notes_md.clone().unwrap();
        assert!(notes_md.contains("《窗口内笔记》"), "{notes_md}");
        assert!(!notes_md.contains("窗口外笔记"));

        // 组装 Markdown（design §5.3 三节形态）
        let markdown = assemble_period_markdown(&context, &collected).unwrap();
        assert!(markdown.starts_with("# 时段内容（2026-12-06）"));
        assert!(markdown.contains("## 日记"));
        assert!(markdown.contains("## 已完成待办"));
        assert!(markdown.contains("## 笔记动态"));

        // 来源开关：全部关闭 → 收集结果全空 → 组装报错
        let none = collect_period_impl(
            &deps.diary_dir,
            &deps.todos_dir,
            |_, _| Ok(Vec::new()),
            &context,
            &PeriodSources {
                diary: false,
                todos: false,
                notes: false,
            },
        )
        .unwrap();
        assert!(none.all_empty());
        assert_eq!(
            assemble_period_markdown(&context, &none).unwrap_err(),
            "时段内无任何可归纳内容"
        );

        // 有数据来源全空（空库）同样报错
        let empty_dir = tempfile::tempdir().unwrap();
        let empty_deps = TestDeps::new(&empty_dir);
        let empty = collect_period_impl(
            &empty_deps.diary_dir,
            &empty_deps.todos_dir,
            |_, _| Ok(Vec::new()),
            &context,
            &PeriodSources::default(),
        )
        .unwrap();
        assert!(empty.all_empty());
    }

    #[test]
    fn assemble_period_marks_empty_sources_and_multi_day_range() {
        let context = PeriodContext {
            window_start_date: "2026-12-01".to_string(),
            window_end_date: "2026-12-07".to_string(),
            diary_target_date: None,
            report_title: None,
            sources: PeriodSources::default(),
            catch_up: false,
        };
        let collected = CollectedPeriod {
            diary_md: Some("### 2026-12-03\n\n内容".to_string()),
            todos_md: None,
            notes_md: Some("- 《笔记》（2026-12-05 10:00）".to_string()),
        };
        let markdown = assemble_period_markdown(&context, &collected).unwrap();
        assert!(markdown.contains("# 时段内容（2026-12-01 ~ 2026-12-07）"));
        assert!(markdown.contains("### 2026-12-03"));
        assert!(markdown.contains("（本时段无记录）"), "无内容的来源注明");
        assert_eq!(markdown.matches("（本时段无记录）").count(), 1);
    }

    #[test]
    fn collect_period_step_requires_period_context_on_normal_files() {
        let dir = tempfile::tempdir().unwrap();
        let deps = TestDeps::new(&dir);
        let mut job = FileJob::new("普通.pdf".to_string(), dir.path().join("普通.pdf"));
        let err = CollectPeriodStep
            .run(
                &PipelineStep::CollectPeriod {
                    sources: Default::default(),
                },
                &deps as &dyn StepDeps,
                &mut job,
            )
            .unwrap_err();
        assert!(err.contains("时段上下文"), "{err}");

        // write-diary 同理缺上下文 / 缺填充内容
        let mut job = FileJob::new("普通.pdf".to_string(), dir.path().join("普通.pdf"));
        let err = WriteDiaryStep
            .run(
                &PipelineStep::WriteDiary {
                    heading: "AI 归纳".to_string(),
                },
                &deps as &dyn StepDeps,
                &mut job,
            )
            .unwrap_err();
        assert!(err.contains("AI 模板解析"), "{err}");
        job.filled_content = Some("内容".to_string());
        let err = WriteDiaryStep
            .run(
                &PipelineStep::WriteDiary {
                    heading: "AI 归纳".to_string(),
                },
                &deps as &dyn StepDeps,
                &mut job,
            )
            .unwrap_err();
        assert!(err.contains("目标日记日期"), "{err}");
    }

    #[test]
    fn synthetic_job_runs_collect_period_ai_write_diary_chain() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));

        // fixture：窗口内日记 + 窗口内完成待办（笔记来源留空 → 该节注明「无记录」）
        write_diary(&deps.diary_dir, "2026-12-06", "上午完成了日报功能。");
        let (ms_start, _ms_end) = local_window_ms_bounds("2026-12-06", "2026-12-06").unwrap();
        write_todos_fixture(
            &deps.todos_dir,
            &[todo_fixture(
                "11111111-2222-4333-8444-555555555555",
                "归纳昨日记",
                true,
                "normal",
                Some((ms_start + 1000) as u64),
            )],
        );

        // 模板 + 假 LLM
        std::fs::create_dir_all(&deps.templates_dir).unwrap();
        templates_store::upsert_template(
            &deps.templates_dir,
            &crate::templates::store::TemplateUpsertInput {
                file_name: None,
                name: "日报归纳".to_string(),
                kind: NoteKind::Long,
                tags: vec![],
                content: "## 今日要点\n".to_string(),
            },
        )
        .unwrap();
        let llm = FakeLlm::ok("## 今日要点\n\n- 完成日报功能\n- 归纳昨日记");
        let registry = ExecutorRegistry::with_llm(llm.clone());

        let steps = vec![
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
        let sink = CollectingSink::new();
        let abort = Arc::new(AtomicBool::new(false));
        let outcome = run_pipeline(
            deps.clone() as Arc<dyn StepDeps>,
            Arc::new(registry),
            PipelineRunSpec {
                run_id: "run-period".to_string(),
                pipeline: def(steps),
                file_paths: vec![], // file_paths 保持为空（合成作业注入）
                job_context: None,
                period_context: Some(daily_context("2026-12-06")),
                source: "scheduled",
                schedule_id: Some("sched-1".to_string()),
            },
            Arc::clone(&abort),
            Arc::clone(&sink) as Arc<dyn ProgressSink>,
        );

        assert_eq!(outcome.status, "done");
        assert_eq!((outcome.ok_files, outcome.total_files), (1, 1), "合成作业计入 total_files");

        // prompt 收到时段 Markdown（含日记原文与待办）
        let prompts = llm.prompts.lock().unwrap();
        assert_eq!(prompts.len(), 1);
        assert!(prompts[0].contains("# 时段内容（2026-12-06）"), "{}", prompts[0]);
        assert!(prompts[0].contains("上午完成了日报功能。"));
        assert!(prompts[0].contains("- [x] 归纳昨日记（普通）"));
        assert!(prompts[0].contains("## 笔记动态"));
        drop(prompts);

        // write-diary 落盘：日记新增「## AI 归纳」小节，原文保留
        let entry = diary::store::get_entry(
            &deps.diary_dir,
            diary::store::parse_entry_date("2026-12-06").unwrap(),
        )
        .unwrap();
        let ai_pos = entry.content.find("## AI 归纳").expect("应有 AI 归纳小节");
        let orig_pos = entry.content.find("上午完成了日报功能。").expect("原文保留");
        assert!(orig_pos < ai_pos, "追加小节不破坏原文: {}", entry.content);
        assert!(entry.content.contains("完成日报功能"));

        // 运行记录：source/schedule_id 落库（迁移 v16 两列）
        let conn = deps.conn.lock().unwrap();
        let (source, schedule_id): (String, Option<String>) = conn
            .query_row(
                "SELECT source, schedule_id FROM pipeline_runs WHERE id = 'run-period'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((source.as_str(), schedule_id.as_deref()), ("scheduled", Some("sched-1")));
    }

    #[test]
    fn synthetic_report_title_flows_into_create_note_title() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));

        // 窗口内日记（保证收集非空）
        write_diary(&deps.diary_dir, "2026-12-06", "本周读了两篇论文。");

        std::fs::create_dir_all(&deps.templates_dir).unwrap();
        templates_store::upsert_template(
            &deps.templates_dir,
            &crate::templates::store::TemplateUpsertInput {
                file_name: None,
                name: "周报归纳".to_string(),
                kind: NoteKind::Long,
                tags: vec!["周报".to_string()],
                content: "## 本周要点\n".to_string(),
            },
        )
        .unwrap();
        let llm = FakeLlm::ok("## 本周要点\n\n- 读完两篇论文");
        let registry = ExecutorRegistry::with_llm(llm);

        let context = PeriodContext {
            window_start_date: "2026-11-30".to_string(),
            window_end_date: "2026-12-06".to_string(),
            diary_target_date: None, // weekly：周报走 create-note
            report_title: Some("周报 2026-W49".to_string()),
            sources: PeriodSources {
                diary: true,
                todos: false,
                notes: false,
            },
            catch_up: false,
        };
        let steps = vec![
            PipelineStep::CollectPeriod {
                sources: PeriodSources {
                    diary: true,
                    todos: false,
                    notes: false,
                },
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
        let sink = CollectingSink::new();
        let outcome = run_pipeline(
            deps.clone() as Arc<dyn StepDeps>,
            Arc::new(registry),
            PipelineRunSpec {
                run_id: "run-weekly".to_string(),
                pipeline: def(steps),
                file_paths: vec![],
                job_context: None,
                period_context: Some(context),
                source: "scheduled",
                schedule_id: None,
            },
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&sink) as Arc<dyn ProgressSink>,
        );

        assert_eq!(outcome.status, "done", "周报链应成功");
        // 合成作业文件名 = report_title + .md → create-note 标题去扩展名
        let conn = deps.conn.lock().unwrap();
        let (title, kind): (String, String) = conn
            .query_row(
                "SELECT title, kind FROM notes WHERE title LIKE '周报 %'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((title.as_str(), kind.as_str()), ("周报 2026-W49", "long"));
    }

    #[test]
    fn collect_period_all_sources_empty_fails_job_and_run() {
        let dir = tempfile::tempdir().unwrap();
        let deps = Arc::new(TestDeps::new(&dir));
        // 空 fixture（不写任何日记/待办/笔记）

        let llm = FakeLlm::ok("不应被调用");
        let registry = ExecutorRegistry::with_llm(llm);
        let steps = vec![PipelineStep::CollectPeriod {
            sources: Default::default(),
        }];
        let sink = CollectingSink::new();
        let outcome = run_pipeline(
            deps.clone() as Arc<dyn StepDeps>,
            Arc::new(registry),
            PipelineRunSpec {
                run_id: "run-empty".to_string(),
                pipeline: def(steps),
                file_paths: vec![],
                job_context: None,
                period_context: Some(daily_context("2026-12-06")),
                source: "scheduled",
                schedule_id: None,
            },
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&sink) as Arc<dyn ProgressSink>,
        );

        // 全部来源为空 → 合成作业失败 → 运行 failed
        assert_eq!(outcome.status, "failed");
        assert_eq!(outcome.ok_files, 0);
        let conn = deps.conn.lock().unwrap();
        let summary_json: String = conn
            .query_row(
                "SELECT summary_json FROM pipeline_runs WHERE id = 'run-empty'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(summary_json.contains("时段内无任何可归纳内容"), "{summary_json}");
        // 失败消息带步骤标签
        let failed_event = sink
            .events
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.state == "failed")
            .cloned()
            .expect("应有 failed 事件");
        assert_eq!(failed_event.file_name, "时段内容.md");
        assert!(failed_event.message.contains("收集时段内容"), "{failed_event:?}");
    }
}
