//! MCP 服务命令（PRD R2）：配置读写（保存即热重启监听）与 JSON-RPC 分发器构建。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `get_mcp_config` → `{ enabled, port, serverStatus, serverMessage, serverPort }`；
//!   serverStatus 为纯三态 `"running" | "stopped" | "error"`（绑定失败等错误原因经
//!   独立字段 `serverMessage` 透出，供设置面板内联展示）；
//! - `save_mcp_config` → 入参 `{ config: { enabled, port } }`；校验（端口 1024–65535）
//!   → 落库 → 停旧服务 → enabled 时起新服务 → 返回生效后的 public 配置
//!   （服务起不来不视为保存失败，经 serverStatus 展示）。
//!
//! 本配置不含 secret 类字段，public 形态直接回传全部持久化字段。

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::error::AppResult;
use crate::mcp::config::{self, McpConfig};
use crate::mcp::rpc;
use crate::mcp::server::{self, McpServerState, RpcHandler};
use crate::mcp::tools::McpDeps;
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| crate::error::AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))
}

/// 配置的对外形态（含服务运行状态）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigPublic {
    pub enabled: bool,
    pub port: u16,
    /// running | stopped | error
    pub server_status: String,
    /// 启动失败原因（仅 error 时有值；前端 `serverMessage`）
    pub server_message: Option<String>,
    /// 实际监听端口（未运行时为 None）
    pub server_port: Option<u16>,
}

fn to_public(config: &McpConfig, server: &McpServerState) -> McpConfigPublic {
    McpConfigPublic {
        enabled: config.enabled,
        port: config.port,
        server_status: server.status(),
        server_message: server.last_error_message(),
        server_port: server.current_port(),
    }
}

/// 保存入参（缺省值与持久化模型一致）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigInput {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_port")]
    pub port: u16,
}

fn default_port() -> u16 {
    config::DEFAULT_MCP_PORT
}

/// 构建生产 JSON-RPC 分发器（服务工作线程调用 → 锁内建 deps → rpc::handle_jsonrpc）。
/// 供 save 命令与 lib.rs setup 共用。
pub fn rpc_handler(app: &AppHandle) -> RpcHandler {
    let app = app.clone();
    Arc::new(move |body: &str| {
        let library = app.state::<LibraryState>();
        let rt = match library.0.lock() {
            Ok(rt) => rt,
            Err(_) => {
                // 库锁被污染属内部错误：按 JSON-RPC -32603 回执，不 panic
                return (
                    200,
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": serde_json::Value::Null,
                        "error": { "code": -32603, "message": "笔记库状态不可用（锁已被污染）" }
                    }),
                );
            }
        };
        let deps = McpDeps {
            conn: &rt.conn,
            notes_dir: &rt.paths.notes_dir,
            resources_dir: &rt.paths.resources_dir,
        };
        rpc::handle_jsonrpc(&deps, body)
    })
}

#[tauri::command]
pub fn get_mcp_config(
    library: State<'_, LibraryState>,
    server: State<'_, McpServerState>,
) -> AppResult<McpConfigPublic> {
    let rt = lock_library(&library)?;
    let config = config::load_mcp_config(&rt.conn);
    Ok(to_public(&config, &server))
}

/// 保存配置并热重启监听：校验 → 落库 → 停旧服务 →（enabled 时）起新服务。
/// 服务启动失败不回滚保存（端口被占用等经 serverStatus 透出）。
#[tauri::command]
pub fn save_mcp_config(
    app: AppHandle,
    library: State<'_, LibraryState>,
    server: State<'_, McpServerState>,
    config: McpConfigInput,
) -> AppResult<McpConfigPublic> {
    let merged = McpConfig {
        enabled: config.enabled,
        port: config.port,
    };

    {
        let rt = lock_library(&library)?;
        config::save_mcp_config(&rt.conn, &merged)?;
    }

    // 热重启：停旧服务（幂等），enabled 时以新端口起新服务
    server::stop_server(&server);
    if merged.enabled {
        let handler = rpc_handler(&app);
        // 绑定失败已在 start_server 内记 last_error + log::warn，
        // 不视为保存失败：serverStatus = "error" + serverMessage 供面板展示
        let _ = server::start_server(&server, merged.port, handler);
    }

    Ok(to_public(&merged, &server))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_defaults_fill_port_when_omitted() {
        // 前端只传开关时，端口缺省 23170
        let input: McpConfigInput = serde_json::from_str(r#"{"enabled":false}"#).unwrap();
        assert_eq!(input.port, config::DEFAULT_MCP_PORT);
        assert!(!input.enabled);

        let input: McpConfigInput =
            serde_json::from_str(r#"{"enabled":true,"port":30000}"#).unwrap();
        assert_eq!(input.port, 30000);
        assert!(input.enabled);
    }

    #[test]
    fn to_public_reflects_server_status() {
        let server = McpServerState::new();
        let config = McpConfig::default();
        let public = to_public(&config, &server);
        assert_eq!(public.server_status, "stopped");
        assert_eq!(public.port, config::DEFAULT_MCP_PORT);
        assert_eq!(public.server_message, None);
        assert_eq!(public.server_port, None);

        // camelCase 契约
        let json = serde_json::to_value(&public).unwrap();
        assert_eq!(json["serverStatus"], "stopped");
        assert_eq!(json["port"], 23170);
        assert!(json.get("serverPort").is_some());
    }
}
