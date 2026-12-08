//! 管道定时任务（任务 12-07：AI 定时归纳日报与周报）。
//!
//! - [`model`]：TriggerSchedule / TriggerRunRecord / PeriodContext 等域模型
//!   （serde camelCase 与前端 types.ts 对齐）+ 本地时间窗 ↔ UTC 边界换算；
//! - [`store`]：迁移 v16 `trigger_schedules` / `trigger_runs` 两表 CRUD 与校验；
//! - [`engine`]：槽位计算纯函数（next_slot / due_slot）、到期处置与
//!   `spawn_scheduler` 后台循环（30s 轮询，不引 tokio 直依赖）。

pub mod engine;
pub mod model;
pub mod store;
