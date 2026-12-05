//! MCP 服务配置模型与 `app_settings` 持久化（PRD D4）。
//!
//! 配置以 JSON 整体存于库内 `app_settings(mcp_config)`（camelCase，
//! 照 `zotero/config.rs` 的单键 JSON 先例），随项目文件夹切换而迁移。

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::sync::config::{get_setting, save_setting};

/// `app_settings` 中 MCP 配置的键。
pub const MCP_CONFIG_SETTINGS_KEY: &str = "mcp_config";

/// 默认监听端口（PRD D1：避开 Zotero 23160 等已在用端口）。
pub const DEFAULT_MCP_PORT: u16 = 23170;

/// MCP 服务配置：启用开关 + 监听端口（仅绑定 127.0.0.1）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct McpConfig {
    /// 服务总开关（默认关：外部 AI 按需启用）。
    pub enabled: bool,
    /// 监听端口，合法范围 1024–65535（保存时校验）。
    pub port: u16,
}

impl Default for McpConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_MCP_PORT,
        }
    }
}

impl McpConfig {
    /// 保存前的完整校验：端口必须在 1024–65535（避免占用特权端口与 0）。
    pub fn validate(&self) -> AppResult<()> {
        if self.port < 1024 {
            return Err(AppError::InvalidInput(format!(
                "端口必须在 1024–65535 之间（当前 {}）",
                self.port
            )));
        }
        Ok(())
    }
}

/// 从 `app_settings` 读取配置；缺失或损坏时返回默认值（未启用态）。
pub fn load_mcp_config(conn: &rusqlite::Connection) -> McpConfig {
    get_setting(conn, MCP_CONFIG_SETTINGS_KEY)
        .and_then(|text| serde_json::from_str::<McpConfig>(&text).ok())
        .unwrap_or_default()
}

/// 保存配置（upsert）：先整体校验再落库，返回持久化后的配置。
pub fn save_mcp_config(conn: &rusqlite::Connection, config: &McpConfig) -> AppResult<McpConfig> {
    config.validate()?;
    let json = serde_json::to_string(config)
        .map_err(|err| AppError::Storage(format!("序列化 MCP 配置失败: {err}")))?;
    save_setting(conn, MCP_CONFIG_SETTINGS_KEY, &json)?;
    Ok(config.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;

    fn setup(dir: &std::path::Path) -> rusqlite::Connection {
        let conn = rusqlite::Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        conn
    }

    fn enabled_config() -> McpConfig {
        McpConfig {
            enabled: true,
            port: 23170,
        }
    }

    #[test]
    fn defaults_are_disabled_and_port_23170() {
        let config = McpConfig::default();
        assert!(!config.enabled, "默认关闭（PRD D1）");
        assert_eq!(config.port, DEFAULT_MCP_PORT);
        assert_eq!(config.port, 23170);
    }

    #[test]
    fn load_returns_default_when_absent_or_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        assert_eq!(load_mcp_config(&conn), McpConfig::default());

        // 损坏的 JSON → 回退默认值
        save_setting(&conn, MCP_CONFIG_SETTINGS_KEY, "{not-json").unwrap();
        assert_eq!(load_mcp_config(&conn), McpConfig::default());
    }

    #[test]
    fn save_roundtrips_through_camel_case_json() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        let saved = save_mcp_config(&conn, &enabled_config()).unwrap();
        assert_eq!(saved, enabled_config());
        assert_eq!(load_mcp_config(&conn), enabled_config());

        // 键以 JSON 整体存储（camelCase）
        let raw = get_setting(&conn, MCP_CONFIG_SETTINGS_KEY).unwrap();
        assert!(raw.contains("\"enabled\""));
        assert!(raw.contains("\"port\""));

        // 保存非法端口被拒绝且不落库
        let bad = McpConfig {
            enabled: true,
            port: 80,
        };
        assert!(save_mcp_config(&conn, &bad).is_err());
    }

    #[test]
    fn validate_rejects_privileged_and_zero_ports() {
        let mut config = enabled_config();

        config.port = 80;
        assert!(matches!(config.validate(), Err(AppError::InvalidInput(_))));
        config.port = 0;
        assert!(config.validate().is_err());
        config.port = 1023;
        assert!(config.validate().is_err());

        // 边界合法
        config.port = 1024;
        assert!(config.validate().is_ok());
        config.port = 65535;
        assert!(config.validate().is_ok());
    }
}
