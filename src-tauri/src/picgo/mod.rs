//! PicGo 图床集成域（PRD 12-01）：本机 PicGo Server 的配置持久化与 HTTP 客户端。
//!
//! - `config`：`app_settings(picgo_config)` 单键 JSON（serverUrl/pasteImageMode，
//!   camelCase，参照 zotero/config.rs 先例）；
//! - `client`：`POST {server}/upload`（data URI，30s 超时）与连接测试，
//!   并提供 `resolve_image_resource` 图片资源前置校验供上传命令复用。

pub mod client;
pub mod config;
