//! 日记域：一天一篇的纯文件 markdown 日记存储（design.md §1/§2）。
//!
//! 文件布局（库根相对路径，随库纳入 S3 同步，清单条目 `meta: None`）：
//!
//! ```text
//! diary/2026-12-07.md        # 一篇日记：纯 markdown 正文，文件名 = 日期
//! diary/templates/晨间复盘.md # 日记模板：纯 markdown 正文，文件名 = 模板名
//! ```
//!
//! - 条目与模板均无 frontmatter，解析面为零；条目元数据 = 文件名日期 + mtime；
//! - `store`：`<root>/diary/` 条目与模板 CRUD、日期校验、模板名清洗与
//!   `-2` 去重、原子写（tmp + fsync + replace，Windows 安全）。
//!
//! 读宽松/写严格对位：list/get 对非日期文件名、templates/ 子目录容错忽略；
//! save/delete 侧日期与模板名严格校验（日期在路径构造之前拒绝）。

pub mod store;
