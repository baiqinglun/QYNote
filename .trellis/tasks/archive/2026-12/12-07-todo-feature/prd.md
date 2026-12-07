# 待办功能：四象限类型与日期关联

## Goal

新增独立待办（todo）域：单文件 `todos/todos.json` 存储；每条待办可标注四象限类型并以彩色方块区分（重要且紧急=红、重要不紧急=蓝、紧急不重要=黄、不重要不紧急=灰）；可关联日期（可选）；日历日期格显示待办色块；完整接入 sync。

## Requirements

### FR1 待办域（数据层）
- 独立域：库根 `todos/todos.json`（单文件 JSON 数组，自包含，原子写）。
- 字段：`id`(UUID)、`title`、`done`(bool)、`type`（四象限枚举）、`date`（`YYYY-MM-DD` 或 null）、`createdAt`、`updatedAt`。
- 读容错/写严格：文件缺失 → 空列表；文件存在但 JSON 损坏 → `Storage` 错误（显式报错，防止「假空列表 + 下次保存静默清库」）；写入前逐条校验（id UUID、type 枚举、date 格式）。
- 零 DB 迁移，纯文件域，完整接 sync 三处（scan/validate/conflict）+ 测试。

### FR2 待办视图
- 导航新增「待办」入口（独立 WorkspaceSection）。
- 列表按日期分组：今天 → 未来 → 已完成 → 无日期；每条待办前显示四象限彩色方块，方块即类型切换入口（下拉四选一，即「修改为」四种类型）。
- 支持：完成勾选（划线样式）、新建（行内输入 + 类型 + 日期选择器）、编辑（标题/类型/日期）、删除（ConfirmDialog）。
- 类型可随时修改（`todos_upsert` 全量更新）。

### FR3 日历联动
- CalendarWidget 有待办的日期格内追加小色块（按该日待办主类型着色，与日记标记点并存不重叠）。
- 点击日期仍默认打开当天日记（不改变既有交互）；待办的日期入口在待办视图内。

### 非目标（v1）
- 待办不上笔记/资源链接；无重复提醒/通知；无子任务；无排序拖拽（固定分组序）；日历点不出待办弹层（在待办视图管理）。

## Acceptance Criteria

- [ ] AC1 导航出现「待办」；视图内可新建/勾选完成/编辑/删除待办，列表按 今天→未来→已完成→无日期 分组。
- [ ] AC2 四象限类型切换即时生效，列表与日历色块颜色一致（红/蓝/黄/灰，暗色主题适配）。
- [ ] AC3 待办可设置/清除关联日期，分组随之移动；日历对应日期出现小色块。
- [ ] AC4 `todos/todos.json` 原子写（无 .tmp 残留）；损坏 JSON 读取显式报错不静默清库。
- [ ] AC5 sync 三处接入 + 测试（scan `todos/*.json` meta=None、validate 放行 `todos/`、conflict 副本落 `todos/`）。
- [ ] AC6 入参校验：坏 id/坏 type/坏 date → `InvalidInput`，先于任何文件写。
- [ ] AC7 `cargo test` 全绿 + 前端 typecheck/测试全绿。
