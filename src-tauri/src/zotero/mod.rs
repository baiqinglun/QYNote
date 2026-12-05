//! Zotero 集成域（PRD 12-01）：配置持久化、导入处理与本地接收服务。
//!
//! - `config`：`app_settings(zotero_config)` 单键 JSON（enabled/port/autoRunPipeline/
//!   defaultPipelineId，camelCase）；
//! - `import`：`/zotero/import` 请求解析校验 + 资源入库 + 元数据笔记 + 自动管道触发；
//! - `localserver`：tiny_http 监听生命周期（127.0.0.1，仅 POST /zotero/import）。

pub mod config;
pub mod import;
pub mod localserver;
