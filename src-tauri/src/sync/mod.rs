//! S3 双向同步引擎（任务 12-01-settings-sync，design.md §3）。
//!
//! 数据流：扫描本地（`notes/` + `resources/`）+ 本地 manifest 基线 + 远端 manifest
//! → 三方对比（`manifest::plan_sync`）→ 上传变更 → 下载变更 → 元数据调和
//! （`reconcile`，SQLite 事务批）→ 更新本地基线与上次同步报告。
//!
//! - `config.rs`：SyncConfig 存 `app_settings(sync_config)`，上次报告存 `sync_last_run`
//! - `s3.rs`：最小 SigV4 客户端（ListObjectsV2 / GetObject / PutObject / DeleteObject）
//! - `manifest.rs`：清单结构、本地扫描、三方对比与冲突判定（副本 / LWW）、墓碑收敛
//! - `reconcile.rs`：manifest.meta ↔ SQLite 对账（INSERT/UPDATE/DELETE + tags/links 重建）
//! - `engine.rs`：编排（对比→上传→下载→调和→完成）、`sync://progress` 事件、互斥与自动同步

pub(crate) mod config;
pub(crate) mod engine;
pub(crate) mod manifest;
pub(crate) mod reconcile;
pub(crate) mod s3;
