//! AI 配置模型与 `app_settings` 持久化。
//!
//! 配置以 JSON 形式存于库内 `app_settings(ai_config)`，随项目文件夹切换而迁移。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

pub const AI_CONFIG_SETTINGS_KEY: &str = "ai_config";
pub const AI_MEMORY_ENABLED_SETTINGS_KEY: &str = "ai_memory_enabled";
pub const DEFAULT_BASE_URL: &str = "https://api.deepseek.com";
pub const DEFAULT_MODEL: &str = "deepseek-chat";

/// AI 服务配置：任意 OpenAI 兼容 `/chat/completions` 接口（DeepSeek 官方、Ollama 等）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AiConfig {
    pub api_key: String,
    pub base_url: String,
    pub model: String,
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            api_key: String::new(),
            base_url: DEFAULT_BASE_URL.to_string(),
            model: DEFAULT_MODEL.to_string(),
        }
    }
}

impl AiConfig {
    pub fn validate(&self) -> AppResult<()> {
        if self.api_key.trim().is_empty() {
            return Err(AppError::InvalidInput(
                "请先在偏好设置中填写 API Key".to_string(),
            ));
        }
        let base = self.base_url.trim();
        if !(base.starts_with("http://") || base.starts_with("https://")) {
            return Err(AppError::InvalidInput(
                "接口地址必须以 http:// 或 https:// 开头".to_string(),
            ));
        }
        if self.model.trim().is_empty() {
            return Err(AppError::InvalidInput("模型名称不能为空".to_string()));
        }
        Ok(())
    }

    /// 规范化后的 base url（去尾部斜杠）。
    fn normalized_base_url(&self) -> String {
        self.base_url.trim().trim_end_matches('/').to_string()
    }

    pub fn chat_url(&self) -> String {
        format!("{}/chat/completions", self.normalized_base_url())
    }

    pub fn models_url(&self) -> String {
        format!("{}/models", self.normalized_base_url())
    }
}

/// 前端传入的多轮历史（仅 user / assistant 文本消息）。
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatTurn {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub images: Vec<String>,
}

/// 从 `app_settings` 读取配置；缺失或损坏时返回默认值。
pub fn load_ai_config(conn: &Connection) -> AiConfig {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_settings WHERE key = ?1",
            params![AI_CONFIG_SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    raw.and_then(|text| serde_json::from_str::<AiConfig>(&text).ok())
        .unwrap_or_default()
}

/// 保存配置（upsert），返回持久化后的配置。
pub fn save_ai_config(conn: &Connection, config: &AiConfig) -> AppResult<AiConfig> {
    config.validate()?;
    let json = serde_json::to_string(config)
        .map_err(|err| AppError::Storage(format!("序列化 AI 配置失败: {err}")))?;
    save_setting(conn, AI_CONFIG_SETTINGS_KEY, &json)?;
    Ok(config.clone())
}

/// 读取一个 `app_settings` 键值；缺失时返回 `None`。
fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM app_settings WHERE key = ?1",
        params![key],
        |row| row.get(0),
    )
    .optional()
    .ok()
    .flatten()
}

/// 写入一个 `app_settings` 键值（upsert）。
fn save_setting(conn: &Connection, key: &str, value: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

/// AI 记忆功能开关（design.md §3.6）：`app_settings(ai_memory_enabled)`，
/// 缺省开；仅显式 `"0"` 视为关闭。
pub fn ai_memory_enabled(conn: &Connection) -> bool {
    match get_setting(conn, AI_MEMORY_ENABLED_SETTINGS_KEY) {
        None => true,
        Some(value) => value.trim() != "0",
    }
}

/// 写入记忆开关（upsert），返回持久化后的状态。
pub fn set_ai_memory_enabled(conn: &Connection, enabled: bool) -> AppResult<bool> {
    save_setting(
        conn,
        AI_MEMORY_ENABLED_SETTINGS_KEY,
        if enabled { "1" } else { "0" },
    )?;
    Ok(enabled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;

    fn setup(dir: &std::path::Path) -> Connection {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        conn
    }

    #[test]
    fn load_returns_default_when_absent_and_roundtrips_saved_config() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        assert_eq!(load_ai_config(&conn), AiConfig::default());

        let config = AiConfig {
            api_key: "sk-test".to_string(),
            base_url: "https://api.deepseek.com".to_string(),
            model: "deepseek-chat".to_string(),
        };
        let saved = save_ai_config(&conn, &config).unwrap();
        assert_eq!(saved, config);
        assert_eq!(load_ai_config(&conn), config);
    }

    #[test]
    fn validate_rejects_empty_key_and_bad_base_url() {
        let config = AiConfig::default();
        assert!(config.validate().is_err());

        let config = AiConfig {
            api_key: "sk".to_string(),
            base_url: "ftp://bad".to_string(),
            model: "m".to_string(),
        };
        assert!(config.validate().is_err());
    }

    #[test]
    fn urls_strip_trailing_slash() {
        let config = AiConfig {
            api_key: "sk".to_string(),
            base_url: "http://127.0.0.1:11434/v1/".to_string(),
            model: "deepseek-r1:1.5b".to_string(),
        };
        assert_eq!(
            config.chat_url(),
            "http://127.0.0.1:11434/v1/chat/completions"
        );
        assert_eq!(config.models_url(), "http://127.0.0.1:11434/v1/models");
    }

    #[test]
    fn memory_enabled_defaults_on_and_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        // 缺省开
        assert!(ai_memory_enabled(&conn));

        // 关闭 → 读取为 false
        assert_eq!(set_ai_memory_enabled(&conn, false).unwrap(), false);
        assert!(!ai_memory_enabled(&conn));

        // 重新打开
        assert_eq!(set_ai_memory_enabled(&conn, true).unwrap(), true);
        assert!(ai_memory_enabled(&conn));
    }
}
