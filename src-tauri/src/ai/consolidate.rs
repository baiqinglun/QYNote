//! 「整理记忆」流程：LLM 驱动的记忆重写（任务 design.md §3.5，PRD R4）。
//!
//! 流程分三段，便于把 `LibraryState` 锁的持有范围压到本地 IO：
//! 1. 锁内收集输入（`ConsolidateInput::collect`：changelog 活跃+归档各前 500 条、
//!    现有 INDEX/topics、库统计——`custom.md` 全程不读不写）；
//! 2. 锁外单次非流式 `/chat/completions`（`call_llm`，测试注入假实现）+ 解析输出协议；
//! 3. 锁内原子落盘（`persist`：全部写 `.tmp` 后 rename；全部成功后才把本次已折叠的
//!    changelog 条目挪入归档）。
//!
//! 失败语义：LLM 调用或解析失败发生在任何写盘之前，所有记忆文件保持原样；
//! `topics` 为全量语义（LLM 输出即最终状态），落盘时重建 `topics/` 目录内容。

use std::collections::BTreeSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{AppError, AppResult};
use crate::notes::model::NoteKind;
use crate::notes::service as notes_service;
use crate::storage::files;

use super::memory::{self, MemoryEvent, TopicFile};
use super::model::AiConfig;

/// 参与 LLM 输入的 changelog 条数上限（活跃与归档各截前 500 条，design.md §3.5）。
const CONSOLIDATE_EVENT_LIMIT: usize = 500;
/// 主题名的最大字符数（用作文件名，超长截断）。
const TOPIC_NAME_MAX_CHARS: usize = 60;

// ---------------------------------------------------------------------------
// 输入收集
// ---------------------------------------------------------------------------

/// 整理输入：在 `LibraryState` 锁内一次性收集（含数据库统计），随后锁外使用。
pub struct ConsolidateInput {
    pub changelog_active: Vec<MemoryEvent>,
    pub changelog_archived: Vec<MemoryEvent>,
    pub index_md: String,
    pub topics: Vec<TopicFile>,
    pub note_total: usize,
    pub card_count: usize,
    pub long_count: usize,
    pub table_count: usize,
    /// 公用标签（按使用频次降序，来自 `list_tags`）
    pub tags_by_freq: Vec<String>,
}

impl ConsolidateInput {
    /// 锁内收集：读记忆文件 + 库统计（复用 `notes::service` 现有查询）。
    pub fn collect(conn: &Connection, dir: &Path) -> AppResult<Self> {
        let overview = memory::read_overview(dir)?;
        let (archived, _) = memory::read_events(&memory::archive_path(dir));
        let summaries = notes_service::list_notes(conn, None)?;
        let mut card_count = 0usize;
        let mut long_count = 0usize;
        let mut table_count = 0usize;
        for summary in &summaries {
            match summary.kind {
                NoteKind::Card => card_count += 1,
                NoteKind::Long => long_count += 1,
                NoteKind::Table => table_count += 1,
            }
        }
        Ok(Self {
            changelog_active: overview.changelog,
            changelog_archived: archived,
            index_md: overview.index_md,
            topics: overview.topics,
            note_total: summaries.len(),
            card_count,
            long_count,
            table_count,
            tags_by_freq: notes_service::list_tags(conn)?,
        })
    }

    /// 截断至参与 LLM 的上限（避免超长上下文；design.md §3.5 各前 500 条）。
    fn active_for_prompt(&self) -> &[MemoryEvent] {
        let end = self.changelog_active.len().min(CONSOLIDATE_EVENT_LIMIT);
        &self.changelog_active[..end]
    }

    fn archived_for_prompt(&self) -> &[MemoryEvent] {
        let end = self.changelog_archived.len().min(CONSOLIDATE_EVENT_LIMIT);
        &self.changelog_archived[..end]
    }

    /// 组装整理 prompt：说明任务、输出协议与全部输入数据。
    pub fn build_prompt(&self) -> String {
        let input_json = json!({
            "库统计": {
                "笔记总数": self.note_total,
                "卡片": self.card_count,
                "长笔记": self.long_count,
                "表格": self.table_count,
                "标签_按使用频次降序": self.tags_by_freq,
            },
            "现有INDEX_md": self.index_md,
            "现有主题摘要": self.topics,
            "活跃变更日志_最近在前": self.active_for_prompt(),
            "归档变更日志_最近在前": self.archived_for_prompt(),
        });
        format!(
            r#"你是 QYNote 本地知识库的记忆整理器。请根据输入数据重写知识库记忆。

输出协议：只输出一个严格的 JSON 对象，不要包含任何其他文字或 Markdown 代码块标记：
{{"indexMd": "……", "topics": [{{"name": "主题名", "contentMd": "……"}}]}}

要求：
1. indexMd：知识库概览与主题地图（Markdown）。开头简述库的整体情况，随后用列表给出主题地图（主题名 + 一句话说明）。
2. topics：全量主题摘要。输出即最终状态——未提及的旧主题将被删除，请把仍值得保留的主题全部列出（可以没有主题，输出空数组）。
3. 每个主题的 contentMd 概述该主题下的笔记要点与脉络，引用笔记必须带 noteId（形如 noteId=<uuid>），便于凭 id 调 get_note 读取原文。
4. 只写元数据层面的概述与指针，不要复制笔记正文。
5. 用户约定（custom.md）不参与整理，无需输出。
6. 变更日志为 JSON 行格式，字段：at（时间）、action（created/updated/deleted/imported）、noteId、title、kind、tags。

输入数据（JSON）：
{input_json}"#
        )
    }
}

// ---------------------------------------------------------------------------
// LLM 调用（生产实现）与输出解析
// ---------------------------------------------------------------------------

/// 生产实现：单次非流式 `/chat/completions`（复用 `AiConfig` 与现有 reqwest 模式，
/// 参照 commands/ai.rs 的 test_ai_connection）。测试注入假实现替代本函数。
pub async fn call_llm(config: AiConfig, prompt: String) -> AppResult<String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|err| AppError::Ai(format!("初始化 HTTP 客户端失败: {err}")))?;
    let body = json!({
        "model": config.model.trim(),
        "messages": [{ "role": "user", "content": prompt }],
        "stream": false,
    });
    let response = client
        .post(config.chat_url())
        .bearer_auth(config.api_key.trim())
        .json(&body)
        .send()
        .await
        .map_err(|err| AppError::Ai(format!("请求 AI 服务失败: {err}")))?;
    let status = response.status();
    if !status.is_success() {
        let text = response.text().await.unwrap_or_default();
        let snippet: String = text.chars().take(300).collect();
        return Err(AppError::Ai(format!("AI 服务返回 {status}: {snippet}")));
    }
    let parsed: Value = response
        .json()
        .await
        .map_err(|err| AppError::Ai(format!("解析整理结果失败: {err}")))?;
    let content_val = &parsed["choices"][0]["message"]["content"];
    if let Some(text) = content_val.as_str() {
        return Ok(text.to_string());
    }
    if let Some(parts) = content_val.as_array() {
        let joined: String = parts
            .iter()
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect();
        if !joined.trim().is_empty() {
            return Ok(joined);
        }
    }
    Err(AppError::Ai("AI 服务未返回整理正文".to_string()))
}

/// 整理输出协议（camelCase 与前端/LLM 约定一致）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidateOutput {
    pub index_md: String,
    pub topics: Vec<TopicFile>,
}

/// 解析 LLM 输出：容忍 ```json 围栏等包裹文本；失败 → `AppError::Ai`。
pub fn parse_output(raw: &str) -> AppResult<ConsolidateOutput> {
    let json_text = extract_json_object(raw);
    let parsed: Value = serde_json::from_str(&json_text)
        .map_err(|err| AppError::Ai(format!("整理输出不是合法 JSON: {err}")))?;
    let output: ConsolidateOutput = serde_json::from_value(parsed)
        .map_err(|err| AppError::Ai(format!("整理输出缺少 indexMd/topics 字段: {err}")))?;
    if output.index_md.trim().is_empty() {
        return Err(AppError::Ai("整理输出的 indexMd 为空".to_string()));
    }
    Ok(normalize_output(output))
}

/// 提取首个 `{` 到最后一个 `}` 之间的文本（剥掉代码块围栏与说明文字）。
fn extract_json_object(raw: &str) -> String {
    match (raw.find('{'), raw.rfind('}')) {
        (Some(start), Some(end)) if end > start => raw[start..=end].to_string(),
        _ => raw.trim().to_string(),
    }
}

/// 主题名清洗为安全文件名（替换路径非法字符、压缩空白、限长）；
/// 清洗后重名主题去重（保留首个），空名主题丢弃。
fn normalize_output(mut output: ConsolidateOutput) -> ConsolidateOutput {
    let mut seen = BTreeSet::new();
    let mut topics = Vec::new();
    for topic in output.topics.drain(..) {
        let name = sanitize_topic_name(&topic.name);
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        topics.push(TopicFile {
            name,
            content_md: topic.content_md,
        });
    }
    output.topics = topics;
    output
}

fn sanitize_topic_name(name: &str) -> String {
    let cleaned: String = name
        .trim()
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => ' ',
            _ => c,
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(TOPIC_NAME_MAX_CHARS).collect()
}

// ---------------------------------------------------------------------------
// 落盘（原子）与 changelog 折叠
// ---------------------------------------------------------------------------

const INDEX_TMP_SUFFIX: &str = "INDEX.md.tmp";

/// 原子落盘：INDEX.md（含 `lastConsolidatedAt` frontmatter）与 topics/ 全量重建。
/// 全部内容先写 `.tmp`，全部写成功后统一 rename 替换；随后删除不再存在的旧主题文件，
/// 最后才把 `folded`（本次已折叠进新 INDEX 的活跃条目）挪入归档。
/// 返回写入 frontmatter 的时间戳。失败时未写入的 tmp 会被清理。
pub fn persist(
    dir: &Path,
    output: &ConsolidateOutput,
    folded: &[MemoryEvent],
) -> AppResult<String> {
    memory::ensure_dir(dir)?;
    let timestamp = chrono::Utc::now().to_rfc3339();
    let index_content = format!(
        "---\nlastConsolidatedAt: {timestamp}\n---\n\n{}\n",
        output.index_md.trim()
    );
    let index_tmp = dir.join(INDEX_TMP_SUFFIX);
    let mut topic_tmps: Vec<(PathBuf, PathBuf)> = Vec::new(); // (tmp, final)

    // 阶段一：全部写 tmp（任何失败都不触碰现有文件）
    files::write_tmp_fsync(&index_tmp, &index_content)?;
    if let Err(err) = write_topic_tmps(dir, output, &mut topic_tmps) {
        let _ = fs::remove_file(&index_tmp);
        cleanup_tmps(&topic_tmps);
        return Err(err);
    }

    // 阶段二：统一 rename（Windows 覆盖语义见 files::replace_file）
    if let Err(err) = rename_all(dir, &index_tmp, &topic_tmps) {
        let _ = fs::remove_file(&index_tmp);
        cleanup_tmps(&topic_tmps);
        return Err(err);
    }
    let _ = fs::remove_dir_all(topics_dir_tmp(dir));

    // 阶段三：全量语义——删除输出中不再存在的旧主题文件
    let keep: BTreeSet<&str> = output.topics.iter().map(|t| t.name.as_str()).collect();
    remove_stale_topics(&memory::topics_dir(dir), &keep);

    // 阶段四：折叠——把本次已消费的活跃 changelog 条目挪入归档。
    // 以「读取当前活跃文件 → 按 (at, action, noteId) 命中快照键分区」执行：
    // 整理期间新追加的事件（键不在快照内）保留在活跃文件，不丢失。
    fold_changelog(dir, folded)?;
    Ok(timestamp)
}

/// 写全部主题的 tmp 文件。
fn write_topic_tmps(
    dir: &Path,
    output: &ConsolidateOutput,
    topic_tmps: &mut Vec<(PathBuf, PathBuf)>,
) -> AppResult<()> {
    for topic in &output.topics {
        let final_path = memory::topic_path(dir, &topic.name);
        let tmp_dir = topics_dir_tmp(dir);
        fs::create_dir_all(&tmp_dir)?;
        let tmp_path = tmp_dir.join(format!("{}.md.tmp", topic.name));
        files::write_tmp_fsync(&tmp_path, &format!("{}\n", topic.content_md.trim()))?;
        topic_tmps.push((tmp_path, final_path));
    }
    Ok(())
}

/// 统一 rename：INDEX 先行，随后各主题文件。
fn rename_all(dir: &Path, index_tmp: &Path, topic_tmps: &[(PathBuf, PathBuf)]) -> AppResult<()> {
    files::replace_file(index_tmp, &memory::index_path(dir))?;
    for (tmp, final_path) in topic_tmps {
        files::replace_file(tmp, final_path)?;
    }
    Ok(())
}

/// topics 重建用的临时目录（与正式 topics/ 分离，rename 后统一清理）。
fn topics_dir_tmp(dir: &Path) -> PathBuf {
    dir.join("topics.tmp")
}

fn cleanup_tmps(topic_tmps: &[(PathBuf, PathBuf)]) {
    for (tmp, _) in topic_tmps {
        let _ = fs::remove_file(tmp);
    }
}

/// 删除全量重建后不再存在的旧主题文件（`.md` 之外的文件不动）。
fn remove_stale_topics(topics_dir: &Path, keep: &BTreeSet<&str>) {
    if let Ok(entries) = fs::read_dir(topics_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let is_md = path.extension().and_then(|s| s.to_str()) == Some("md");
            let name = path.file_stem().and_then(|s| s.to_str());
            if is_md {
                if let Some(name) = name {
                    if !keep.contains(name) {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        }
    }
}

/// 折叠 changelog：`folded` 中的事件按原始行挪入归档，其余行（整理期间新写入的）
/// 保留在活跃文件；活跃文件以 tmp + 原子替换重写。
fn fold_changelog(dir: &Path, folded: &[MemoryEvent]) -> AppResult<()> {
    if folded.is_empty() {
        return Ok(());
    }
    let folded_keys: BTreeSet<String> = folded.iter().map(event_key).collect();
    let path = memory::changelog_path(dir);
    let content = fs::read_to_string(&path).unwrap_or_default();

    let mut archived_lines: Vec<&str> = Vec::new();
    let mut kept_lines: Vec<&str> = Vec::new();
    for line in content.lines().filter(|l| !l.trim().is_empty()) {
        // 损坏行无法确认已被折叠，保留在活跃文件
        let is_folded = serde_json::from_str::<MemoryEvent>(line)
            .map(|event| folded_keys.contains(&event_key(&event)))
            .unwrap_or(false);
        if is_folded {
            archived_lines.push(line);
        } else {
            kept_lines.push(line);
        }
    }
    if archived_lines.is_empty() {
        return Ok(());
    }
    {
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(memory::archive_path(dir))?;
        for line in &archived_lines {
            writeln!(file, "{line}")?;
        }
    }
    let rest = if kept_lines.is_empty() {
        String::new()
    } else {
        let mut text = kept_lines.join("\n");
        text.push('\n');
        text
    };
    let tmp = path.with_extension("jsonl.tmp");
    files::write_tmp_fsync(&tmp, &rest)?;
    files::replace_file(&tmp, &path)?;
    Ok(())
}

/// 事件去重键：同一笔记同一动作同一时刻视为同一事件。
fn event_key(event: &MemoryEvent) -> String {
    format!("{}|{}|{}", event.at, event.action.as_str(), event.note_id)
}

// ---------------------------------------------------------------------------
// 整体流程（测试与复用入口）
// ---------------------------------------------------------------------------

/// 完整整理流程（单测可复用入口）：收集输入 → 组装 prompt → 调 LLM → 解析 →
/// 原子落盘 + 折叠。`llm_call` 抽象单次调用（design.md §3.5），测试注入假实现。
/// 命令层（`ai_memory_consolidate`）为把 `LibraryState` 锁范围压到本地 IO，
/// 改为分三段调用（collect / call_llm+parse_output / persist），不经过本函数。
#[cfg(test)]
pub async fn run_consolidate<C, Fut>(
    conn: &Connection,
    dir: &Path,
    llm_call: C,
) -> AppResult<ConsolidateOutput>
where
    C: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = AppResult<String>>,
{
    let input = ConsolidateInput::collect(conn, dir)?;
    let prompt = input.build_prompt();
    let raw = llm_call(prompt).await?;
    let output = parse_output(&raw)?;
    let folded = input.changelog_active.clone();
    persist(dir, &output, &folded)?;
    Ok(output)
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::memory::MemoryAction;
    use crate::notes::model::CreateNoteInput;
    use crate::storage::db;

    fn setup(dir: &std::path::Path) -> Connection {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        conn
    }

    fn seed_note(conn: &mut Connection, dir: &Path, title: &str, tags: &[&str]) -> String {
        let detail = notes_service::create_note(
            conn,
            dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: title.to_string(),
                content: Some("内容".to_string()),
                tags: tags.iter().map(|s| s.to_string()).collect(),
                properties: vec![],
            },
        )
        .unwrap();
        detail.summary.id
    }

    /// 向活跃 changelog 写入 3 条事件（建/更/删）。
    fn record_three_events(mem: &Path, id: &str) {
        let make = |at: &str, action: MemoryAction, title: &str| MemoryEvent {
            at: at.to_string(),
            action,
            note_id: id.to_string(),
            title: title.to_string(),
            kind: "card".to_string(),
            tags: vec!["机器学习".to_string()],
        };
        memory::record_event(
            mem,
            &make("2026-11-30T10:00:00+00:00", MemoryAction::Created, "卡片一"),
        )
        .unwrap();
        memory::record_event(
            mem,
            &make(
                "2026-11-30T11:00:00+00:00",
                MemoryAction::Updated,
                "卡片一（改）",
            ),
        )
        .unwrap();
        memory::record_event(
            mem,
            &make(
                "2026-11-30T12:00:00+00:00",
                MemoryAction::Deleted,
                "卡片一（改）",
            ),
        )
        .unwrap();
    }

    fn valid_llm_json(index: &str, topics: &[(&str, &str)]) -> String {
        serde_json::json!({
            "indexMd": index,
            "topics": topics
                .iter()
                .map(|(name, content)| serde_json::json!({
                    "name": name,
                    "contentMd": content,
                }))
                .collect::<Vec<_>>(),
        })
        .to_string()
    }

    #[test]
    fn run_consolidate_persists_and_folds_changelog() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        let mem = dir.path().join("ai-memory");

        // 造库 + 写路径事件（活跃 changelog 3 条）
        let id1 = seed_note(&mut conn, dir.path(), "卡片一", &["机器学习"]);
        record_three_events(&mem, &id1);

        // 现有 INDEX（无 frontmatter）与旧主题
        memory::ensure_dir(&mem).unwrap();
        fs::write(memory::index_path(&mem), "# 旧索引\n\n旧内容").unwrap();
        fs::create_dir_all(memory::topics_dir(&mem)).unwrap();
        fs::write(memory::topic_path(&mem, "过期主题"), "# 应被删除").unwrap();
        let custom_before = "我的自定义约定（整理不改写）".to_string();
        fs::write(memory::custom_path(&mem), &custom_before).unwrap();

        let output =
            tauri::async_runtime::block_on(run_consolidate(&conn, &mem, |_prompt| async {
                Ok(valid_llm_json(
                    "# 新索引\n\n- 机器学习（noteId=<uuid>）",
                    &[("机器学习", "# 机器学习\n\n要点，noteId=<uuid>")],
                ))
            }))
            .unwrap();

        assert_eq!(output.topics.len(), 1);

        // INDEX 落盘且带 lastConsolidatedAt
        let overview = memory::read_overview(&mem).unwrap();
        assert!(overview.index_md.contains("新索引"));
        let ts = overview.last_consolidated_at.expect("应有整理时间戳");
        assert!(!ts.is_empty());

        // topics 全量重建：新主题存在，旧主题被删除
        assert!(memory::topic_path(&mem, "机器学习").exists());
        assert!(!memory::topic_path(&mem, "过期主题").exists());

        // custom.md 原样保留
        assert_eq!(
            fs::read_to_string(memory::custom_path(&mem)).unwrap(),
            custom_before
        );

        // changelog 折叠：活跃清空，3 条进归档
        let (active, _) = memory::read_events(&memory::changelog_path(&mem));
        let (archived, _) = memory::read_events(&memory::archive_path(&mem));
        assert_eq!(active.len(), 0);
        assert_eq!(archived.len(), 3);
        assert_eq!(archived[0].action, MemoryAction::Created);
    }

    #[test]
    fn run_consolidate_invalid_json_leaves_files_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        let mem = dir.path().join("ai-memory");
        let id = seed_note(&mut conn, dir.path(), "卡片", &[]);
        record_three_events(&mem, &id);
        memory::ensure_dir(&mem).unwrap();
        fs::write(memory::index_path(&mem), "# 旧索引").unwrap();

        let err = tauri::async_runtime::block_on(run_consolidate(&conn, &mem, |_prompt| async {
            Ok("这不是 JSON".to_string())
        }))
        .unwrap_err();
        assert!(matches!(err, AppError::Ai(_)));

        // 文件全部保持原样：INDEX 未变、changelog 未折叠
        assert_eq!(
            fs::read_to_string(memory::index_path(&mem)).unwrap(),
            "# 旧索引"
        );
        let (active, _) = memory::read_events(&memory::changelog_path(&mem));
        assert_eq!(active.len(), 3);
        assert!(!memory::archive_path(&mem).exists());
        assert!(!topics_dir_tmp(&mem).exists());
    }

    #[test]
    fn run_consolidate_llm_error_propagates_without_writes() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        let mem = dir.path().join("ai-memory");
        let id = seed_note(&mut conn, dir.path(), "卡片", &[]);
        record_three_events(&mem, &id);
        memory::ensure_dir(&mem).unwrap();
        fs::write(memory::index_path(&mem), "# 旧索引").unwrap();

        let err = tauri::async_runtime::block_on(run_consolidate(&conn, &mem, |_prompt| async {
            Err(AppError::Ai("模拟断网".to_string()))
        }))
        .unwrap_err();
        assert!(matches!(err, AppError::Ai(ref msg) if msg.contains("断网")));

        assert_eq!(
            fs::read_to_string(memory::index_path(&mem)).unwrap(),
            "# 旧索引"
        );
        let (active, _) = memory::read_events(&memory::changelog_path(&mem));
        assert_eq!(active.len(), 3);
    }

    #[test]
    fn parse_output_tolerates_fences_and_sanitizes_topic_names() {
        // 代码块围栏 + 前后说明文字
        let raw = format!(
            "好的，以下是整理结果：\n```json\n{}\n```\n希望有帮助",
            valid_llm_json(
                "# 索引",
                &[
                    ("a/b:c", "内容"),
                    ("重复", "1"),
                    ("重复", "2"),
                    ("  ", "空名"),
                ]
            )
        );
        let output = parse_output(&raw).unwrap();
        assert!(output.index_md.contains("索引"));
        // 非法字符替换为空格；重名去重；空名丢弃
        let names: Vec<&str> = output.topics.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["a b c", "重复"]);

        // 缺 topics 字段
        let err = parse_output(r#"{"indexMd": "只有索引"}"#).unwrap_err();
        assert!(matches!(err, AppError::Ai(_)));
        // 空 indexMd
        let err = parse_output(r#"{"indexMd": "  ", "topics": []}"#).unwrap_err();
        assert!(matches!(err, AppError::Ai(_)));
    }

    #[test]
    fn collect_input_gathers_stats_and_events() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = setup(dir.path());
        let mem = dir.path().join("ai-memory");
        seed_note(&mut conn, dir.path(), "卡片", &["标签A", "标签B"]);
        record_three_events(&mem, "id-x");

        let input = ConsolidateInput::collect(&conn, &mem).unwrap();
        assert_eq!(input.note_total, 1);
        assert_eq!(input.card_count, 1);
        assert_eq!(input.changelog_active.len(), 3);
        assert!(input.tags_by_freq.contains(&"标签A".to_string()));

        // prompt 中包含协议、统计与 noteId 指针要求
        let prompt = input.build_prompt();
        assert!(prompt.contains("indexMd"));
        assert!(prompt.contains("笔记总数"));
        assert!(prompt.contains("noteId=<uuid>"));
    }
}
