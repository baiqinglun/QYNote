//! 笔记模板域：`<root>/templates/<模板名>.md` 自包含 markdown 文件
//! （design.md §1/§2）。
//!
//! frontmatter 携带 `kind`（card|long|table）与 `tags`（YAML 流式数组），
//! 正文即新建笔记的初始 markdown——人可读、可手编，随库目录纳入 S3 同步。
//! 同步清单中 `templates/*.md` 条目 `meta: None`（自包含、无 SQLite 元数据），
//! 调和阶段不触碰数据库（与 flowcharts 同款）。
//!
//! - `frontmatter`：手写解析与规范序列化纯函数（宽松容错，往返字节稳定）；
//! - `store`：文件 CRUD、文件名安全过滤、改名与冲突去重（`-2` 递增）。

pub mod frontmatter;
pub mod store;
