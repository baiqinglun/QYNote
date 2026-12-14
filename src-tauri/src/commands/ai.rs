//! AI 助手命令：配置读写、连接测试、Agent 对话控制，
//! 以及知识库记忆层（读取 / 整理 / 开关 / 打开目录，任务 11-30-ai-memory）。

use std::path::Path;
use std::time::Duration;

use rusqlite::Connection;
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, State};

use crate::ai::{agent, consolidate, memory, model as ai_model};
use crate::error::{AppError, AppResult};
use crate::storage::library::{open_folder_in_file_manager, LibraryRuntime, LibraryState};

#[tauri::command]
pub fn ai_prompt_templates_list(
    state: State<'_, LibraryState>,
) -> AppResult<Vec<crate::ai::prompt_templates::PromptTemplate>> {
    let guard = lock_library(&state)?;
    crate::ai::prompt_templates::list(&guard.paths.templates_dir.join("ai-prompts"))
}

#[tauri::command]
pub fn ai_prompt_templates_save(
    state: State<'_, LibraryState>,
    item: crate::ai::prompt_templates::PromptTemplate,
    only_if_missing: bool,
) -> AppResult<()> {
    let guard = lock_library(&state)?;
    crate::ai::prompt_templates::save(
        &guard.paths.templates_dir.join("ai-prompts"),
        &item,
        only_if_missing,
    )
}

#[tauri::command]
pub fn ai_prompt_templates_delete(state: State<'_, LibraryState>, id: String) -> AppResult<()> {
    let guard = lock_library(&state)?;
    crate::ai::prompt_templates::delete(&guard.paths.templates_dir.join("ai-prompts"), &id)
}

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("笔记库状态被占用".to_string()))
}

/// 连接测试结果：`models` 为服务端 `/models` 返回的模型 id 列表。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTestConnectionResult {
    pub ok: bool,
    pub models: Vec<String>,
    pub message: String,
}

#[tauri::command]
pub fn get_ai_config(state: State<'_, LibraryState>) -> AppResult<ai_model::AiConfig> {
    let guard = lock_library(&state)?;
    Ok(ai_model::load_ai_config(&guard.conn))
}

#[tauri::command]
pub fn save_ai_config(
    state: State<'_, LibraryState>,
    input: ai_model::AiConfig,
) -> AppResult<ai_model::AiConfig> {
    let guard = lock_library(&state)?;
    ai_model::save_ai_config(&guard.conn, &input)
}

/// 用当前配置测试 `/models` 连通性（不落库，测试的是已保存的配置）。
#[tauri::command]
pub async fn test_ai_connection(
    state: State<'_, LibraryState>,
) -> AppResult<AiTestConnectionResult> {
    let config = {
        let guard = lock_library(&state)?;
        ai_model::load_ai_config(&guard.conn)
    };
    if config.api_key.trim().is_empty() {
        return Err(AppError::InvalidInput("请先填写 API Key".to_string()));
    }

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|err| AppError::Ai(format!("初始化 HTTP 客户端失败: {err}")))?;
    let response = client
        .get(config.models_url())
        .bearer_auth(config.api_key.trim())
        .send()
        .await
        .map_err(|err| AppError::Ai(format!("无法连接到 AI 服务: {err}")))?;

    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        let snippet: String = text.chars().take(200).collect();
        return Ok(AiTestConnectionResult {
            ok: false,
            models: Vec::new(),
            message: format!("服务返回 {status}: {snippet}"),
        });
    }

    let parsed: Value = response
        .json()
        .await
        .map_err(|err| AppError::Ai(format!("解析模型列表失败: {err}")))?;
    let models = parsed["data"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item["id"].as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let message = if models.is_empty() {
        "连接成功，但服务未返回模型列表".to_string()
    } else {
        format!("连接成功，可用模型 {} 个", models.len())
    };
    Ok(AiTestConnectionResult {
        ok: true,
        models,
        message,
    })
}

/// 锁内组装注入 Agent 的记忆文本：开关关闭或记忆为空（或读取失败）时返回
/// `None`，不阻断会话（PRD R3/R5）。
fn build_memory_text(dir: &Path, conn: &Connection) -> Option<String> {
    let enabled = ai_model::ai_memory_enabled(conn);
    match memory::build_memory_context(dir, enabled) {
        Ok(Some(ctx)) => Some(ctx.render()),
        Ok(None) => None,
        Err(err) => {
            log::warn!("组装 AI 记忆上下文失败（本次会话不注入）: {err}");
            None
        }
    }
}

/// 启动一轮 Agent 对话：校验配置、登记中止标记后在后台异步执行，
/// 增量通过 `ai://stream` 事件推送（见 ai::agent 模块文档）。
/// 记忆上下文在本命令的锁内读取完成，后台线程不再碰锁。
#[tauri::command]
pub fn ai_agent_start(
    app: AppHandle,
    state: State<'_, LibraryState>,
    abort_registry: State<'_, agent::AbortRegistry>,
    request_id: String,
    history: Vec<ai_model::AiChatTurn>,
    note_context: Option<String>,
) -> AppResult<()> {
    if request_id.trim().is_empty() {
        return Err(AppError::InvalidInput("requestId 不能为空".to_string()));
    }
    let (config, memory_text) = {
        let guard = lock_library(&state)?;
        let config = ai_model::load_ai_config(&guard.conn);
        config.validate()?;
        let memory_text = build_memory_text(&guard.paths.ai_memory_dir, &guard.conn);
        (config, memory_text)
    };

    let flag = abort_registry.register(&request_id);
    tauri::async_runtime::spawn(agent::run_agent_turn(
        app.clone(),
        config,
        request_id,
        history,
        note_context,
        memory_text,
        flag,
    ));
    Ok(())
}

#[tauri::command]
pub fn ai_agent_abort(
    abort_registry: State<'_, agent::AbortRegistry>,
    request_id: String,
) -> AppResult<()> {
    abort_registry.abort(&request_id);
    Ok(())
}

#[tauri::command]
pub fn ai_chat_save(
    state: State<'_, LibraryState>,
    library_root: String,
    id: String,
    messages: Vec<Value>,
) -> AppResult<crate::ai::chat_history::ChatSummary> {
    let mut guard = lock_library(&state)?;
    if guard.paths.root != std::path::PathBuf::from(library_root) {
        return Err(AppError::InvalidInput(
            "笔记库已切换，请重新打开对话".to_string(),
        ));
    }
    crate::ai::chat_history::save(&mut guard.conn, &id, &messages)
}

#[tauri::command]
pub fn ai_chat_list(
    state: State<'_, LibraryState>,
    library_root: String,
    query: String,
) -> AppResult<Vec<crate::ai::chat_history::ChatSummary>> {
    let guard = lock_library(&state)?;
    if guard.paths.root != std::path::PathBuf::from(library_root) {
        return Err(AppError::InvalidInput(
            "笔记库已切换，请重新打开对话".to_string(),
        ));
    }
    crate::ai::chat_history::list(&guard.conn, &query)
}

#[tauri::command]
pub fn ai_chat_get(
    state: State<'_, LibraryState>,
    library_root: String,
    id: String,
) -> AppResult<Vec<Value>> {
    let guard = lock_library(&state)?;
    if guard.paths.root != std::path::PathBuf::from(library_root) {
        return Err(AppError::InvalidInput(
            "笔记库已切换，请重新打开对话".to_string(),
        ));
    }
    crate::ai::chat_history::load(&guard.conn, &id)
}

// ---------------------------------------------------------------------------
// AI 记忆（任务 11-30-ai-memory，PRD R5 透明可控）
// ---------------------------------------------------------------------------

/// 记忆总览（camelCase，对应前端 `AiMemoryOverview`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiMemoryOverview {
    pub enabled: bool,
    pub dir_path: String,
    pub index_md: String,
    pub custom_md: String,
    pub changelog: Vec<memory::MemoryEvent>,
    /// 活跃 + 归档合计
    pub changelog_total: usize,
    pub topics: Vec<memory::TopicFile>,
    pub last_consolidated_at: Option<String>,
}

/// 读取记忆总览；顺带补齐模板（目录被手动删除后查看面板即自动重建）。
#[tauri::command]
pub fn ai_memory_read(state: State<'_, LibraryState>) -> AppResult<AiMemoryOverview> {
    let guard = lock_library(&state)?;
    let dir = guard.paths.ai_memory_dir.clone();
    memory::ensure_dir(&dir)?;
    let overview = memory::read_overview(&dir)?;
    Ok(AiMemoryOverview {
        enabled: ai_model::ai_memory_enabled(&guard.conn),
        dir_path: dir.to_string_lossy().to_string(),
        changelog_total: overview.changelog.len() + overview.archived_count,
        index_md: overview.index_md,
        custom_md: overview.custom_md,
        changelog: overview.changelog,
        topics: overview.topics,
        last_consolidated_at: overview.last_consolidated_at,
    })
}

/// 整理结果：`message` 供前端 toast，`lastConsolidatedAt` 为本次写入的时间戳。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidateResult {
    pub ok: bool,
    pub message: String,
    pub last_consolidated_at: String,
}

/// 「整理记忆」：同步等待完成（前端按钮态即可）。
/// 锁的持有范围压到本地 IO：锁内收集输入与配置 → 锁外调 LLM → 锁内原子落盘。
/// LLM 调用或解析失败时返回 `AppError::Ai`，任何记忆文件不改动。
#[tauri::command]
pub async fn ai_memory_consolidate(state: State<'_, LibraryState>) -> AppResult<ConsolidateResult> {
    let (config, input, dir) = {
        let guard = lock_library(&state)?;
        let config = ai_model::load_ai_config(&guard.conn);
        config.validate()?;
        let dir = guard.paths.ai_memory_dir.clone();
        let input = consolidate::ConsolidateInput::collect(&guard.conn, &dir)?;
        (config, input, dir)
    };

    // 锁外：单次非流式 LLM 调用 + 解析（失败不落盘）
    let raw = consolidate::call_llm(config, input.build_prompt()).await?;
    let output = consolidate::parse_output(&raw)?;

    // 锁内：原子落盘 + 折叠 changelog（本地 IO，毫秒级）。
    // 持锁仅用于与写路径的 record_event 串行化（避免并发追加/重写丢行）。
    let timestamp = {
        let _lock = lock_library(&state)?;
        consolidate::persist(&dir, &output, &input.changelog_active)?
    };
    Ok(ConsolidateResult {
        ok: true,
        message: format!("整理完成：更新索引与 {} 个主题", output.topics.len()),
        last_consolidated_at: timestamp,
    })
}

/// 在系统文件管理器中打开 `ai-memory/` 文件夹（先补齐模板）。
#[tauri::command]
pub fn open_ai_memory_dir(state: State<'_, LibraryState>) -> AppResult<()> {
    let guard = lock_library(&state)?;
    let dir = guard.paths.ai_memory_dir.clone();
    memory::ensure_dir(&dir)?;
    drop(guard);
    open_folder_in_file_manager(&dir)
}

/// 读取记忆开关（缺省开）。
#[tauri::command]
pub fn get_ai_memory_enabled(state: State<'_, LibraryState>) -> AppResult<bool> {
    let guard = lock_library(&state)?;
    Ok(ai_model::ai_memory_enabled(&guard.conn))
}

/// 写入记忆开关，返回持久化后的状态。
#[tauri::command]
pub fn set_ai_memory_enabled(state: State<'_, LibraryState>, enabled: bool) -> AppResult<bool> {
    let guard = lock_library(&state)?;
    ai_model::set_ai_memory_enabled(&guard.conn, enabled)
}
