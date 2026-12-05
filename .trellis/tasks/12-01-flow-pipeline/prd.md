# 流程管道：批量文件可编排处理

## Goal

用户可把若干**步骤**编排成命名管道并保存；批量选择文件（如 PDF）后按管道逐步执行：解析内容 → AI 按模板结构化 → 生成笔记，产出直接入库可检索。逐文件隔离失败，进度实时可见。

用户原始场景：「上传 pdf → 解析 pdf 内容 → 按照模板解析 → 解析后生成 → 可供查询」。

## Background

- 「可供查询」= 产出的就是普通笔记（进库、带标签），现有网格搜索 / AI 工具 / 双链直接覆盖，**无需新检索设施**。
- 复用资产：LLM 调用复用 `ai/consolidate.rs::call_llm` 模式（AiConfig + reqwest 非流式）；批量文件 UI 参照 ImportNotesDialog；原件入库复用 resources 导入命令；「AI 模板解析」步骤依赖**笔记模板**（note-templates 任务）的模板内容作为目标结构。
- 依赖链：实现排在 note-templates 之后（其 templates/ 文件与 useTemplates 是 ai-template 步骤与生成步骤的输入）。

## Decisions（推荐默认，最终总结呈现）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 步骤类型库 v1 | 4 种：`save-resource`（原件存入资料库）/ `pdf-extract`（PDF→文本）/ `ai-template`（文本+模板 → AI 填充为结构化 markdown）/ `create-note`（内容 → 笔记，kind/tags 取模板或步骤参数） |
| D2 | 编排 | 管道 = 有序步骤数组；Builder 对话框内从步骤库添加、上下移排序、每步参数行内编辑；保存命名管道（重名 -2） |
| D3 | 参数校验 | 管道保存时校验顺序合法：`ai-template` 必须存在模板参数；`create-note` 前必须有产生内容的步骤（pdf-extract 或 ai-template）；`pdf-extract` 仅接受 pdf 文件（执行时按扩展名过滤并报告跳过） |
| D4 | PDF 解析 | `pdf-extract` 纯 Rust crate（仅文本层）；扫描版 PDF 无文本 → 该文件失败并明示「无可提取文本，扫描件不支持」，OCR 明确 out of scope |
| D5 | 长文处理 | 单文件文本 > 24k 字符截断（报告标注「已截断」）；不自动分片多笔记（留后续） |
| D6 | 笔记标题 | 取 PDF 文件名去扩展名；AI 起标题留后续 |
| D7 | 执行模型 | 后台任务，文件级并发 2；单文件失败标记后继续其余文件；`pipeline://progress` 事件实时推送 |
| D8 | 管道定义存储 | SQLite `pipelines` 表（同 saved_views 先例，配置类数据设备本地，不同步）；运行历史 `pipeline_runs` 表（迁移 v8 一次建两表） |

## Requirements

### R1 管道编排（Builder）

- 对话框：管道名称输入 + 步骤列表（图标+名称+参数摘要，上下移/删除）+「添加步骤」下拉（4 类步骤库）+ 保存。
- 每步参数：`save-resource`（无参数，可选分类）、`pdf-extract`（无参数）、`ai-template`（模板选择下拉，来自 useTemplates；附加指令可选文本框）、`create-note`（kind 选择、标签输入；默认继承模板 frontmatter）。
- 已保存管道列表：加载/删除/另存；入口在执行对话框内。

### R2 执行

- 执行对话框：选择管道（下拉，含「新建/编辑」入口）→ 添加文件（多选 pdf；`save-resource`/`pdf-extract` 接受 pdf，其它步骤不限制输入类型时展示提示）→「开始处理」。
- 实时进度：文件列表逐行状态（排队/步骤名/完成/失败原因）；全局进度（完成 x/总 y）；完成后产出笔记列表（点击打开）。
- 失败隔离与重试：单文件失败不影响其余；失败的文件可「重试失败项」。
- 中止：运行中可中止（当前文件跑完即停）。

### R3 后端引擎

- `pipelines`/`pipeline_runs` 表 CRUD 命令（list/save/delete、runs 查询）。
- 执行引擎：校验（D3）→ 按管道逐步执行 → 每文件逐步骤：save-resource 复用 resources 导入；pdf-extract 提文本；ai-template 组 prompt（模板内容+附加指令+截断文本）调 LLM；create-note 走 `notes::service::create_note`（含模板 tags 合并）。
- 进度事件 + 中止标志（参照 ai_agent_abort 模式）。
- 步骤扩展点：步骤执行器 trait（v1 四实现），后续加步骤类型不动引擎。

### R4 入口

- NavigationRail「↑导入」下拉新增「流程管道…」；资料库工具条不加（避免重复）。

## Out of Scope (v1)

- OCR（扫描件）、条件分支/循环步骤、管道间嵌套
- 定时/自动触发管道、 watched folder
- AI 起标题、长文自动分片多笔记、非 PDF 格式解析（docx 等）
- 管道定义跨设备同步（db-local，同 saved_views）

## Acceptance Criteria

- [ ] Builder：添加/排序/删除步骤、参数编辑、保存命名管道、重名 -2、非法顺序被拦截并提示
- [ ] 端到端：选 3 个文本层 PDF → 执行含 4 步的管道 → 3 条笔记生成（正文为模板结构填充内容、标签正确）+ 3 个原件在资料库 + 笔记网格可搜索到
- [ ] 扫描版 PDF → 该文件失败原因明示「无可提取文本」；其余文件正常完成
- [ ] LLM 失败（断网/坏 key）→ 对应文件失败且原因可读；重试失败项成功
- [ ] 进度实时逐文件刷新；中止后当前文件完成即停，无僵尸任务
- [ ] >24k 字符 PDF → 笔记生成但报告标注已截断
- [ ] 管道/运行历史持久化：重启后管道列表与最近运行记录仍在
- [ ] `cargo test` 基线全绿+新增（步骤校验/执行器编排/失败隔离假 LLM/假 PDF 双路径）、`tsc`/`build` 全绿
