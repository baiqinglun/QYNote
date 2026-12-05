# 界面极简化：图标化与布局精简

## Goal

重构现有常驻界面：纯文字按钮换为图标按钮（完整 tooltip/aria-label）、删除重复入口、收纳低频控件、压缩说明性文案，整体走极简风。**只改渲染与信息架构，不改任何业务行为与数据流。**

## Background（勘察结论，证据见 design.md §2 映射表）

只读勘察盘点全部 `src/**/*.tsx`（2026-12-01）：

- **导航栏最密**：208px 侧栏含 9 个计数数字 + 3 个分组标题 + 5 个新建/导入文字按钮 + 2 组筛选（NavigationRail.tsx L143-322）。
- **功能重复**：类型/状态筛选在导航栏与网格工具条双份常驻；「全部笔记」与「全部状态」同图标同计数；新建入口 4 处、导入 3 处、设置 3 处；AI 面板相邻双 X 图标（清空 vs 关闭）；滚动进度条与状态栏 % 数字重复表达。
- **常驻占位**：AI 面板 MemorySection 折叠态仍渲染统计行/整理按钮/反馈块；编辑器文档头时间戳行常驻；状态栏 6 段信息含常驻快捷键提示。
- **图标资源**：Icons.tsx 已有 57 个；缺 Refresh / ChevronRight / MoreHorizontal / Copy / Save / Eraser / Filter 等。
- 观感主因 = 常驻壳层三件套：NavigationRail、NoteGridView、AiPanel。

## Requirements

### R1 改造原则

- 图标按钮必须带 `title` + `aria-label`（可达性不降级）。
- 删除的每个入口都要有存活替代路径（design.md §2 映射表逐条列出）。
- 低频对话框（Settings / Import / TableEditor / Shortcut）本轮只做轻量图标化，不动流程与布局结构。

### R2 导航栏（NavigationRail）

- 快捷新建 3 按钮 + 导入 2 按钮 → 2 个图标按钮：「+」（下拉：新建卡片/长笔记/表格）与「↑导入」（下拉：导入卡片/导入笔记）。
- 砍掉「笔记库」「状态」两个筛选分组（7 项）——网格工具条已有完整同状态控件；保留「全部」一项作一键重置。
- 「工作视图」分组标题删除（分隔线代替）；计数数字只在激活项显示。
- 底部：「本地安全库」文字 → 绿点 + tooltip；「快捷键」「AI 助手」「偏好设置」图标化。

### R3 网格视图（NoteGridView）

- 头部删除 3 个新建 + 1 个导入按钮（导航栏/快捷键已有）；密度分段改图标；「N / M」计数胶囊保留。
- 标签筛选胶囊去掉 count 数字（hover 显示）。

### R4 AI 面板（AiPanel）

- 清空对话改用 Eraser 图标（与关闭 X 区分）。
- MemorySection：折叠态只留单行紧凑头（图标 + 摘要数字徽标）；统计行、整理按钮、反馈块只在展开态渲染；删除括号内技术说明；删除手动「刷新」按钮（react-query 自动失效已覆盖）。

### R5 编辑器（NoteEditor / StatusBar）

- 头部：类型分段改只读徽标；状态/模式/保存/存新版全部图标化；时间戳行改为 hover tooltip（文档标题处）。
- StatusBar：删除常驻快捷键提示与 % 数字（进度条已有）；字/行/版本合并为一段 hover 信息。

### R6 文案与图标

- 空态/说明长文案压成一句 + 主按钮（AiPanel 未配置块、资料库/网格空态）。
- Icons.tsx 内联补充：Refresh、ChevronRight、MoreHorizontal、Eraser、Save、Copy、Filter（与现有 1.5px 线宽风格一致）。

## Out of Scope (v1)

- TableEditor / ImportNotesDialog / SettingsDialog 的布局重构（仅按钮图标化）
- 主题/配色改动、动效
- 画布视图（独立任务 12-01-infinite-canvas，其 UI 将沿用本任务产出的极简规范）

## Acceptance Criteria

- [ ] 常驻壳层（Rail / GridView / AiPanel / Editor 头部 / StatusBar）无纯文字主按钮残留；全部图标按钮带 title 与 aria-label
- [ ] design.md §2 映射表中每个被删入口都有可达替代路径，人工点验通过
- [ ] 导航栏可见行数较改前减少 ≥ 50%，且无计数数字堆叠（仅激活项显示）
- [ ] AI 面板折叠态 MemorySection 仅占一行
- [ ] 状态栏仅剩保存状态 + 字数（其余进 tooltip）
- [ ] 行为零变化：筛选/新建/导入/保存/记忆整理等所有既有交互可用性不降（不改任何 hook/命令调用逻辑，仅动渲染层）
- [ ] `npx tsc --noEmit` + `npm run build` 全绿
