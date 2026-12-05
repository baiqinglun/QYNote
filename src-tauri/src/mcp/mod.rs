//! MCP 服务域（PRD 12-02）：外部 AI 客户端只读查询本地资料（Streamable HTTP）。
//!
//! - `config`：`app_settings(mcp_config)` 单键 JSON（enabled/port，camelCase）；
//! - `tools`：五个只读工具（检索/读取笔记、资料列表/文本、标签）与依赖注入；
//! - `rpc`：JSON-RPC 2.0 信封与 method 路由（纯函数，通知 202 空体）；
//! - `server`：tiny_http 监听生命周期（127.0.0.1，仅 POST /mcp，body ≤1MB）。

pub mod config;
pub mod rpc;
pub mod server;
pub mod tools;
