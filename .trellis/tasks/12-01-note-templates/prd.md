# 笔记模板：按模板生成初始内容

## Goal

新建卡片 / 长笔记 / 表格时可**从模板生成初始内容**；任何笔记可一键「存为模板」；模板以 markdown 文件存于库根 `templates/` 目录（自包含、人可编辑），S3 双向同步扫描范围扩展覆盖该目录——模板跨设备。

## Background

- 用户定案：文件存储 + 可同步（否决了 db 表方案——模板恰是最需要跨设备的内容）。
- 模板文件**自包含**（frontmatter 携带类型/标签，正文即初始内容），不需要 db 调和——同步层只需把 `templates/` 纳入扫描范围（settings-sync Step A 的 scan_local 目前只扫 notes/+resources/，本任务做最小扩展）。
- 入口模式参照：RailMenu（「+」下拉）、GridNoteCard 上下文菜单、LinkPickerPopover/ImportNotesDialog（对话框模式）。
- `create_note` 命令已支持 content + tags 入参——使用模板 = 组装一次 CreateNoteInput。

## Decisions（推荐默认，最终总结呈现）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 文件格式 | `templates/<模板名>.md`，frontmatter：`kind: card\|long\|table`、`tags: [a, b]`；正文 = 初始 markdown。frontmatter 缺失时 kind 默认 card、tags 空 |
| D2 | 创建流 | RailMenu「+」新增「从模板新建…」→ 模板选择对话框（列表+预览+标题输入框）→ 确认即创建并打开编辑器 |
| D3 | 存为模板 | 网格卡片右键菜单 + 编辑器工具条图标钮「存为模板」→ 对话框（名称/类型预填/标签预填，正文取笔记当前内容） |
| D4 | 管理 | 模板对话框内管理态：重命名（=改文件名）、删除、新建空白模板；不再单设管理页 |
| D5 | 变量 | v1 不做占位符/变量替换（模板即纯初始内容）；日期占位等留后续 |

## Requirements

### R1 后端

- 模板 CRUD（纯文件 IO，无 DB 迁移）：`templates_list`（解析 frontmatter）、`templates_upsert`（写文件；改名=以新名写+删旧文件，重名自动 -2 后缀）、`templates_delete`；文件名做安全字符过滤（禁 `/\:*?"<>|`）。
- 同步扩展（等 settings-sync Step A 收工后实施）：`sync/manifest.rs::scan_local` 增加 `templates/*.md`（entries `meta: None`，reconcile 对 meta=None 的 templates 路径跳过 db 对账）；补单测。
- `LibraryPaths` 增加 `templates_dir`（`root.join("templates")`）；库打开时惰性建目录。

### R2 前端

- `useTemplates` hook + api/types 封装（隔离模式）。
- `TemplatePickerDialog`：左列表（名称+类型徽标+标签）右预览（MarkdownPreview）+ 标题输入 + 「使用模板」主按钮；管理态（新建/重命名/删除）；空态引导「新建第一个模板」。
- 三入口：RailMenu「+」加「从模板新建…」；GridNoteCard 右键「存为模板」；NoteEditor 工具条图标钮「存为模板」（title+aria-label）。
- 从模板创建后立即打开新笔记编辑器（沿用现有选中链路）。

## Out of Scope (v1)

- 模板变量/日期占位符替换、模板市场/导入导出
- 模板支持嵌套（模板引用模板）
- AI 生成模板

## Acceptance Criteria

- [ ] 「+」菜单「从模板新建」→ 选模板 → 输入标题 → 创建成功且正文/标签/类型与模板一致，编辑器自动打开
- [ ] 网格卡片与编辑器均可「存为模板」；对话框出现在模板列表中；frontmatter 文件落盘且人可读可手改
- [ ] 手改模板文件（加标签/改正文）→ 对话框刷新后生效
- [ ] 重命名/删除/新建空白模板均正常；非法字符文件名被过滤
- [ ] 同步：设备 A 新增模板 → 同步 → 模拟设备 B 首拉/增量后模板出现；B 删除模板 → A 同步后消失（墓碑传播）
- [ ] 同步对 templates 条目不做 db 调和、不报错；原有 notes/resources 同步行为不变（回归）
- [ ] 迁移零（纯文件）；`cargo test` 基线全绿+新增、`tsc`/`build` 全绿
