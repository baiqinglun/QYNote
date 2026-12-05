//! 同步配置模型与 `app_settings` 持久化（PRD R2）。
//!
//! 配置以 JSON 整体存于库内 `app_settings(sync_config)`（camelCase），
//! 随项目文件夹切换而迁移；上次同步报告存 `app_settings(sync_last_run)`。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::error::{AppError, AppResult};

pub(super) fn oss_region(host: &str) -> Option<&str> {
    let region = host
        .strip_prefix("s3.")
        .unwrap_or(host)
        .strip_prefix("oss-")?
        .strip_suffix(".aliyuncs.com")?;
    let region = region.strip_suffix("-internal").unwrap_or(region);
    (!region.is_empty()
        && region
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'))
    .then_some(region)
}

pub(super) fn normalize_endpoint(endpoint: &str) -> std::borrow::Cow<'_, str> {
    let endpoint = endpoint.trim();
    if !endpoint.contains("://") && oss_region(endpoint).is_some() {
        format!("https://{endpoint}").into()
    } else {
        endpoint.into()
    }
}

/// `app_settings` 中同步配置的键。
pub const SYNC_CONFIG_SETTINGS_KEY: &str = "sync_config";
/// `app_settings` 中上次同步结果的键（JSON `{ finishedAt, report }`）。
pub const SYNC_LAST_RUN_SETTINGS_KEY: &str = "sync_last_run";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ResourceSyncRule {
    pub enabled: bool,
    pub max_size_mb: u32,
}

impl Default for ResourceSyncRule {
    fn default() -> Self {
        Self {
            enabled: true,
            max_size_mb: 0,
        }
    }
}

pub fn default_resource_sync_rules() -> BTreeMap<String, ResourceSyncRule> {
    ["document", "image", "code", "media", "archive", "other"]
        .into_iter()
        .map(|key| (key.to_string(), ResourceSyncRule::default()))
        .collect()
}

/// 冲突解决策略（PRD D4）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictStrategy {
    /// 保留冲突副本：败者落为新文件，作为新笔记/资料入库，不丢内容。
    #[default]
    PreserveCopy,
    /// 最新覆盖（LWW）：mtime 新者胜，同 mtime 比 sha256 大者胜。
    LatestWins,
}

/// S3 兼容对象存储同步配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncConfig {
    /// 形如 `https://oss-cn-hangzhou.aliyuncs.com`（带协议、无路径）。
    pub endpoint: String,
    pub bucket: String,
    /// 桶内前缀（默认空）；非空时自动补尾部 `/`。
    pub prefix: String,
    pub access_key_id: String,
    pub access_key_secret: String,
    pub conflict_strategy: ConflictStrategy,
    /// 定时自动同步间隔（分钟，0 = 关闭）。
    pub auto_sync_minutes: u32,
    pub resource_sync_rules: BTreeMap<String, ResourceSyncRule>,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            endpoint: String::new(),
            bucket: String::new(),
            prefix: String::new(),
            access_key_id: String::new(),
            access_key_secret: String::new(),
            conflict_strategy: ConflictStrategy::default(),
            auto_sync_minutes: 10,
            resource_sync_rules: default_resource_sync_rules(),
        }
    }
}

impl SyncConfig {
    /// 是否已具备发起同步所需的全部必填项。
    pub fn is_configured(&self) -> bool {
        !self.endpoint.trim().is_empty()
            && !self.bucket.trim().is_empty()
            && !self.access_key_id.trim().is_empty()
            && !self.access_key_secret.trim().is_empty()
    }

    /// 保存前的完整校验：必填字段与 URL 合法性。
    pub fn validate(&self) -> AppResult<()> {
        let endpoint = normalize_endpoint(&self.endpoint);
        if !(endpoint.starts_with("https://") || endpoint.starts_with("http://")) {
            return Err(AppError::InvalidInput(
                "服务地址必须以 https:// 或 http:// 开头".to_string(),
            ));
        }
        let authority = endpoint
            .strip_prefix("https://")
            .or_else(|| endpoint.strip_prefix("http://"))
            .unwrap_or_default();
        if authority.is_empty()
            || authority.contains(['/', '?', '#', '\\'])
            || !authority.contains('.')
        {
            return Err(AppError::InvalidInput(
                "服务地址不是合法的 URL（应形如 https://oss-cn-hangzhou.aliyuncs.com）".to_string(),
            ));
        }
        if self.bucket.trim().is_empty() {
            return Err(AppError::InvalidInput("存储桶名称不能为空".to_string()));
        }
        if self.access_key_id.trim().is_empty() {
            return Err(AppError::InvalidInput("AccessKeyId 不能为空".to_string()));
        }
        if self.access_key_secret.trim().is_empty() {
            return Err(AppError::InvalidInput(
                "AccessKeySecret 不能为空".to_string(),
            ));
        }
        if self.prefix.contains("..") || self.prefix.contains('\\') {
            return Err(AppError::InvalidInput(
                "前缀不能包含 .. 或反斜杠".to_string(),
            ));
        }
        Ok(())
    }

    /// 规范化后的对象键前缀：非空时以 `/` 结尾，用于与相对路径拼接。
    pub fn normalized_prefix(&self) -> String {
        let trimmed = self.prefix.trim();
        if trimmed.is_empty() {
            String::new()
        } else {
            format!("{}/", trimmed.trim_end_matches('/'))
        }
    }

    /// 远端 manifest 的对象键：`<prefix>.qynote-sync/manifest.json`。
    pub fn remote_manifest_key(&self) -> String {
        format!("{}.qynote-sync/manifest.json", self.normalized_prefix())
    }
}

/// 从 `app_settings` 读取配置；缺失或损坏时返回默认值（未配置态）。
pub fn load_sync_config(conn: &Connection) -> SyncConfig {
    get_setting(conn, SYNC_CONFIG_SETTINGS_KEY)
        .and_then(|text| serde_json::from_str::<SyncConfig>(&text).ok())
        .unwrap_or_default()
}

/// 保存配置（upsert）：先整体校验再落库，返回持久化后的配置。
pub fn save_sync_config(conn: &Connection, config: &SyncConfig) -> AppResult<SyncConfig> {
    config.validate()?;
    let json = serde_json::to_string(config)
        .map_err(|err| AppError::Storage(format!("序列化同步配置失败: {err}")))?;
    save_setting(conn, SYNC_CONFIG_SETTINGS_KEY, &json)?;
    Ok(config.clone())
}

/// 读取一个 `app_settings` 键值；缺失或空串返回 `None`。
pub(crate) fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM app_settings WHERE key = ?1",
        params![key],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .filter(|v| !v.is_empty())
}

/// 写入一个 `app_settings` 键值（upsert）。
pub(crate) fn save_setting(conn: &Connection, key: &str, value: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![key, value, chrono::Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;

    #[test]
    fn old_config_defaults_to_all_resource_categories_unlimited() {
        let config: SyncConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(config.resource_sync_rules.len(), 6);
        assert!(config
            .resource_sync_rules
            .values()
            .all(|rule| rule.enabled && rule.max_size_mb == 0));
        let roundtrip: SyncConfig =
            serde_json::from_str(&serde_json::to_string(&config).unwrap()).unwrap();
        assert_eq!(roundtrip, config);
    }

    fn setup(dir: &std::path::Path) -> Connection {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        conn
    }

    fn configured() -> SyncConfig {
        SyncConfig {
            endpoint: "https://oss-cn-hangzhou.aliyuncs.com".to_string(),
            bucket: "my-bucket".to_string(),
            prefix: "notes-backup".to_string(),
            access_key_id: "AKID".to_string(),
            access_key_secret: "SECRET".to_string(),
            conflict_strategy: ConflictStrategy::LatestWins,
            auto_sync_minutes: 5,
            resource_sync_rules: default_resource_sync_rules(),
        }
    }

    #[test]
    fn load_returns_default_when_absent_and_roundtrips() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        assert_eq!(load_sync_config(&conn), SyncConfig::default());
        assert!(!SyncConfig::default().is_configured());

        let saved = save_sync_config(&conn, &configured()).unwrap();
        assert_eq!(saved, configured());
        assert!(load_sync_config(&conn).is_configured());
        // 键以 JSON 整体存储（camelCase）
        let raw = get_setting(&conn, SYNC_CONFIG_SETTINGS_KEY).unwrap();
        assert!(raw.contains("\"accessKeyId\""));
    }

    #[test]
    fn validate_rejects_bad_url_and_missing_fields() {
        let mut config = configured();
        config.endpoint = "oss-cn-beijing.aliyuncs.com".to_string();
        assert!(config.validate().is_ok());

        config.endpoint = "oss.aliyuncs.com".to_string();
        assert!(config.validate().is_err());

        config.endpoint = "https://".to_string();
        assert!(config.validate().is_err());

        config.endpoint = "https://oss-cn-hangzhou.aliyuncs.com".to_string();
        config.bucket = " ".to_string();
        assert!(config.validate().is_err());

        let mut bad_prefix = configured();
        bad_prefix.prefix = "a/../b".to_string();
        assert!(bad_prefix.validate().is_err());
        assert!(configured().validate().is_ok());
    }

    #[test]
    fn normalized_prefix_and_manifest_key() {
        let mut config = configured();
        assert_eq!(config.normalized_prefix(), "notes-backup/");
        assert_eq!(
            config.remote_manifest_key(),
            "notes-backup/.qynote-sync/manifest.json"
        );
        config.prefix = "a/b/".to_string();
        assert_eq!(config.normalized_prefix(), "a/b/");
        config.prefix = " ".to_string();
        assert_eq!(config.normalized_prefix(), "");
        assert_eq!(config.remote_manifest_key(), ".qynote-sync/manifest.json");
    }
}
