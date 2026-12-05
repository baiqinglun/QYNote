//! 流程管道域：批量文件可编排处理（任务 12-01，PRD/design）。
//!
//! - `model`：PipelineDef / PipelineStep（tagged enum，camelCase）与运行记录形态；
//! - `store`：`pipelines` / `pipeline_runs` 表 CRUD（迁移 v9）、重名 `-2` 去重、
//!   步骤校验纯函数 `validate_steps`（design.md §3.3）；
//! - `pdf`：`pdf-extract` 封装（文本层提取、24k 截断标注、catch_unwind 降级）；
//! - `executor`：StepExecutor trait + 四类步骤实现、并发 2 编排、步骤边界
//!   中止检查点、`pipeline://progress` 事件、运行落库与全局互斥。
//!
//! 命令层入口见 `commands/pipeline.rs`：
//! `pipelines_list` / `pipeline_save` / `pipeline_delete` / `pipeline_run` /
//! `pipeline_abort` / `pipeline_runs_list`。

pub mod executor;
pub mod model;
pub mod pdf;
pub mod store;
