//! 流程图域：流程图 ↔ 大纲双模式的后端存储（design.md §1/§2）。
//!
//! 文档是自包含 markdown：frontmatter 仅 `title:` 单值，正文为嵌套无序列表
//! （缩进 = 树层级）——人可读、可手编，随库目录纳入 S3 同步。同步清单中
//! `flowcharts/*.md` 条目 `meta: None`，调和阶段不触碰 SQLite（标题就在
//! 文件 frontmatter 里，无 db 元数据）。
//!
//! - `outline`：大纲树 ↔ markdown 互转纯函数（解析容错 + 往返无损）；
//! - `store`：`<root>/flowcharts/` 文件 CRUD 与文件名安全过滤。
//!
//! 节点 id 等编辑态由前端维护，不落盘不传输；`flowcharts_get` 返回文件
//! 原始全文，树解析在前端完成，后端 parse 仅用于保存校验与单测。

pub mod outline;
pub mod store;
