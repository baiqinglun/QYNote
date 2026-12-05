//! PicGo 图床配置模型与 `app_settings` 持久化（PRD D5）。
//!
//! 配置以 JSON 整体存于库内 `app_settings(picgo_config)`（camelCase，
//! 参照 `sync/config.rs` 的单键 JSON 先例），随项目文件夹切换而迁移。

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::sync::config::{get_setting, save_setting};

/// `app_settings` 中 PicGo 配置的键。
pub const PICGO_CONFIG_SETTINGS_KEY: &str = "picgo_config";

/// 默认服务器地址（PicGo Server 本机默认端口 36677）。
pub const DEFAULT_PICGO_SERVER_URL: &str = "http://127.0.0.1:36677";

/// 粘贴图片行为（PRD D4）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PasteImageMode {
    /// 存到本地资源库并插入 resource:// 引用（默认）。
    #[default]
    Library,
    /// 直接上传图床（失败自动回退存资源库，回退逻辑在粘贴管线，见 Step 3）。
    Upload,
}

/// PicGo 图床配置。
///
/// - `server_url`：PicGo Server 地址（须为 http(s) URL，默认本机 36677）；
/// - `paste_image_mode`：粘贴图片行为，serde 仅接受 `"library"` | `"upload"`
///   （枚举反序列化即校验，其余值整体解析失败 → 读取时回退默认配置）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PicgoConfig {
    pub server_url: String,
    pub paste_image_mode: PasteImageMode,
}

impl Default for PicgoConfig {
    fn default() -> Self {
        Self {
            server_url: DEFAULT_PICGO_SERVER_URL.to_string(),
            paste_image_mode: PasteImageMode::default(),
        }
    }
}

impl PicgoConfig {
    /// 保存前的完整校验：服务器地址必须是 http(s) URL 且带主机名
    /// （`reqwest::Url::parse` 解析 + scheme 检查；mode 为枚举无需再验）。
    pub fn validate(&self) -> AppResult<()> {
        let trimmed = self.server_url.trim();
        let url = reqwest::Url::parse(trimmed)
            .map_err(|_| AppError::InvalidInput(format!("服务器地址不是合法的 URL: {trimmed}")))?;
        if url.scheme() != "http" && url.scheme() != "https" {
            return Err(AppError::InvalidInput(
                "服务器地址必须以 http:// 或 https:// 开头".to_string(),
            ));
        }
        if url.host_str().map(str::is_empty).unwrap_or(true) {
            return Err(AppError::InvalidInput(
                "服务器地址缺少主机名（应形如 http://127.0.0.1:36677）".to_string(),
            ));
        }
        Ok(())
    }
}

/// 从 `app_settings` 读取配置；缺失或损坏时返回默认值。
pub fn load_picgo_config(conn: &rusqlite::Connection) -> PicgoConfig {
    get_setting(conn, PICGO_CONFIG_SETTINGS_KEY)
        .and_then(|text| serde_json::from_str::<PicgoConfig>(&text).ok())
        .unwrap_or_default()
}

/// 保存配置（upsert）：先整体校验再落库，返回持久化后的配置。
pub fn save_picgo_config(
    conn: &rusqlite::Connection,
    config: &PicgoConfig,
) -> AppResult<PicgoConfig> {
    config.validate()?;
    let json = serde_json::to_string(config)
        .map_err(|err| AppError::Storage(format!("序列化 PicGo 配置失败: {err}")))?;
    save_setting(conn, PICGO_CONFIG_SETTINGS_KEY, &json)?;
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

    fn upload_config() -> PicgoConfig {
        PicgoConfig {
            server_url: "http://127.0.0.1:36677".to_string(),
            paste_image_mode: PasteImageMode::Upload,
        }
    }

    #[test]
    fn defaults_are_local_server_and_library_mode() {
        let config = PicgoConfig::default();
        assert_eq!(config.server_url, "http://127.0.0.1:36677");
        assert_eq!(config.server_url, DEFAULT_PICGO_SERVER_URL);
        assert_eq!(config.paste_image_mode, PasteImageMode::Library);
    }

    #[test]
    fn load_returns_default_when_absent_or_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        assert_eq!(load_picgo_config(&conn), PicgoConfig::default());

        // 损坏的 JSON → 回退默认值
        save_setting(&conn, PICGO_CONFIG_SETTINGS_KEY, "{not-json").unwrap();
        assert_eq!(load_picgo_config(&conn), PicgoConfig::default());

        // 非法 mode 值 → 整体解析失败，回退默认值
        save_setting(
            &conn,
            PICGO_CONFIG_SETTINGS_KEY,
            r#"{"serverUrl":"http://127.0.0.1:36677","pasteImageMode":"cloud"}"#,
        )
        .unwrap();
        assert_eq!(load_picgo_config(&conn), PicgoConfig::default());
    }

    #[test]
    fn save_roundtrips_through_camel_case_json() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        let saved = save_picgo_config(&conn, &upload_config()).unwrap();
        assert_eq!(saved, upload_config());
        assert_eq!(load_picgo_config(&conn), upload_config());

        // 键以 JSON 整体存储（camelCase）
        let raw = get_setting(&conn, PICGO_CONFIG_SETTINGS_KEY).unwrap();
        assert!(raw.contains("\"serverUrl\""));
        assert!(raw.contains("\"pasteImageMode\":\"upload\""));
    }

    #[test]
    fn validate_rejects_non_http_and_hostless_urls() {
        let mut config = upload_config();

        // 非 http(s) scheme
        config.server_url = "ftp://127.0.0.1:36677".to_string();
        assert!(matches!(config.validate(), Err(AppError::InvalidInput(_))));
        // 形态不是 URL
        config.server_url = "127.0.0.1:36677".to_string();
        assert!(config.validate().is_err());
        config.server_url = "not a url".to_string();
        assert!(config.validate().is_err());
        // 缺主机名
        config.server_url = "http://".to_string();
        assert!(config.validate().is_err());

        // 合法形态
        config.server_url = "http://127.0.0.1:36677".to_string();
        assert!(config.validate().is_ok());
        config.server_url = "https://picgo.example.com".to_string();
        assert!(config.validate().is_ok());
    }

    #[test]
    fn save_rejects_invalid_url_before_persisting() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        let bad = PicgoConfig {
            server_url: "ftp://x".to_string(),
            paste_image_mode: PasteImageMode::Library,
        };
        assert!(save_picgo_config(&conn, &bad).is_err());
        assert_eq!(get_setting(&conn, PICGO_CONFIG_SETTINGS_KEY), None);
    }
}
