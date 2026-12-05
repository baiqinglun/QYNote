//! Agent 可用的笔记操作工具：JSON Schema 定义与本地执行。
//!
//! 工具直接复用 `notes::service`，在 `LibraryState` 锁内同步执行（本地 SQLite，
//! 毫秒级），执行结果以 JSON 字符串回填给模型。
//! 写类工具（create/update/delete）成功后经 `memory::try_record_note_event`
//! 记录一条变更事件（best-effort，与 UI 写路径同一入口）。

use std::path::Path;
use std::str::FromStr;

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::ai::memory::{self, MemoryAction};
use crate::error::{AppError, AppResult};
use crate::notes::model::{CreateNoteInput, NoteKind, SaveInput};
use crate::notes::service;

/// 单条笔记正文回填给模型时的截断上限（字符）。
const NOTE_CONTENT_LIMIT: usize = 30_000;
/// 列表工具返回的最大条数。
const LIST_LIMIT: usize = 50;

/// OpenAI function-calling 工具定义。
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "list_notes",
                "description": "查询笔记列表（不含正文）。可按类型过滤、按标题或标签关键字模糊匹配。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "kind": {
                            "type": "string",
                            "enum": ["card", "long", "table"],
                            "description": "可选，按笔记类型过滤"
                        },
                        "query": {
                            "type": "string",
                            "description": "可选，按标题或标签模糊匹配的关键字"
                        }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "get_note",
                "description": "按 id 读取一条笔记的完整内容。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "笔记 id" }
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "create_note",
                "description": "在知识库中创建一条新笔记（card=卡片 / long=长笔记）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "kind": {
                            "type": "string",
                            "enum": ["card", "long"],
                            "description": "笔记类型"
                        },
                        "title": { "type": "string", "description": "笔记标题" },
                        "content": { "type": "string", "description": "Markdown 正文" },
                        "tags": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "标签列表"
                        }
                    },
                    "required": ["kind", "title"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "update_note",
                "description": "更新一条已有笔记的标题/正文/标签。修改正文前必须先 get_note 获取现内容，未提供的字段保持不变。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "笔记 id" },
                        "title": { "type": "string", "description": "可选，新标题" },
                        "content": { "type": "string", "description": "可选，完整的新 Markdown 正文（整体替换）" },
                        "tags": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "可选，完整的新标签列表（整体替换）"
                        }
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "delete_note",
                "description": "删除一条笔记（破坏性操作，须先获得用户明确确认）。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "笔记 id" }
                    },
                    "required": ["id"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "list_tags",
                "description": "列出知识库中的全部公用标签（按使用频次排序）。",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
    ]
}

/// 工具执行结果：`summary` 给前端活动展示，`content` 回填给模型。
#[derive(Debug)]
pub struct ToolOutcome {
    pub summary: String,
    pub content: String,
}

fn truncate_content(content: &str) -> String {
    if content.chars().count() <= NOTE_CONTENT_LIMIT {
        content.to_string()
    } else {
        let head: String = content.chars().take(NOTE_CONTENT_LIMIT).collect();
        format!("{head}\n\n…（正文过长，已截断）")
    }
}

/// 单条笔记的标签名列表（与 service::query_tags 同口径）。
fn note_tags(conn: &Connection, note_id: &str) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT t.name FROM tags t \
         JOIN note_tags nt ON nt.tag_id = t.id \
         WHERE nt.note_id = ?1 ORDER BY t.name",
    )?;
    let rows = stmt.query_map(params![note_id], |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// 在当前库上执行一个工具调用。
///
/// `ai_memory_dir` 为当前库的 `ai-memory/` 目录：写类工具成功后据此记录变更事件
/// （传 `None` 表示记忆不可用，跳过记录）。`conn` 与目录均由调用方在
/// `LibraryState` 锁内提供，记录不发起任何网络调用。
pub fn execute_tool(
    conn: &mut Connection,
    notes_dir: &Path,
    ai_memory_dir: Option<&Path>,
    name: &str,
    args: &Value,
) -> AppResult<ToolOutcome> {
    match name {
        "list_notes" => {
            let kind = args
                .get("kind")
                .and_then(Value::as_str)
                .and_then(|s| NoteKind::from_str(s).ok());
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_lowercase);
            let summaries = service::list_notes(conn, kind)?;
            let mut items = Vec::new();
            for summary in summaries {
                let tags = note_tags(conn, &summary.id)?;
                if let Some(q) = &query {
                    let title_hit = summary.title.to_lowercase().contains(q);
                    let tag_hit = tags.iter().any(|t| t.to_lowercase().contains(q));
                    if !title_hit && !tag_hit {
                        continue;
                    }
                }
                items.push(json!({
                    "id": summary.id,
                    "title": summary.title,
                    "kind": summary.kind.as_str(),
                    "status": summary.status.as_str(),
                    "tags": tags,
                    "updatedAt": summary.updated_at,
                }));
                if items.len() >= LIST_LIMIT {
                    break;
                }
            }
            let summary = format!("查询到 {} 条笔记", items.len());
            Ok(ToolOutcome {
                summary,
                content: serde_json::to_string(&items).unwrap_or_else(|_| "[]".to_string()),
            })
        }
        "get_note" => {
            let id = required_str(args, "id")?;
            let detail = service::get_note(conn, notes_dir, id)?;
            let summary = format!("已读取《{}》", detail.summary.title);
            let payload = json!({
                "id": detail.summary.id,
                "title": detail.summary.title,
                "kind": detail.summary.kind.as_str(),
                "status": detail.summary.status.as_str(),
                "saveVersion": detail.summary.save_version,
                "updatedAt": detail.summary.updated_at,
                "tags": detail.tags,
                "content": truncate_content(&detail.content),
            });
            Ok(ToolOutcome {
                summary,
                content: payload.to_string(),
            })
        }
        "create_note" => {
            let kind =
                NoteKind::from_str(required_str(args, "kind")?).map_err(AppError::InvalidInput)?;
            let input = CreateNoteInput {
                kind,
                title: required_str(args, "title")?.to_string(),
                content: args
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                tags: string_list(args.get("tags")),
                properties: vec![],
            };
            let detail = service::create_note(conn, notes_dir, input)?;
            let summary = format!("已创建{}《{}》", kind_label(kind), detail.summary.title);
            if let Some(memory_dir) = ai_memory_dir {
                memory::try_record_note_event(
                    conn,
                    memory_dir,
                    MemoryAction::Created,
                    &detail.summary.id,
                    &detail.summary.title,
                    detail.summary.kind.as_str(),
                    &detail.tags,
                );
            }
            Ok(ToolOutcome {
                summary,
                content: json!({
                    "id": detail.summary.id,
                    "title": detail.summary.title,
                    "saveVersion": detail.summary.save_version,
                })
                .to_string(),
            })
        }
        "update_note" => {
            let id = required_str(args, "id")?;
            let current = service::get_note(conn, notes_dir, id)?;
            let next_title = args
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| current.summary.title.clone());
            let next_content = args
                .get("content")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| current.content.clone());
            let next_tags = match args.get("tags") {
                Some(tags) => string_list(Some(tags)),
                None => current.tags.clone(),
            };
            let memory_tags = next_tags.clone(); // 记忆事件载荷（SaveInput 按值消费 next_tags）
            let input = SaveInput {
                id: id.to_string(),
                base_version: current.summary.save_version,
                title: next_title.clone(),
                kind: current.summary.kind,
                status: Some(current.summary.status),
                content: next_content,
                tags: next_tags,
                properties: None,
                change_summary: Some("AI 助手修改".to_string()),
                bump_version: true,
            };
            service::save_note(conn, notes_dir, input)?;
            if let Some(memory_dir) = ai_memory_dir {
                memory::try_record_note_event(
                    conn,
                    memory_dir,
                    MemoryAction::Updated,
                    id,
                    &next_title,
                    current.summary.kind.as_str(),
                    &memory_tags,
                );
            }
            let summary = format!("已更新《{next_title}》");
            Ok(ToolOutcome {
                summary,
                content: json!({ "id": id, "updated": true }).to_string(),
            })
        }
        "delete_note" => {
            let id = required_str(args, "id")?;
            let current = service::get_note(conn, notes_dir, id)?;
            let title = current.summary.title.clone();
            service::delete_note(conn, notes_dir, id)?;
            if let Some(memory_dir) = ai_memory_dir {
                memory::try_record_note_event(
                    conn,
                    memory_dir,
                    MemoryAction::Deleted,
                    id,
                    &title,
                    current.summary.kind.as_str(),
                    &current.tags,
                );
            }
            Ok(ToolOutcome {
                summary: format!("已删除《{title}》"),
                content: json!({ "deleted": true, "id": id }).to_string(),
            })
        }
        "list_tags" => {
            let tags = service::list_tags(conn)?;
            let summary = format!("共 {} 个公用标签", tags.len());
            Ok(ToolOutcome {
                summary,
                content: serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string()),
            })
        }
        other => Err(AppError::InvalidInput(format!("未知的工具: {other}"))),
    }
}

fn required_str<'a>(args: &'a Value, key: &str) -> AppResult<&'a str> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::InvalidInput(format!("工具参数缺少 {key}")))
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn kind_label(kind: NoteKind) -> &'static str {
    match kind {
        NoteKind::Card => "卡片",
        NoteKind::Long => "长笔记",
        NoteKind::Table => "表格",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;
    use std::path::PathBuf;

    fn setup(dir: &std::path::Path) -> (Connection, std::path::PathBuf, PathBuf) {
        let notes_dir = dir.join("notes");
        std::fs::create_dir_all(&notes_dir).unwrap();
        let memory_dir = dir.join("ai-memory");
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        (conn, notes_dir, memory_dir)
    }

    #[test]
    fn create_get_list_and_update_note_via_tools() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, notes_dir, _) = setup(dir.path());

        let outcome = execute_tool(
            &mut conn,
            &notes_dir,
            None,
            "create_note",
            &json!({
                "kind": "card",
                "title": "AI 创建的卡片",
                "content": "# 标题\n内容",
                "tags": ["测试"]
            }),
        )
        .unwrap();
        assert!(outcome.summary.contains("已创建卡片"));
        let created: Value = serde_json::from_str(&outcome.content).unwrap();
        let id = created["id"].as_str().unwrap().to_string();

        let outcome = execute_tool(
            &mut conn,
            &notes_dir,
            None,
            "get_note",
            &json!({ "id": id }),
        )
        .unwrap();
        let detail: Value = serde_json::from_str(&outcome.content).unwrap();
        assert_eq!(detail["title"], "AI 创建的卡片");

        let outcome = execute_tool(
            &mut conn,
            &notes_dir,
            None,
            "list_notes",
            &json!({ "query": "AI 创建" }),
        )
        .unwrap();
        assert!(outcome.summary.contains("1 条"));

        let outcome = execute_tool(
            &mut conn,
            &notes_dir,
            None,
            "update_note",
            &json!({ "id": id, "title": "改名后的卡片" }),
        )
        .unwrap();
        assert!(outcome.summary.contains("已更新"));
        let detail = service::get_note(&conn, &notes_dir, &id).unwrap();
        assert_eq!(detail.summary.title, "改名后的卡片");
        assert!(detail.summary.save_version >= 2);

        // 标签保留校验（未提供 tags 时不变）
        assert_eq!(detail.tags, vec!["测试".to_string()]);
    }

    #[test]
    fn write_tools_record_memory_events() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, notes_dir, memory_dir) = setup(dir.path());

        // 创建
        let outcome = execute_tool(
            &mut conn,
            &notes_dir,
            Some(&memory_dir),
            "create_note",
            &json!({ "kind": "long", "title": "AI 长笔记", "tags": ["AI"] }),
        )
        .unwrap();
        let created: Value = serde_json::from_str(&outcome.content).unwrap();
        let id = created["id"].as_str().unwrap().to_string();

        // 更新
        execute_tool(
            &mut conn,
            &notes_dir,
            Some(&memory_dir),
            "update_note",
            &json!({ "id": id, "title": "AI 长笔记（改）", "tags": ["AI", "改"] }),
        )
        .unwrap();

        // 删除
        execute_tool(
            &mut conn,
            &notes_dir,
            Some(&memory_dir),
            "delete_note",
            &json!({ "id": id }),
        )
        .unwrap();

        // 读类工具不得产生事件：先记下当前条数
        let (events, _) = memory::read_events(&memory::changelog_path(&memory_dir));
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].action, MemoryAction::Created);
        assert_eq!(events[0].title, "AI 长笔记");
        assert_eq!(events[0].note_id, id);
        assert_eq!(events[1].action, MemoryAction::Updated);
        assert_eq!(events[1].title, "AI 长笔记（改）");
        assert_eq!(events[1].tags, vec!["AI".to_string(), "改".to_string()]);
        assert_eq!(events[2].action, MemoryAction::Deleted);

        // 读类工具不追加事件
        execute_tool(
            &mut conn,
            &notes_dir,
            Some(&memory_dir),
            "list_notes",
            &json!({}),
        )
        .unwrap();
        execute_tool(
            &mut conn,
            &notes_dir,
            Some(&memory_dir),
            "list_tags",
            &json!({}),
        )
        .unwrap();
        let (events_after, _) = memory::read_events(&memory::changelog_path(&memory_dir));
        assert_eq!(events_after.len(), 3);

        // ai_memory_dir=None：写操作成功但不记录
        execute_tool(
            &mut conn,
            &notes_dir,
            None,
            "create_note",
            &json!({ "kind": "card", "title": "不记录" }),
        )
        .unwrap();
        let (events_final, _) = memory::read_events(&memory::changelog_path(&memory_dir));
        assert_eq!(events_final.len(), 3);
    }

    #[test]
    fn missing_required_arg_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let (mut conn, notes_dir, _) = setup(dir.path());
        let err = execute_tool(&mut conn, &notes_dir, None, "get_note", &json!({})).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
    }
}
