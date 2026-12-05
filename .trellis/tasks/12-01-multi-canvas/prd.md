# 多画布：画布实体与表格同级

## Goal

画布从「每库一张」升级为**实体**（用户定案「与表格同级，可以有多个画布」）：可新建/重命名/删除多张命名画布，导航栏与类型筛选（卡片/长笔记/表格）同级展示画布列表，画布项与白板笔画归属各自画布。

## Background（对既有实现的影响面）

- 现状：`canvas_items.canvas_id INTEGER DEFAULT 0`（预留字段，v6 迁移已带）；CanvasView 单画布无选择概念；GridNoteCard「添加到画布」落唯一画布。
- 数据模型当初已为多画布预留（settings-sync/白板任务均未动该字段），本任务是**激活预留**而非重构。
- 迁移 v7：`canvases` 表 + `canvas_items.canvas_id` INTEGER→TEXT 重建（存量迁移到默认画布）。**白板任务（未实现）原计划的迁移 v7 canvas_strokes 顺延为 v8**，其 strokes 表将引用 canvases.id——该任务批准时同步其 design.md。

## Decisions（推荐默认）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | canvases 表 | `id TEXT PK(uuid)/name TEXT UNIQUE/created_at/updated_at`；重名 -2 后缀 |
| D2 | 迁移 v7 | 建表 → 插入默认画布「画布」→ `canvas_items` 重建（canvas_id TEXT REFERENCES canvases(id)，存量 0 → 默认画布 id） |
| D3 | 导航 UI | NavigationRail 新增「画布」分组（与「笔记库」筛选组同级）：列出画布（NavItem，图标 CanvasIcon，激活高亮）+ 组尾「+」图标钮新建；点击 → CanvasView 显示该画布；选中画布 id 存 localStorage（useLayoutPrefs 模式） |
| D4 | 画布管理 | 画布NavItem右键或悬停：重命名（行内）、删除（ConfirmDialog；**仅删画布壳，项随 FK CASCADE 删除——删除前提示数量**）；至少保留一张画布（删最后一张被拒） |
| D5 | 添加目标 | GridNoteCard「添加到画布」→ 落「当前/上次使用画布」（无则默认第一张）；已在任一画布存在则置灰（跨画布不重复——保持既有唯一索引语义按 canvas 分桶：`(canvas_id, note_id)` 唯一意味着同笔记可进不同画布各一份，**维持此语义**，置灰判定改为"当前目标画布已有"） |
| D6 | 画布项归属 | canvas_get/canvas_upsert_items/canvas_delete_items 及白板 strokes 命令均带 canvasId 参数（后端按 canvas 过滤） |

## Requirements

### R1 后端

- 迁移 v7（D2，重建表保数据）；`canvases` CRUD 命令：`canvas_list` / `canvas_create` / `canvas_rename` / `canvas_delete`（末张拒绝）；既有 4 个 canvas_* 命令增加 `canvasId` 入参过滤；`canvas_get` 空画布返回空数组。
- 既有测试适配（v6→v7 断言、唯一索引语义）+ 新增单测（迁移存量归位、CRUD、末张拒绝、重名 -2、跨画布同笔记共存）。

### R2 前端

- `useCanvases` hook（列表/新建/改名/删除/当前选中持久化）；CanvasView 接 canvasId；Rail「画布」分组（D3/D4 全交互，极简图标钮规范）；GridNoteCard 添加目标改当前画布（D5）。
- 视图状态：切换画布保留各自视口（可选增强，v1 可共享视口——按实现代价最小者，报告注明）。

## Out of Scope

- 画布跨设备同步（既有决策不变）、画布导出/缩略图、AI 画布工具
- 白板笔画（其任务未实现，批准时按 v8 迁移落 canvas 归属）

## Acceptance Criteria

- [ ] 旧库打开迁移无损：原画布内容全部出现在默认画布「画布」中
- [ ] 新建/重命名/删除画布正常；重名 -2；删除末张被拒；删除画布其项一并清除且删除前提示数量
- [ ] 导航「画布」分组与笔记类型筛选同级展示，多画布切换正确加载各自内容
- [ ] 同一笔记可分别添加到两个画布；目标画布已有时置灰
- [ ] 重启后选中画布记忆还原；`cargo test` 基线全绿+新增、`tsc`/`build` 全绿
