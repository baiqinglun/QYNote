//! Persistent AI conversations in the current library database.
use crate::error::{AppError, AppResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const DATA_PREFIX: &str = "ai_chat_data:";
const INDEX_PREFIX: &str = "ai_chat_index:";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSummary {
    pub id: String,
    pub title: String,
    pub updated_at: String,
    pub message_count: usize,
    #[serde(default, skip_serializing)]
    pub search_text: String,
}

fn key(prefix: &str, id: &str) -> AppResult<String> {
    let parsed = uuid::Uuid::parse_str(id)
        .map_err(|_| AppError::InvalidInput("无效的对话 ID".to_string()))?;
    Ok(format!("{prefix}{parsed}"))
}

pub fn save(conn: &mut Connection, id: &str, messages: &[Value]) -> AppResult<ChatSummary> {
    let data_key = key(DATA_PREFIX, id)?;
    let index_key = key(INDEX_PREFIX, id)?;
    let mut title = String::new();
    let mut search = String::new();
    for msg in messages {
        let content = msg.get("content").and_then(Value::as_str).unwrap_or("");
        if title.is_empty() && msg.get("role").and_then(Value::as_str) == Some("user") {
            title = content
                .trim()
                .lines()
                .next()
                .unwrap_or("")
                .chars()
                .take(40)
                .collect();
        }
        search.push_str(content);
        search.push('\n');
        if let Some(attachments) = msg.get("attachments").and_then(Value::as_array) {
            for attachment in attachments {
                if let Some(name) = attachment.get("name").and_then(Value::as_str) {
                    search.push_str(name);
                    search.push('\n');
                }
            }
        }
    }
    if title.is_empty() {
        title = "新对话".to_string();
    }
    let summary = ChatSummary {
        id: id.to_string(),
        title,
        updated_at: chrono::Utc::now().to_rfc3339(),
        message_count: messages.len(),
        search_text: search,
    };
    let data = serde_json::to_string(messages).map_err(|e| AppError::Storage(e.to_string()))?;
    // Search text is stored in the index but omitted from the API response.
    let index = serde_json::json!({"id": summary.id, "title": summary.title, "updatedAt": summary.updated_at, "messageCount": summary.message_count, "searchText": summary.search_text}).to_string();
    let tx = conn.transaction()?;
    for (k, v) in [(&data_key, &data), (&index_key, &index)] {
        tx.execute("INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", params![k, v, summary.updated_at])?;
    }
    tx.commit()?;
    Ok(summary)
}

pub fn list(conn: &Connection, query: &str) -> AppResult<Vec<ChatSummary>> {
    let mut stmt = conn.prepare("SELECT value FROM app_settings WHERE key LIKE 'ai\\_chat\\_index:%' ESCAPE '\\' ORDER BY updated_at DESC")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let needle = query.trim().to_lowercase();
    let mut result = Vec::new();
    for raw in rows {
        let item: ChatSummary = serde_json::from_str(&raw?)
            .map_err(|e| AppError::Storage(format!("读取对话历史失败：{e}")))?;
        if needle.is_empty()
            || item.title.to_lowercase().contains(&needle)
            || item.search_text.to_lowercase().contains(&needle)
        {
            result.push(item);
        }
    }
    Ok(result)
}

pub fn load(conn: &Connection, id: &str) -> AppResult<Vec<Value>> {
    let data_key = key(DATA_PREFIX, id)?;
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key=?1",
            [&data_key],
            |row| row.get(0),
        )
        .optional()?;
    let raw = raw.ok_or_else(|| AppError::InvalidInput("对话不存在".to_string()))?;
    serde_json::from_str(&raw).map_err(|e| AppError::Storage(format!("读取对话失败：{e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn conversations_round_trip_search_and_validate_ids() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::storage::db::run_migrations(&conn).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let msgs = vec![
            json!({"role":"user","content":"查找 火箭","attachments":[{"name":"计划.pdf","content":"large-image-content"}]}),
            json!({"role":"assistant","content":"这是结果"}),
        ];
        save(&mut conn, &id, &msgs).unwrap();
        assert_eq!(load(&conn, &id).unwrap(), msgs);
        assert_eq!(list(&conn, "火箭").unwrap().len(), 1);
        assert_eq!(list(&conn, "计划.pdf").unwrap().len(), 1);
        assert!(list(&conn, "large-image-content").unwrap().is_empty());
        assert!(load(&conn, "../bad").is_err());
        assert!(serde_json::to_value(list(&conn, "").unwrap()).unwrap()[0]
            .get("searchText")
            .is_none());
    }
}
