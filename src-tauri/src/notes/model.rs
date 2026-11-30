//! 笔记域模型。
//!
//! serde 全部 `rename_all = "camelCase"`，与前端 `src/lib/types.ts` 字段一一对照。

use std::str::FromStr;

use serde::{Deserialize, Serialize};

/// 笔记类型：卡片 / 长笔记（共用同一模型，见 ARCHITECTURE.md §1）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NoteKind {
    Card,
    Long,
}

impl NoteKind {
    pub fn as_str(self) -> &'static str {
        match self {
            NoteKind::Card => "card",
            NoteKind::Long => "long",
        }
    }
}

impl FromStr for NoteKind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "card" => Ok(NoteKind::Card),
            "long" => Ok(NoteKind::Long),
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
#[derive(Debug, Clone, Serialize)]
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

/// 详情：列表项 + 正文 + 标签。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteDetail {
    #[serde(flatten)]
    pub summary: NoteSummary,
    pub content: String,
    pub tags: Vec<String>,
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
}

/// 恢复冲突项：文件哈希与新/旧哈希均不符，保留现状待人工处置。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryConflict {
    pub note_id: String,
    pub expected_new_hash: String,
    pub expected_previous_hash: String,
    pub actual_hash: String,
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
        };
        let json = serde_json::to_string(&commit).unwrap();
        assert!(json.contains("contentHash"));
        let back: SaveCommit = serde_json::from_str(&json).unwrap();
        assert_eq!(back, commit);
    }
}
