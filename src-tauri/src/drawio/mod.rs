//! DrawIO 图域：`.drawio`（mxfile XML）文档的后端存储（task design.md §1）。
//!
//! 文件布局（库根相对路径；v1 不接入 sync——sync/manifest.rs 属 12-06 在途
//! 文件集，本任务红线禁改，后续任务再补清单三处）：
//!
//! ```text
//! drawio/<名称>.drawio # 一张图：mxfile XML 文本，文件名 = 图名
//! ```
//!
//! - 域结构镜像 `sketches::store`（纯文件 IO + sanitize + `-2` 去重 +
//!   tmp + fsync + replace 原子写），但绘图内容是 XML 而非 JSON：
//!   无 title/tags/status 扩展键（文件名即图名，元数据只有文件大小与
//!   mtime），校验为「XML 良构」（手写轻量扫描器，design §1——
//!   项目既有依赖无 XML 解析能力，不为此新增依赖）；
//! - 读取容错：list/get 不解析内容（content 始终返回文件原文），
//!   `get` 不存在返回 `exists: false` 不报错（照 diary 先例）；
//!   写入严格：save 的内容非空时必须通过 XML 良构校验（`InvalidInput`）；
//! - rename 是纯文件迁移（内容原样复制，不做 XML 校验——磁盘文件
//!   内容好坏不影响改名这一文件操作，与 sketches 因需回写 title 键
//!   而拒绝损坏文件的语义刻意不同）。

pub mod store;
