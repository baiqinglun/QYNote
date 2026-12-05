//! Excalidraw 素材库域：官方素材市场（libraries.excalidraw.com）搜索、下载与
//! 本地缓存管理（task design.md §7，PRD D8/D9）。
//!
//! - `catalog`：catalog JSON 拉取（reqwest，仅 search/download 命令执行时
//!   联网，应用启动不拉取）、10 分钟内存 TTL 缓存、按 query 过滤与库文件
//!   下载；错误归一 `AppError::Excallib`；
//! - `store`：`<root>/excalidraw-libs/*.excalidrawlib` 落盘（sanitize + `-2`
//!   去重 + excalidrawlib 合法性校验后才写盘）、列表与删除（结构镜像
//!   `sketches::store`）；
//! - v1 不接入 sync scan（D9：第三方素材缓存，避免大体积资产全量同步；
//!   目录随库移动迁移走库根全量递归拷贝，天然随迁）。

pub mod catalog;
pub mod store;
