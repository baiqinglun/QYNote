//! Zotero 集成配置模型与 `app_settings` 持久化（PRD D2/D3/D5）。
//!
//! 配置以 JSON 整体存于库内 `app_settings(zotero_config)`（camelCase，
//! 参照 `sync/config.rs` 的单键 JSON 先例），随项目文件夹切换而迁移。

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::sync::config::{get_setting, save_setting};

/// `app_settings` 中 Zotero 配置的键。
pub const ZOTERO_CONFIG_SETTINGS_KEY: &str = "zotero_config";

/// 默认监听端口（PRD D2：避开 Zotero 自己的 23119 等常用端口）。
pub const DEFAULT_ZOTERO_PORT: u16 = 23160;

/// 本地接收服务配置。
///
/// - `enabled`：服务总开关（关 = 不监听，应用退出自然回收）；
/// - `port`：仅绑定 127.0.0.1，合法范围 1024–65535；
/// - `auto_run_pipeline`：自动模式开关（D5，默认开；存量配置经一次性迁移置开）；
/// - `default_pipeline_id`：自动模式使用的默认管道（未选时按名称回退内置「Zotero 文献导入」）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ZoteroConfig {
    pub enabled: bool,
    pub port: u16,
    pub auto_run_pipeline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_pipeline_id: Option<String>,
}

impl Default for ZoteroConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_ZOTERO_PORT,
            auto_run_pipeline: true,
            default_pipeline_id: None,
        }
    }
}

impl ZoteroConfig {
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

    /// 自动模式的开关前置条件（design.md §3.3 第 4 步，2026-12-01 变更）：
    /// 服务启用 + 自动开关开。默认管道未选时按名称回退内置「Zotero 文献导入」，
    /// 管道存在性与 AI 配置有效性在触发时单独检查（缺一仅记日志，不失败导入）。
    pub fn auto_mode_armed(&self) -> bool {
        self.enabled && self.auto_run_pipeline
    }
}

/// 一次性迁移的标记键（PRD D5，2026-12-01：自动执行默认管道改为默认开）。
const AUTO_PIPELINE_DEFAULT_ON_MARKER: &str = "zotero_auto_pipeline_default_on";

/// 一次性迁移（PRD D5，2026-12-01）：存量配置的 `auto_run_pipeline=false` 置开一次。
///
/// marker 缺失时执行：读配置，若自动开关为关则置开保存；随后写 marker。
/// 此后用户手动关闭不再被翻转（marker 已存在直接返回）。
/// 全新库无配置时落默认值（auto 已为 true），仅写 marker。
pub fn ensure_auto_pipeline_default_on(conn: &rusqlite::Connection) -> AppResult<()> {
    if get_setting(conn, AUTO_PIPELINE_DEFAULT_ON_MARKER).is_some() {
        return Ok(());
    }
    let mut config = load_zotero_config(conn);
    if !config.auto_run_pipeline {
        config.auto_run_pipeline = true;
        save_zotero_config(conn, &config)?;
    }
    save_setting(conn, AUTO_PIPELINE_DEFAULT_ON_MARKER, "1")
}

/// 从 `app_settings` 读取配置；缺失或损坏时返回默认值（未启用态）。
pub fn load_zotero_config(conn: &rusqlite::Connection) -> ZoteroConfig {
    get_setting(conn, ZOTERO_CONFIG_SETTINGS_KEY)
        .and_then(|text| serde_json::from_str::<ZoteroConfig>(&text).ok())
        .unwrap_or_default()
}

/// 保存配置（upsert）：先整体校验再落库，返回持久化后的配置。
pub fn save_zotero_config(
    conn: &rusqlite::Connection,
    config: &ZoteroConfig,
) -> AppResult<ZoteroConfig> {
    config.validate()?;
    let json = serde_json::to_string(config)
        .map_err(|err| AppError::Storage(format!("序列化 Zotero 配置失败: {err}")))?;
    save_setting(conn, ZOTERO_CONFIG_SETTINGS_KEY, &json)?;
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

    fn enabled_config() -> ZoteroConfig {
        ZoteroConfig {
            enabled: true,
            port: 23160,
            auto_run_pipeline: true,
            default_pipeline_id: Some("p1".to_string()),
        }
    }

    #[test]
    fn defaults_are_disabled_and_port_23160() {
        let config = ZoteroConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.port, DEFAULT_ZOTERO_PORT);
        assert_eq!(config.port, 23160);
        assert!(
            config.auto_run_pipeline,
            "自动执行默认管道（D5，2026-12-01 起默认开）"
        );
        assert_eq!(config.default_pipeline_id, None);
        assert!(!config.auto_mode_armed(), "服务未启用时自动模式不成立");
    }

    #[test]
    fn load_returns_default_when_absent_or_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        assert_eq!(load_zotero_config(&conn), ZoteroConfig::default());

        // 损坏的 JSON → 回退默认值
        save_setting(&conn, ZOTERO_CONFIG_SETTINGS_KEY, "{not-json").unwrap();
        assert_eq!(load_zotero_config(&conn), ZoteroConfig::default());
    }

    #[test]
    fn save_roundtrips_through_camel_case_json() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        let saved = save_zotero_config(&conn, &enabled_config()).unwrap();
        assert_eq!(saved, enabled_config());
        assert_eq!(load_zotero_config(&conn), enabled_config());

        // 键以 JSON 整体存储（camelCase）
        let raw = get_setting(&conn, ZOTERO_CONFIG_SETTINGS_KEY).unwrap();
        assert!(raw.contains("\"autoRunPipeline\""));
        assert!(raw.contains("\"defaultPipelineId\""));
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

    #[test]
    fn auto_mode_requires_enabled_and_auto_switch() {
        // 2026-12-01 起默认管道未选时按名称回退内置管道，armed 不再要求该项
        let mut config = enabled_config();
        assert!(config.auto_mode_armed());

        config.default_pipeline_id = None;
        assert!(
            config.auto_mode_armed(),
            "未选默认管道时回退内置管道，仍成立"
        );

        config.enabled = false;
        assert!(!config.auto_mode_armed(), "服务关闭时自动模式不成立");

        config.enabled = true;
        config.auto_run_pipeline = false;
        assert!(!config.auto_mode_armed(), "自动开关关闭时不成立");
    }

    // ---- 一次性迁移（PRD D5，2026-12-01）：存量 auto=false 置开一次 ----

    #[test]
    fn migration_flips_legacy_auto_false_to_true_once() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        // 存量配置：自动关（其余字段不动）
        let legacy = ZoteroConfig {
            enabled: true,
            port: 24000,
            auto_run_pipeline: false,
            ..ZoteroConfig::default()
        };
        save_zotero_config(&conn, &legacy).unwrap();

        ensure_auto_pipeline_default_on(&conn).unwrap();

        let migrated = load_zotero_config(&conn);
        assert!(migrated.auto_run_pipeline, "存量 auto=false 应被一次性置开");
        assert!(migrated.enabled, "迁移不碰其他字段");
        assert_eq!(migrated.port, 24000);
        assert!(
            get_setting(&conn, AUTO_PIPELINE_DEFAULT_ON_MARKER).is_some(),
            "迁移完成后应写 marker"
        );
    }

    #[test]
    fn migration_never_flips_again_after_manual_off() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        let legacy = ZoteroConfig {
            auto_run_pipeline: false,
            ..ZoteroConfig::default()
        };
        save_zotero_config(&conn, &legacy).unwrap();

        ensure_auto_pipeline_default_on(&conn).unwrap();
        assert!(load_zotero_config(&conn).auto_run_pipeline);

        // 用户手动关闭后再跑迁移：marker 已存在，不翻转
        let manual = ZoteroConfig {
            auto_run_pipeline: false,
            ..load_zotero_config(&conn)
        };
        save_zotero_config(&conn, &manual).unwrap();
        ensure_auto_pipeline_default_on(&conn).unwrap();

        assert!(
            !load_zotero_config(&conn).auto_run_pipeline,
            "手动关闭不被迁移翻转"
        );
    }

    #[test]
    fn migration_on_fresh_library_keeps_default_config() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        ensure_auto_pipeline_default_on(&conn).unwrap();

        assert_eq!(load_zotero_config(&conn), ZoteroConfig::default());
        assert!(
            load_zotero_config(&conn).auto_run_pipeline,
            "全新库落默认值（auto 已为 true）"
        );
        assert!(get_setting(&conn, AUTO_PIPELINE_DEFAULT_ON_MARKER).is_some());
    }
}
