//! 手绘白板域：原生 Excalidraw 场景文档的后端存储（task design.md §2/§3）。
//!
//! 文档是官方 `.excalidraw` JSON 场景（`type`/`version`/`source`/`elements`/
//! `appState`/`files`），外加 QYNote 顶层扩展键 `title`/`tags`/`status`——
//! 官方 restore 忽略未知顶层键，文件在 excalidraw.com / Obsidian 等原生
//! 环境可无损打开；随库目录纳入 S3 同步，同步清单中 `sketches/*.excalidraw`
//! 条目 `meta: None`（自包含文档，无 SQLite 元数据，调和阶段不触碰 db）。
//!
//! - `store`：`<root>/sketches/` 文件 CRUD 与文件名安全过滤
//!   （结构镜像 `flowcharts::store`）；
//! - 读取容错：JSON 解析失败或扩展键缺失 → title=文件名去扩展名、
//!   tags=`[]`、status=`draft`；`content` 始终返回文件原文，
//!   场景解析与空场景兜底由前端 `restore` 完成；
//! - 编辑态（缩放/滚动）不落盘，`appState` 仅存持久字段。

pub mod store;
