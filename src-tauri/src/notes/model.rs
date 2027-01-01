//! 笔记域模型。
//!
//! serde 全部 `rename_all = "camelCase"`，与前端 `src/lib/types.ts` 字段一一对照。

use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::resources::model::ResourceItem;

/// 笔记类型：卡片 / 长笔记 / 表格（同级实体，见 ARCHITECTURE.md §1）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NoteKind {
    Card,
    Long,
    Table,
}

impl NoteKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NoteKind::Card => "card",
            NoteKind::Long => "long",
            NoteKind::Table => "table",
        }
    }
}

impl FromStr for NoteKind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "card" => Ok(NoteKind::Card),
            "long" => Ok(NoteKind::Long),
            "table" => Ok(NoteKind::Table),
            other => Err(format!("未知的笔记类型: {other}")),
        }
    }
}

/// 笔记状态。本期只有 draft / archived，DB 层为自由 TEXT，由应用层校验。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NoteStatus {
    Draft,
    Archived,
}

impl NoteStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            NoteStatus::Draft => "draft",
            NoteStatus::Archived => "archived",
        }
    }
}

impl FromStr for NoteStatus {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "draft" => Ok(NoteStatus::Draft),
            "archived" => Ok(NoteStatus::Archived),
            other => Err(format!("未知的笔记状态: {other}")),
        }
    }
}

/// 列表项：不含正文。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteSummary {
    pub id: String,
    pub kind: NoteKind,
    pub title: String,
    pub status: NoteStatus,
    pub save_version: i64,
    pub created_at: String,
    pub updated_at: String,
}

/// 笔记自定义属性条目（标签作为内置属性保留在 `tags`，其余属性存于 `notes.properties_json`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteProperty {
    pub key: String,
    /// 属性类型：`text` | `url` | `date` | `number` | `checkbox`
    #[serde(rename = "type", default = "default_property_type")]
    pub prop_type: String,
    #[serde(default)]
    pub value: String,
}

fn default_property_type() -> String {
    "text".to_string()
}

/// 详情：列表项 + 正文 + 标签 + 自定义属性。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDetail {
    #[serde(flatten)]
    pub summary: NoteSummary,
    pub content: String,
    pub tags: Vec<String>,
    #[serde(default)]
    pub properties: Vec<NoteProperty>,
}

/// 网格卡片项：列表摘要 + 纯文本正文摘录 + 标签 + 自定义属性。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteGridItem {
    #[serde(flatten)]
    pub summary: NoteSummary,
    pub excerpt: String,
    pub tags: Vec<String>,
    #[serde(default)]
    pub properties: Vec<NoteProperty>,
}

/// `create_note` 入参。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNoteInput {
    pub kind: NoteKind,
    pub title: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub properties: Vec<NoteProperty>,
}

/// `import_notes` 入参。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportNotesInput {
    pub items: Vec<CreateNoteInput>,
}

/// 单条导入失败明细。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportNoteFailure {
    pub index: usize,
    pub title: String,
    pub reason: String,
}

/// `import_notes` 返回结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportNotesResult {
    pub imported: Vec<NoteSummary>,
    pub failed: Vec<ImportNoteFailure>,
}

fn default_true() -> bool {
    true
}

/// `save_note` 入参：`baseVersion` 是读取时的保存版本，用于并发冲突检测（R3）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveInput {
    pub id: String,
    pub base_version: i64,
    pub title: String,
    pub kind: NoteKind,
    #[serde(default)]
    pub status: Option<NoteStatus>,
    pub content: String,
    #[serde(default)]
    pub tags: Vec<String>,
    /// 传入 `None` 时保留数据库现有自定义属性，传入 `Some(v)` 时按规范化结果全量替换。
    #[serde(default)]
    pub properties: Option<Vec<NoteProperty>>,
    #[serde(default)]
    pub change_summary: Option<String>,
    /// 是否更替版本并写入版本说明（Ctrl+S 为 false，Ctrl+Shift+S 为 true；缺省兼容 true）
    #[serde(default = "default_true")]
    pub bump_version: bool,
}

/// `save_note` 返回。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResult {
    pub id: String,
    pub save_version: i64,
    pub saved_at: String,
}

/// 待提交元数据：持久化在 `pending_file_operations.pending_metadata_json`，
/// 保存路径与恢复补提交路径共用（design.md §5/§6）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveCommit {
    pub title: String,
    pub kind: NoteKind,
    pub status: NoteStatus,
    pub tags: Vec<String>,
    /// 新正文 sha256 hex
    pub content_hash: String,
    /// 新正文中提取的链接目标 uuid（小写、去重）
    pub links: Vec<String>,
    /// 新正文中提取的资料库引用目标 uuid（小写、去重）
    #[serde(default)]
    pub resource_links: Vec<String>,
    #[serde(default)]
    pub change_summary: String,
    #[serde(default)]
    pub change_detail: String,
    #[serde(default)]
    pub char_count: i64,
    #[serde(default = "default_true")]
    pub bump_version: bool,
    /// 表格 `tags` 列中用到的公用标签名（仅同步至共享 `tags` 词表，不绑定到表格自身 `note_tags`）
    #[serde(default)]
    pub shared_tags: Vec<String>,
    #[serde(default)]
    pub properties: Vec<NoteProperty>,
}

/// 正向链接项：若目标笔记已删除则 `note = None` 且 `is_broken = true`。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingLinkItem {
    pub target_id: String,
    pub note: Option<NoteSummary>,
    pub is_broken: bool,
}

/// 正向资料引用项：若目标资料已删除则 `resource = None` 且 `is_broken = true`。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingResourceLinkItem {
    pub resource_id: String,
    pub resource: Option<ResourceItem>,
    pub is_broken: bool,
}

/// 单条笔记的正向链接与反向链接汇总。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteLinksResult {
    pub outgoing: Vec<OutgoingLinkItem>,
    pub outgoing_resources: Vec<OutgoingResourceLinkItem>,
    pub backlinks: Vec<NoteSummary>,
}

/// 单条版本变更记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteRevisionItem {
    pub version: i64,
    pub summary: String,
    pub detail: String,
    pub title_snapshot: String,
    pub char_count: i64,
    pub created_at: String,
}

/// 笔记伴生说明文件与版本记录列表。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteChangelog {
    pub note_id: String,
    pub file_name: String,
    pub file_path: String,
    pub markdown: String,
    pub revisions: Vec<NoteRevisionItem>,
}

/// `update_revision_summary` 入参。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateRevisionSummaryInput {
    pub note_id: String,
    pub version: i64,
    pub summary: String,
}

/// 恢复冲突项：文件哈希与新/旧哈希均不符，保留现状待人工处置。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryConflict {
    pub note_id: String,
    pub expected_new_hash: String,
    pub expected_previous_hash: String,
    pub actual_hash: String,
    pub target_path: String,
    pub temporary_path: String,
    pub temporary_hash: Option<String>,
}

/// 启动恢复报告（design.md §6）。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryReport {
    /// 已补提交的笔记 id（文件为新内容，事务补完）
    pub committed: Vec<String>,
    /// 已回滚的笔记 id（临时文件清理，文件与 DB 保持旧状态）
    pub rolled_back: Vec<String>,
    /// 无法判定的冲突（pending 记录保留）
    pub conflicts: Vec<RecoveryConflict>,
    /// 恢复过程中的非致命错误
    pub errors: Vec<String>,
    pub ran_at: Option<String>,
}

/// 标签使用统计项（list_tags_with_count 返回；频次降序、名称升序）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagUsage {
    pub name: String,
    /// 挂有该标签的笔记数（未挂任何笔记的标签计 0）
    pub count: i64,
}

/// 标签重命名结果：`merged = true` 表示目标名已存在、已自动合并（PRD 12-02 D2）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameTagOutcome {
    pub merged: bool,
    /// 原持有旧标签的笔记数（合并/改名语义一致，供前端提示）
    pub affected_notes: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serde_uses_camel_case() {
        let json = serde_json::to_string(&NoteKind::Card).unwrap();
        assert_eq!(json, r#""card""#);

        let detail = serde_json::to_value(NoteDetail {
            summary: NoteSummary {
                id: "a".to_string(),
                kind: NoteKind::Long,
                title: "t".to_string(),
                status: NoteStatus::Draft,
                save_version: 2,
                created_at: "c".to_string(),
                updated_at: "u".to_string(),
            },
            content: "正文".to_string(),
            tags: vec!["x".to_string()],
            properties: vec![],
        })
        .unwrap();
        assert_eq!(detail["kind"], "long");
        assert_eq!(detail["saveVersion"], 2);
        assert_eq!(detail["createdAt"], "c");
        assert_eq!(detail["content"], "正文");
        assert_eq!(detail["tags"], serde_json::json!(["x"]));
    }

    #[test]
    fn save_input_accepts_camel_case_and_defaults() {
        let input: SaveInput = serde_json::from_str(
            r#"{"id":"a","baseVersion":1,"title":"t","kind":"card","content":"正文"}"#,
        )
        .unwrap();
        assert_eq!(input.base_version, 1);
        assert_eq!(input.kind, NoteKind::Card);
        assert_eq!(input.status, None);
        assert!(input.tags.is_empty());

        let parsed: NoteStatus = serde_json::from_str(r#""archived""#).unwrap();
        assert_eq!(parsed, NoteStatus::Archived);
    }

    #[test]
    fn save_commit_roundtrips_through_json() {
        let commit = SaveCommit {
            title: "t".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec!["a".to_string()],
            content_hash: "hash".to_string(),
            links: vec!["b".to_string()],
            resource_links: vec!["r1".to_string()],
            change_summary: "更新内容".to_string(),
            change_detail: "正文 +10 字".to_string(),
            char_count: 10,
            bump_version: true,
            shared_tags: vec![],
            properties: vec![],
        };
        let json = serde_json::to_string(&commit).unwrap();
        assert!(json.contains("contentHash"));
        let back: SaveCommit = serde_json::from_str(&json).unwrap();
        assert_eq!(back, commit);
    }
}
