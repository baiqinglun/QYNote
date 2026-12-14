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
    // `web` 为网页收藏（`<id>.web` 载体文件仅几百字节）：固定启用、无上限，
    // 且引擎过滤时不受大小上限约束（D13）。
    [
        "document", "image", "audio", "video", "archive", "other", "web",
    ]
    .into_iter()
    .map(|key| (key.to_string(), ResourceSyncRule::default()))
    .collect()
}

/// 归一化历史配置的资料同步规则（一次性、幂等，design §10）：
/// - `media` 键（旧音视频合并分类）→ 其 enabled/max 继承给 `audio` 与 `video`；
/// - `code` 键（旧代码分类，已并入 other）→ other 缺失时以 code 规则顶替；
/// - 未知键丢弃；缺失的默认键以默认规则补齐。
pub(crate) fn normalize_resource_sync_rules(
    rules: &BTreeMap<String, ResourceSyncRule>,
) -> BTreeMap<String, ResourceSyncRule> {
    let mut normalized = default_resource_sync_rules();
    for (key, rule) in rules {
        if normalized.contains_key(key) {
            normalized.insert(key.clone(), rule.clone());
        }
    }
    if let Some(media) = rules.get("media") {
        for key in ["audio", "video"] {
            // 显式配置过 audio/video 时以显式值为准
            if !rules.contains_key(key) {
                normalized.insert(key.to_string(), media.clone());
            }
        }
    }
    if let Some(code) = rules.get("code") {
        // code 内容已并入 other：其规则随内容迁移，覆盖 other
        normalized.insert("other".to_string(), code.clone());
    }
        // web 固定启用、无上限（D13）：无视存量配置中的任何修改
        normalized.insert(
            "web".to_string(),
            ResourceSyncRule {
                enabled: true,
                max_size_mb: 0,
            },
        );
        normalized
    }

    #[test]
    fn web_rule_is_forced_enabled_unlimited() {
        let mut rules = default_resource_sync_rules();
        rules.insert(
            "web".to_string(),
            ResourceSyncRule {
                enabled: false,
                max_size_mb: 7,
            },
        );
        let normalized = normalize_resource_sync_rules(&rules);
        assert_eq!(
            normalized.get("web"),
            Some(&ResourceSyncRule {
                enabled: true,
                max_size_mb: 0,
            })
        );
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
/// 读取时对资料同步规则做一次性幂等归一化（media→audio/video、code→other、未知键丢弃）。
pub fn load_sync_config(conn: &Connection) -> SyncConfig {
    let mut config = get_setting(conn, SYNC_CONFIG_SETTINGS_KEY)
        .and_then(|text| serde_json::from_str::<SyncConfig>(&text).ok())
        .unwrap_or_default();
    config.resource_sync_rules = normalize_resource_sync_rules(&config.resource_sync_rules);
    config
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
        assert_eq!(config.resource_sync_rules.len(), 7);
        assert!(config
            .resource_sync_rules
            .values()
            .all(|rule| rule.enabled && rule.max_size_mb == 0));
        // web（网页收藏载体文件）固定启用、无上限；引擎过滤时不受大小上限约束（D13）
        let web_rule = config
            .resource_sync_rules
            .get("web")
            .unwrap_or_else(|| panic!("default_resource_sync_rules 应包含 web key"));
        assert!(web_rule.enabled && web_rule.max_size_mb == 0);
        // 新默认键：audio/video 取代 code/media
        assert!(config.resource_sync_rules.contains_key("audio"));
        assert!(config.resource_sync_rules.contains_key("video"));
        assert!(!config.resource_sync_rules.contains_key("code"));
        assert!(!config.resource_sync_rules.contains_key("media"));
        let roundtrip: SyncConfig =
            serde_json::from_str(&serde_json::to_string(&config).unwrap()).unwrap();
        assert_eq!(roundtrip, config);
    }

    #[test]
    fn legacy_rules_normalize_media_split_and_code_merge() {
        let custom = |enabled: bool, max: u32| ResourceSyncRule { enabled, max_size_mb: max };
        let mut legacy = BTreeMap::new();
        legacy.insert("document".to_string(), custom(false, 10));
        legacy.insert("media".to_string(), custom(true, 50));
        legacy.insert("code".to_string(), custom(false, 20));
        legacy.insert("archive".to_string(), custom(true, 0));
        legacy.insert("other".to_string(), custom(true, 5));
        legacy.insert("ghost".to_string(), custom(true, 99)); // 未知键应丢弃

        let normalized = normalize_resource_sync_rules(&legacy);
        // 仅默认七键
        assert_eq!(normalized.len(), 7);
        assert!(normalized.contains_key("web"));
        // 已知键原样保留
        assert_eq!(normalized.get("document"), Some(&custom(false, 10)));
        // media → audio/video 继承
        assert_eq!(normalized.get("audio"), Some(&custom(true, 50)));
        assert_eq!(normalized.get("video"), Some(&custom(true, 50)));
        // code 规则并入 other（覆盖）
        assert_eq!(normalized.get("other"), Some(&custom(false, 20)));
        // 未知键丢弃
        assert!(!normalized.contains_key("ghost"));
        // 幂等：对归一化结果再归一化不变
        let twice = normalize_resource_sync_rules(&normalized);
        assert_eq!(twice, normalized);
    }

    #[test]
    fn load_sync_config_normalizes_legacy_rules() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        // 直接写入未归一化的旧配置 JSON（media/code 键 + 旧上限）
        let legacy_json = format!(
            r#"{{"endpoint":"","bucket":"","prefix":"","accessKeyId":"","accessKeySecret":"",
                "conflictStrategy":"preserveCopy","autoSyncMinutes":10,
                "resourceSyncRules":{{"document":{{"enabled":true,"maxSizeMb":0}},
                "image":{{"enabled":true,"maxSizeMb":0}},"media":{{"enabled":false,"maxSizeMb":100}},
                "code":{{"enabled":true,"maxSizeMb":30}},"archive":{{"enabled":true,"maxSizeMb":0}},
                "other":{{"enabled":true,"maxSizeMb":0}}}}}}"#
        );
        save_setting(&conn, SYNC_CONFIG_SETTINGS_KEY, &legacy_json).unwrap();

        let config = load_sync_config(&conn);
        assert_eq!(
            config.resource_sync_rules.get("audio"),
            Some(&ResourceSyncRule { enabled: false, max_size_mb: 100 })
        );
        assert_eq!(
            config.resource_sync_rules.get("video"),
            Some(&ResourceSyncRule { enabled: false, max_size_mb: 100 })
        );
        assert_eq!(
            config.resource_sync_rules.get("other"),
            Some(&ResourceSyncRule { enabled: true, max_size_mb: 30 })
        );
        assert!(config.resource_sync_rules.contains_key("web"));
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
