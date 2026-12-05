//! 画布域：多张命名画布（`canvases` 实体，迁移 v7，多画布 D1）上
//! 「笔记引用卡片」与「组框」两类同级实体的持久化与查询，以及白板
//! 手绘层笔画（`canvas_strokes`，迁移 v8，path / text）的独立持久化。
//!
//! 数据表 `canvas_items`（迁移 v7 重建，design.md §3）的 `canvas_id`
//! 外键指向 `canvases(id) ON DELETE CASCADE`（删画布级联清空其项），
//! 以单层 `parent_group_id` 表达成员关系——组不可嵌套；笔记删除后
//! 引用项保留并标记失效（`stale_title` 快照），由前端提供「清理失效项」入口。
//! 成员几何结算（拖入/拖出组的判定）由前端完成，本域只持久化结果并做
//! 结构校验，与 notes 领域解耦（仅引用 `notes(id)` 外键与 `NoteKind` 展示口径）。
//!
//! `canvas_strokes`（迁移 v8，白板手绘层 R1）与画布项互不掺杂：笔画
//! 不引用笔记、不参与 join，包围盒与点列（绝对世界坐标）由前端结算
//! 传入（后端零几何），仅校验 kind 与数据的对应关系（path↔points、
//! text↔text）；删画布同样经外键 CASCADE 级联清空其全部笔画。

pub mod service;
