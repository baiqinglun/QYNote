//! 待办域：四象限类型 + 可选日期关联的单文件 JSON 待办存储（design.md §1/§2）。
//!
//! 文件布局（库根相对路径，随库纳入 S3 同步，清单条目 `meta: None`）：
//!
//! ```text
//! todos/todos.json # 全部待办的 JSON 数组（自包含，单文件原子写）
//! ```
//!
//! - 待办为高频小项 CRUD，单文件自包含（与 diary 逐条文件不同），一次原子落盘；
//! - 读容错/写严格对位：文件缺失 → 空列表；文件存在但 JSON 解析失败 →
//!   `Storage` 错误（显式报错，防止「假空列表 + 下次保存静默清库」）；
//! - `store`：`<root>/todos/` CRUD、入参校验矩阵、排序、单文件原子写
//!   （tmp + fsync + replace，Windows 安全）。

pub mod store;
