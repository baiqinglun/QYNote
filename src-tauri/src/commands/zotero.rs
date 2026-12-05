//! Zotero 集成命令（PRD R2/R3）：配置读写（保存即热重启监听）与服务状态查询。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `get_zotero_config` → `{ enabled, port, autoRunPipeline, defaultPipelineId,
//!   serverStatus, serverMessage, serverPort }`；serverStatus 为纯三态
//!   `"running" | "stopped" | "error"`（绑定失败等错误原因经独立字段
//!   `serverMessage` 透出，供设置面板内联展示）；
//! - `save_zotero_config` → 入参 `{ config: {...同 public 字段（无 serverStatus）} }`；
//!   校验（端口 1024–65535）→ 落库 → 停旧服务 → enabled 时起新服务 →
//!   返回生效后的 public 配置（服务起不来不视为保存失败，经 serverStatus 展示）。
//!
//! 本配置不含 secret 类字段，public 形态直接回传全部持久化字段。

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::error::AppResult;
use crate::storage::library::{LibraryRuntime, LibraryState};
use crate::zotero::config::{self, ZoteroConfig};
use crate::zotero::import;
use crate::zotero::localserver::{self, LocalServerState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| crate::error::AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))
}

/// 配置的对外形态（含服务运行状态）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroConfigPublic {
    pub enabled: bool,
    pub port: u16,
    pub auto_run_pipeline: bool,
    pub default_pipeline_id: Option<String>,
    /// running | stopped | error
    pub server_status: String,
    /// 启动失败原因（仅 error 时有值；前端 `serverMessage`）
    pub server_message: Option<String>,
    /// 实际监听端口（配置端口为 0 由系统分配时以实际值为准；未运行时为 None）
    pub server_port: Option<u16>,
}

fn to_public(config: &ZoteroConfig, server: &LocalServerState) -> ZoteroConfigPublic {
    ZoteroConfigPublic {
        enabled: config.enabled,
        port: config.port,
        auto_run_pipeline: config.auto_run_pipeline,
        default_pipeline_id: config.default_pipeline_id.clone(),
        server_status: server.status(),
        server_message: server.last_error_message(),
        server_port: server.current_port(),
    }
}

/// 保存入参（缺省值与持久化模型一致）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroConfigInput {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default)]
    pub auto_run_pipeline: bool,
    #[serde(default)]
    pub default_pipeline_id: Option<String>,
}

fn default_port() -> u16 {
    config::DEFAULT_ZOTERO_PORT
}

/// 规范化默认管道 id：trim 后为空视为未选择（避免存入空白 id 造成自动模式假条件）。
fn normalize_pipeline_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 构建生产导入处理器（接收服务工作线程调用 → zotero::import::handle_import）。
/// 供 save 命令与 lib.rs setup 共用。
pub fn import_handler(app: &AppHandle) -> localserver::ImportHandler {
    let app = app.clone();
    Arc::new(move |payload| import::handle_import(&app, payload))
}

#[tauri::command]
pub fn get_zotero_config(
    library: State<'_, LibraryState>,
    server: State<'_, LocalServerState>,
) -> AppResult<ZoteroConfigPublic> {
    let rt = lock_library(&library)?;
    let config = config::load_zotero_config(&rt.conn);
    Ok(to_public(&config, &server))
}

/// 保存配置并热重启监听：校验 → 落库 → 停旧服务 →（enabled 时）起新服务。
/// 服务启动失败不回滚保存（端口被占用等经 serverStatus 透出）。
#[tauri::command]
pub fn save_zotero_config(
    app: AppHandle,
    library: State<'_, LibraryState>,
    server: State<'_, LocalServerState>,
    config: ZoteroConfigInput,
) -> AppResult<ZoteroConfigPublic> {
    let merged = ZoteroConfig {
        enabled: config.enabled,
        port: config.port,
        auto_run_pipeline: config.auto_run_pipeline,
        default_pipeline_id: normalize_pipeline_id(config.default_pipeline_id.as_deref()),
    };

    {
        let rt = lock_library(&library)?;
        config::save_zotero_config(&rt.conn, &merged)?;
    }

    // 热重启：停旧服务（幂等），enabled 时以新端口起新服务
    localserver::stop_server(&server);
    if merged.enabled {
        let handler = import_handler(&app);
        // 绑定失败已在 start_server 内记 last_error + log::warn，
        // 不视为保存失败：serverStatus = "error" + serverMessage 供面板展示
        let _ = localserver::start_server(&server, merged.port, handler);
    }

    Ok(to_public(&merged, &server))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_defaults_fill_port_when_omitted() {
        // 前端只传开关时，端口缺省 23160
        let input: ZoteroConfigInput = serde_json::from_str(r#"{"enabled":false}"#).unwrap();
        assert_eq!(input.port, config::DEFAULT_ZOTERO_PORT);
        assert!(!input.auto_run_pipeline);
        assert_eq!(input.default_pipeline_id, None);

        let input: ZoteroConfigInput = serde_json::from_str(
            r#"{"enabled":true,"port":30000,"autoRunPipeline":true,"defaultPipelineId":"p1"}"#,
        )
        .unwrap();
        assert_eq!(input.port, 30000);
        assert_eq!(input.default_pipeline_id.as_deref(), Some("p1"));
    }

    #[test]
    fn normalize_pipeline_id_treats_blank_as_unselected() {
        assert_eq!(normalize_pipeline_id(Some("  ")), None);
        assert_eq!(normalize_pipeline_id(Some("")), None);
        assert_eq!(normalize_pipeline_id(None), None);
        assert_eq!(normalize_pipeline_id(Some(" p1 ")), Some("p1".to_string()));
    }

    #[test]
    fn to_public_reflects_server_status() {
        let server = LocalServerState::new();
        let config = ZoteroConfig::default();
        assert_eq!(to_public(&config, &server).server_status, "stopped");
        assert_eq!(
            to_public(&config, &server).port,
            config::DEFAULT_ZOTERO_PORT
        );
    }
}
