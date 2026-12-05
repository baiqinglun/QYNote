//! AI 记忆存储层：库根目录下 `ai-memory/` 的分层记忆（任务 design.md §1/§4）。
//!
//! 目录布局（每个库一份，用户可见可编辑）：
//! - `INDEX.md` — AI 维护的知识库概览与主题地图（「整理记忆」时重写）
//! - `custom.md` — 用户拥有的持久约定，自动化流程永不改写
//! - `changelog.jsonl` — 活跃变更日志（JSON Lines，超 500 条时最旧 250 条挪入归档）
//! - `changelog-archive.jsonl` — 归档（记录不丢失，可被整理流程读取）
//! - `topics/<主题>.md` — 主题摘要（整理时全量重建）
//!
//! 写路径（`record_event`）是同步、确定性、无 LLM 的本地文件追加，在调用方已持有的
//! `LibraryState` 锁内完成（PRD 约束：写路径上禁止任何网络调用）。
//! 读路径只读文件、不碰数据库；文件缺失一律按空内容处理（目录被删后由
//! `ensure_dir` 自动重建，满足 PRD「手动删除后能自动重建」）。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::storage::files;

/// 活跃 changelog 行数上限：超过即把最旧一批挪入归档。
const ACTIVE_LIMIT: usize = 500;
/// 每次挪移归档的条数（约上限的一半，design.md §3.3）。
const ARCHIVE_BATCH: usize = 250;
/// 注入预算：INDEX.md 与 custom.md 各自的字节上限（design.md §3.4）。
const INDEX_BUDGET: usize = 4 * 1024;
const CUSTOM_BUDGET: usize = 4 * 1024;
/// 注入 changelog 的最近条数（design.md §3.4）。
const CHANGELOG_TAIL: usize = 20;

pub const INDEX_FILE: &str = "INDEX.md";
pub const CUSTOM_FILE: &str = "custom.md";
pub const CHANGELOG_FILE: &str = "changelog.jsonl";
pub const ARCHIVE_FILE: &str = "changelog-archive.jsonl";
pub const TOPICS_DIR: &str = "topics";

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

pub fn index_path(dir: &Path) -> PathBuf {
    dir.join(INDEX_FILE)
}

pub fn custom_path(dir: &Path) -> PathBuf {
    dir.join(CUSTOM_FILE)
}

pub fn changelog_path(dir: &Path) -> PathBuf {
    dir.join(CHANGELOG_FILE)
}

pub fn archive_path(dir: &Path) -> PathBuf {
    dir.join(ARCHIVE_FILE)
}

pub fn topics_dir(dir: &Path) -> PathBuf {
    dir.join(TOPICS_DIR)
}

/// 主题摘要文件路径：`topics/<name>.md`。
pub fn topic_path(dir: &Path, name: &str) -> PathBuf {
    topics_dir(dir).join(format!("{name}.md"))
}

// ---------------------------------------------------------------------------
// 事件模型
// ---------------------------------------------------------------------------

/// 变更动作（jsonl 中序列化为 created / updated / deleted / imported）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MemoryAction {
    Created,
    Updated,
    Deleted,
    Imported,
}

impl MemoryAction {
    pub fn as_str(self) -> &'static str {
        match self {
            MemoryAction::Created => "created",
            MemoryAction::Updated => "updated",
            MemoryAction::Deleted => "deleted",
            MemoryAction::Imported => "imported",
        }
    }

    /// 注入提示时的中文表述。
    fn as_label(self) -> &'static str {
        match self {
            MemoryAction::Created => "新建",
            MemoryAction::Updated => "更新",
            MemoryAction::Deleted => "删除",
            MemoryAction::Imported => "导入",
        }
    }
}

/// 单条变更事件（jsonl 一行）：只存元数据与 note id 指针，不复制笔记正文。
///
/// 行形如 `{"at":"2026-11-30T12:34:56+00:00","action":"created","noteId":"<uuid>",
/// "title":"…","kind":"card","tags":["…"]}`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEvent {
    /// UTC ISO-8601（与笔记层时间戳同口径）
    pub at: String,
    pub action: MemoryAction,
    pub note_id: String,
    pub title: String,
    /// card | long | table
    pub kind: String,
    #[serde(default)]
    pub tags: Vec<String>,
}

// ---------------------------------------------------------------------------
// 模板与目录初始化
// ---------------------------------------------------------------------------

const INDEX_TEMPLATE: &str = r#"---
lastConsolidatedAt:
---

# 知识库索引

> 本文件由「整理记忆」流程维护：AI 会重写本文件；你也可以手工编辑，但下次整理时会被覆盖。
> 引用笔记请保留 `noteId=<uuid>`，AI 可凭 id 调用 get_note 读取原文——记忆不是真相源，笔记才是。

尚未整理过。在 AI 面板点击「整理记忆」后，这里会生成知识库概览与主题地图。
"#;

const CUSTOM_TEMPLATE: &str = r#"# 用户约定

<!--
  此文件归用户所有：这里的内容会注入每次 AI 会话作为持久约定，
  自动化流程（包括「整理记忆」）不会改写本文件。
  直接写下你的约定即可，例如标签习惯、命名规范、写作风格等。
-->

（示例：
- 标签统一使用英文小写；
- 卡片标题控制在 20 字以内。）
"#;

/// 惰性初始化：目录与模板缺失时创建；已有文件一律不覆盖（用户可手工编辑）。
pub fn ensure_dir(dir: &Path) -> AppResult<()> {
    fs::create_dir_all(dir)?;
    fs::create_dir_all(topics_dir(dir))?;
    ensure_file(&index_path(dir), INDEX_TEMPLATE)?;
    ensure_file(&custom_path(dir), CUSTOM_TEMPLATE)?;
    ensure_file(&changelog_path(dir), "")?;
    Ok(())
}

/// 文件缺失时写入给定内容（存在则不动）。
fn ensure_file(path: &Path, content: &str) -> AppResult<()> {
    if !path.exists() {
        fs::write(path, content)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 写路径：追加事件 + 有界归档
// ---------------------------------------------------------------------------

/// 追加一条事件到活跃 changelog；超过上限时把最旧一批挪入归档。
/// 失败返回 `Err` 由调用方决定吞掉（PRD R2：记录绝不阻断笔记写操作）。
pub fn record_event(dir: &Path, event: &MemoryEvent) -> AppResult<()> {
    ensure_dir(dir)?;
    let line = serde_json::to_string(event)
        .map_err(|err| AppError::Storage(format!("序列化记忆事件失败: {err}")))?;
    let path = changelog_path(dir);
    let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
    writeln!(file, "{line}")?;
    archive_oldest(dir)
}

/// 有界策略（design.md §3.3）：活跃文件 > `ACTIVE_LIMIT` 行时，
/// 最旧 `ARCHIVE_BATCH` 行挪入归档（追加归档 + 活跃文件原子重写，记录不丢失）。
fn archive_oldest(dir: &Path) -> AppResult<()> {
    let path = changelog_path(dir);
    let content = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(AppError::Io(err)),
    };
    let lines: Vec<&str> = content.lines().filter(|l| !l.trim().is_empty()).collect();
    if lines.len() <= ACTIVE_LIMIT {
        return Ok(());
    }
    // 追加写归档：保留原始行文本（损坏行也原样归档，不丢记录）
    {
        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(archive_path(dir))?;
        for line in &lines[..ARCHIVE_BATCH] {
            writeln!(file, "{line}")?;
        }
    }
    // 活跃文件原子重写：tmp（fsync）→ Windows 安全替换
    let rest = if lines.len() > ARCHIVE_BATCH {
        let mut text = lines[ARCHIVE_BATCH..].join("\n");
        text.push('\n');
        text
    } else {
        String::new()
    };
    let tmp = path.with_extension("jsonl.tmp");
    files::write_tmp_fsync(&tmp, &rest)?;
    files::replace_file(&tmp, &path)?;
    Ok(())
}

/// 写路径挂接的统一入口（UI 与 AI 工具共用）：开关关闭直接跳过；IO 失败仅
/// `log::warn!`，绝不向上传播。须在调用方已持有的 `LibraryState` 锁内调用。
pub fn try_record_note_event(
    conn: &Connection,
    dir: &Path,
    action: MemoryAction,
    note_id: &str,
    title: &str,
    kind: &str,
    tags: &[String],
) {
    if !super::model::ai_memory_enabled(conn) {
        return;
    }
    let event = MemoryEvent {
        at: chrono::Utc::now().to_rfc3339(),
        action,
        note_id: note_id.to_string(),
        title: title.to_string(),
        kind: kind.to_string(),
        tags: tags.to_vec(),
    };
    if let Err(err) = record_event(dir, &event) {
        log::warn!("写入 AI 记忆变更日志失败（已忽略）: {err}");
    }
}

// ---------------------------------------------------------------------------
// 读路径：事件读取（损坏行容错）与总览
// ---------------------------------------------------------------------------

/// 读取 jsonl 事件；损坏行（半行写入等）跳过并计数，不报错（design.md §3.2）。
pub fn read_events(path: &Path) -> (Vec<MemoryEvent>, usize) {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(_) => return (Vec::new(), 0),
    };
    let mut events = Vec::new();
    let mut skipped = 0usize;
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        match serde_json::from_str::<MemoryEvent>(line) {
            Ok(event) => events.push(event),
            Err(_) => skipped += 1,
        }
    }
    (events, skipped)
}

/// 单个主题摘要文件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicFile {
    pub name: String,
    pub content_md: String,
}

/// 全部记忆内容总览（`ai_memory_read` 命令与整理输入收集共用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryOverview {
    pub index_md: String,
    pub custom_md: String,
    /// 活跃 changelog（≤500 条）
    pub changelog: Vec<MemoryEvent>,
    /// 归档条数（前端与 `changelog` 合计为 changelogTotal）
    pub archived_count: usize,
    pub topics: Vec<TopicFile>,
    /// 从 INDEX.md frontmatter 解析的上次整理时间
    pub last_consolidated_at: Option<String>,
}

/// 读取全部记忆内容；文件缺失按空处理，不报错。
pub fn read_overview(dir: &Path) -> AppResult<MemoryOverview> {
    let index_md = read_text(&index_path(dir));
    let custom_md = read_text(&custom_path(dir));
    let (changelog, _) = read_events(&changelog_path(dir));
    let (archived, _) = read_events(&archive_path(dir));
    let topics = read_topics(&topics_dir(dir));
    Ok(MemoryOverview {
        last_consolidated_at: parse_last_consolidated_at(&index_md),
        index_md,
        custom_md,
        changelog,
        archived_count: archived.len(),
        topics,
    })
}

/// 读取文本文件；缺失或不可读返回空串（记忆是辅助数据，读取失败按空降级）。
pub fn read_text(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

/// 列出 topics/ 下的全部主题摘要（按名称排序；损坏条目跳过）。
fn read_topics(topics_dir: &Path) -> Vec<TopicFile> {
    let entries = match fs::read_dir(topics_dir) {
        Ok(entries) => entries,
        Err(_) => return Vec::new(),
    };
    let mut topics = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if path.extension().and_then(|s| s.to_str()) != Some("md") {
            continue;
        }
        let content_md = fs::read_to_string(&path).unwrap_or_default();
        topics.push(TopicFile {
            name: name.to_string(),
            content_md,
        });
    }
    topics.sort_by(|a, b| a.name.cmp(&b.name));
    topics
}

/// 从 INDEX.md frontmatter（首行 `---` … `---`）解析 `lastConsolidatedAt`。
fn parse_last_consolidated_at(index_md: &str) -> Option<String> {
    let mut lines = index_md.lines();
    if lines.next()?.trim() != "---" {
        return None;
    }
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" {
            break;
        }
        if let Some(value) = trimmed.strip_prefix("lastConsolidatedAt:") {
            let value = value.trim().trim_matches('"');
            return if value.is_empty() {
                None
            } else {
                Some(value.to_string())
            };
        }
    }
    None
}

// ---------------------------------------------------------------------------
// 注入组装（Agent 系统提示用）
// ---------------------------------------------------------------------------

/// 注入给 Agent 的已组装记忆（design.md §4）。`render()` 拼为系统提示中的一段文本。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryContext {
    pub index_md: String,
    pub custom_md: String,
    /// 已格式化的最近变更条目
    pub changelog_tail: String,
    /// 任一部分超预算被截断
    pub truncated: bool,
}

impl MemoryContext {
    /// 拼装为注入系统提示的记忆文本。
    pub fn render(&self) -> String {
        let mut out = String::from("### 知识库记忆\n\n");
        out.push_str("**知识库概览（INDEX.md）：**\n\n");
        out.push_str(self.index_md.trim());
        out.push_str("\n\n**用户约定（custom.md）：**\n\n");
        out.push_str(self.custom_md.trim());
        out.push_str("\n\n**最近变更（changelog）：**\n\n");
        out.push_str(self.changelog_tail.trim());
        out.push('\n');
        out
    }
}

/// 按预算组装记忆上下文（design.md §3.4）：INDEX ≤ 4KB、custom ≤ 4KB、
/// changelog 最近 20 条；单项超预算截断并加「（已截断）」标注。
/// 开关关闭，或全部内容为空时返回 `None`（不注入）。
pub fn build_memory_context(dir: &Path, enabled: bool) -> AppResult<Option<MemoryContext>> {
    if !enabled {
        return Ok(None);
    }
    let index_raw = read_text(&index_path(dir));
    let custom_raw = read_text(&custom_path(dir));
    let (active, _) = read_events(&changelog_path(dir));
    let (archived, _) = read_events(&archive_path(dir));

    let (index_md, index_cut) = truncate_bytes(&index_raw, INDEX_BUDGET);
    let (custom_md, custom_cut) = truncate_bytes(&custom_raw, CUSTOM_BUDGET);

    // 最近 20 条（按时间正序输出；活跃+归档超过 20 条时标注截断）
    let start = active.len().saturating_sub(CHANGELOG_TAIL);
    let mut changelog_tail = String::new();
    for event in &active[start..] {
        changelog_tail.push_str(&format_event_line(event));
        changelog_tail.push('\n');
    }
    let mut truncated = index_cut || custom_cut;
    if active.len() + archived.len() > CHANGELOG_TAIL {
        truncated = true;
        changelog_tail.push_str("（已截断，仅显示最近 20 条）\n");
    }

    if index_md.trim().is_empty() && custom_md.trim().is_empty() && changelog_tail.trim().is_empty()
    {
        return Ok(None);
    }
    Ok(Some(MemoryContext {
        index_md,
        custom_md,
        changelog_tail,
        truncated,
    }))
}

/// 单条事件格式化为提示中的一行（元数据 + noteId 指针）。
fn format_event_line(event: &MemoryEvent) -> String {
    let tags = if event.tags.is_empty() {
        String::new()
    } else {
        format!("，标签: {}", event.tags.join("/"))
    };
    format!(
        "- {} {}《{}》（{}{}）noteId={}",
        event.at,
        event.action.as_label(),
        event.title,
        event.kind,
        tags,
        event.note_id
    )
}

/// 按字节预算截断（不破坏 UTF-8 字符边界）；返回 (文本, 是否截断)。
fn truncate_bytes(text: &str, budget: usize) -> (String, bool) {
    if text.len() <= budget {
        return (text.to_string(), false);
    }
    let mut end = budget;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (format!("{}\n（已截断）", &text[..end]), true)
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn event(action: MemoryAction, note_id: &str, title: &str) -> MemoryEvent {
        MemoryEvent {
            at: "2026-11-30T12:00:00+00:00".to_string(),
            action,
            note_id: note_id.to_string(),
            title: title.to_string(),
            kind: "card".to_string(),
            tags: vec!["测试".to_string()],
        }
    }

    #[test]
    fn ensure_dir_creates_templates_without_overwriting() {
        let dir = tempfile::tempdir().unwrap();
        let mem = dir.path().join("ai-memory");

        ensure_dir(&mem).unwrap();
        assert!(mem.is_dir());
        assert!(topics_dir(&mem).is_dir());
        assert!(changelog_path(&mem).exists());
        // 模板内容为中文且带使用说明
        let index = fs::read_to_string(index_path(&mem)).unwrap();
        assert!(index.contains("知识库索引"));
        let custom = fs::read_to_string(custom_path(&mem)).unwrap();
        assert!(custom.contains("归用户所有"));
        assert!(custom.contains("自动化流程"));
        assert_eq!(fs::read_to_string(changelog_path(&mem)).unwrap(), "");

        // 用户手工编辑后再次 ensure_dir：模板不得覆盖用户内容
        fs::write(custom_path(&mem), "我的自定义约定").unwrap();
        ensure_dir(&mem).unwrap();
        assert_eq!(
            fs::read_to_string(custom_path(&mem)).unwrap(),
            "我的自定义约定"
        );
    }

    #[test]
    fn record_event_appends_jsonl_and_reads_back() {
        let dir = tempfile::tempdir().unwrap();
        let mem = dir.path().join("ai-memory");

        record_event(&mem, &event(MemoryAction::Created, "id-1", "第一条")).unwrap();
        record_event(&mem, &event(MemoryAction::Updated, "id-2", "第二条")).unwrap();

        let raw = fs::read_to_string(changelog_path(&mem)).unwrap();
        assert!(raw.contains("\"noteId\":\"id-1\""));
        assert!(raw.contains("\"action\":\"created\""));
        assert_eq!(raw.trim_end().lines().count(), 2);

        let (events, skipped) = read_events(&changelog_path(&mem));
        assert_eq!(skipped, 0);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].action, MemoryAction::Created);
        assert_eq!(events[0].tags, vec!["测试".to_string()]);
        assert_eq!(events[1].action, MemoryAction::Updated);
    }

    #[test]
    fn record_event_archives_oldest_beyond_limit() {
        let dir = tempfile::tempdir().unwrap();
        let mem = dir.path().join("ai-memory");

        for i in 0..501 {
            record_event(&mem, &event(MemoryAction::Created, &format!("id-{i}"), "t")).unwrap();
        }

        let (active, _) = read_events(&changelog_path(&mem));
        let (archived, _) = read_events(&archive_path(&mem));
        // 501 条 → 最旧 250 条进归档，活跃剩 251 条，记录总数不丢失
        assert_eq!(active.len(), 251);
        assert_eq!(archived.len(), 250);
        assert_eq!(archived[0].note_id, "id-0");
        assert_eq!(archived[249].note_id, "id-249");
        assert_eq!(active[0].note_id, "id-250");
        assert_eq!(active[250].note_id, "id-500");
    }

    #[test]
    fn read_events_skips_corrupt_lines() {
        let dir = tempfile::tempdir().unwrap();
        let mem = dir.path().join("ai-memory");
        ensure_dir(&mem).unwrap();

        let mut raw = String::new();
        raw.push_str(
            &serde_json::to_string(&event(MemoryAction::Created, "id-1", "好行")).unwrap(),
        );
        raw.push('\n');
        raw.push_str("{\"at\":\"2026-11-30T\",\"action\":\"created\","); // 半行写入
        raw.push('\n');
        raw.push_str("完全不是 JSON");
        raw.push('\n');
        raw.push_str(
            &serde_json::to_string(&event(MemoryAction::Deleted, "id-2", "尾部")).unwrap(),
        );
        raw.push('\n');
        fs::write(changelog_path(&mem), raw).unwrap();

        let (events, skipped) = read_events(&changelog_path(&mem));
        assert_eq!(skipped, 2);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].note_id, "id-1");
        assert_eq!(events[1].action, MemoryAction::Deleted);
    }

    #[test]
    fn build_memory_context_truncates_by_budget_and_tail() {
        let dir = tempfile::tempdir().unwrap();
        let mem = dir.path().join("ai-memory");
        ensure_dir(&mem).unwrap();

        // 开关关闭 → None
        assert_eq!(build_memory_context(&mem, false).unwrap(), None);

        // INDEX 超预算 → 截断 + 标注
        let big_index = format!("# 索引\n\n{}", "长".repeat(4096));
        fs::write(index_path(&mem), &big_index).unwrap();
        let ctx = build_memory_context(&mem, true).unwrap().unwrap();
        assert!(ctx.truncated);
        assert!(ctx.index_md.contains("（已截断）"));
        assert!(ctx.index_md.len() <= INDEX_BUDGET + "（已截断）\n".len());
        assert!(ctx.custom_md.contains("用户约定")); // ensure_dir 已写入模板
        assert!(ctx.changelog_tail.trim().is_empty());

        // changelog 超过 20 条 → 只取最近 20 条并标注
        for i in 0..25 {
            record_event(&mem, &event(MemoryAction::Created, &format!("id-{i}"), "t")).unwrap();
        }
        let ctx = build_memory_context(&mem, true).unwrap().unwrap();
        let body = ctx.changelog_tail.clone();
        assert!(body.contains("（已截断，仅显示最近 20 条）"));
        assert_eq!(body.matches("noteId=id-").count(), 20);
        // 最近 20 条：最早出现的是 id-5，最晚是 id-24
        assert!(body.contains("noteId=id-5"));
        assert!(body.contains("noteId=id-24"));
        assert!(!body.contains("noteId=id-4\n"));
    }

    #[test]
    fn build_memory_context_returns_none_for_empty_dir() {
        let dir = tempfile::tempdir().unwrap();
        // 目录从未初始化（所有文件缺失）→ 全空 → None，且不报错
        let mem = dir.path().join("ai-memory");
        assert_eq!(build_memory_context(&mem, true).unwrap(), None);
    }

    #[test]
    fn read_overview_counts_archive_and_topics() {
        let dir = tempfile::tempdir().unwrap();
        let mem = dir.path().join("ai-memory");
        ensure_dir(&mem).unwrap();
        record_event(&mem, &event(MemoryAction::Created, "id-1", "t")).unwrap();

        // 归档 + 主题 + frontmatter 时间戳
        fs::write(
            archive_path(&mem),
            &serde_json::to_string(&event(MemoryAction::Imported, "id-old", "旧导入")).unwrap(),
        )
        .unwrap();
        fs::create_dir_all(topics_dir(&mem)).unwrap();
        fs::write(topic_path(&mem, "机器学习"), "# 机器学习\nnoteId=id-1").unwrap();
        fs::write(
            index_path(&mem),
            "---\nlastConsolidatedAt: 2026-11-30T10:00:00+00:00\n---\n\n# 索引",
        )
        .unwrap();

        let overview = read_overview(&mem).unwrap();
        assert_eq!(overview.changelog.len(), 1);
        assert_eq!(overview.archived_count, 1);
        assert_eq!(overview.topics.len(), 1);
        assert_eq!(overview.topics[0].name, "机器学习");
        assert!(overview.topics[0].content_md.contains("noteId=id-1"));
        assert_eq!(
            overview.last_consolidated_at.as_deref(),
            Some("2026-11-30T10:00:00+00:00")
        );

        // 无 frontmatter → None
        fs::write(index_path(&mem), "# 普通 Markdown").unwrap();
        let overview = read_overview(&mem).unwrap();
        assert_eq!(overview.last_consolidated_at, None);
    }

    #[test]
    fn try_record_respects_enabled_switch_and_survives_io_failure() {
        use crate::storage::db;

        let dir = tempfile::tempdir().unwrap();
        let mem = dir.path().join("ai-memory");
        let conn = Connection::open(dir.path().join("test.db")).unwrap();
        db::run_migrations(&conn).unwrap();

        // 缺省开：记录成功
        try_record_note_event(
            &conn,
            &mem,
            MemoryAction::Created,
            "id-1",
            "标题",
            "card",
            &[],
        );
        assert_eq!(read_events(&changelog_path(&mem)).0.len(), 1);

        // 关闭后：不再写入
        super::super::model::set_ai_memory_enabled(&conn, false).unwrap();
        try_record_note_event(
            &conn,
            &mem,
            MemoryAction::Updated,
            "id-1",
            "标题",
            "card",
            &[],
        );
        assert_eq!(read_events(&changelog_path(&mem)).0.len(), 1);

        // 目录被删 + 开关关闭：静默跳过，目录不重建
        super::super::model::set_ai_memory_enabled(&conn, true).unwrap();
        fs::remove_dir_all(&mem).unwrap();
        try_record_note_event(
            &conn,
            &mem,
            MemoryAction::Deleted,
            "id-1",
            "标题",
            "card",
            &[],
        );
        // 开关已重新打开 → 目录重建且记录恢复（保证「手动删除后自动重建」）
        assert!(mem.is_dir());
        assert_eq!(read_events(&changelog_path(&mem)).0.len(), 1);
    }
}
