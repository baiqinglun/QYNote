//! 存储层：SQLite（连接/迁移）、正文文件、链接提取。
//!
//! `knowledge`（AI 检索/模型接口）与 `jobs`（任务队列）为后续里程碑占位，
//! 见 ARCHITECTURE.md §2 的分层划分。

pub mod backup;
pub mod db;
pub mod files;
pub mod library;
pub mod links;
mod schema;
