# 流程图工具：流程图与大纲双模式

## Goal

独立流程图工作视图（用户定案「单独的流程图软件」）：**流程图视图 ↔ 大纲视图**一键切换，编辑的是同一份**嵌套列表树**数据；大纲模式缩进树编辑（Enter/Tab/Shift+Tab），流程图模式自动布局渲染（复用现有 mermaid 渲染链路）。文档存 `flowcharts/` 目录 markdown 文件——自包含、人可读、纳入 S3 同步。

## Background

- mermaid 渲染已存在（MarkdownPreview → MermaidDiagram），流程图视图直接复用，零新渲染栈。
- 用户明确要「可以和大纲模式切换」的形态——即大纲为主数据、流程图为可视化呈现（幕布式工作流），而非自由拖拽节点编辑器（后者实现量大得多；若将来要自由连线可在本模型上扩展，见 Out of Scope）。
- 文件自包含 → 与 templates 同款同步扩展模式（scan 加目录，meta=None 跳过 db 调和）。
- 前序约束：实现排队（lib.rs / sync scan / types.ts / hooks index 冲突链同前几个任务）。

## Decisions（推荐默认，最终总结呈现）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 数据模型 | 嵌套无序列表 markdown（缩进=层级）即树；frontmatter 记标题与元数据；**树形为主数据**，流程图=树的自动布局视图 |
| D2 | 存储 | `<root>/flowcharts/<文档名>.md`；`LibraryPaths.flowcharts_dir` 惰性创建；列表/新建/重命名/删除 |
| D3 | 大纲编辑 | Enter=同层新增、Tab=降级（子级）、Shift+Tab=升级、上下方向键移动焦点、Delete=删节点（含子树，二次确认） |
| D4 | 流程图视图 | 树 → 自动生成 mermaid `graph TD`（复用 MermaidDiagram 渲染）；节点双击→行内编辑文本；**只读结构**（不拖拽、不自由连线） |
| D5 | 切换 | 顶部双态分段（流程图/大纲），切换零丢失（同一 state）；视图偏好持久化（每文档记住上次模式） |
| D6 | 同步 | sync scan 增加 `flowcharts/*.md`（meta=None），与 templates 扩展同点实施 |
| D7 | 入口 | NavigationRail 工作视图第四项「流程图」；视图内左侧文档列表 + 右侧编辑区 |

## Requirements

### R1 后端

- `flowcharts` 域（纯文件 IO）：`flowcharts_list` / `flowcharts_get` / `flowcharts_save` / `flowcharts_delete` / `flowcharts_rename`；文件名安全过滤；库打开惰性建目录。
- 大纲树 ↔ markdown 嵌套列表互转纯函数（解析缩进 2/4 空格与 Tab 容错）。
- 同步扩展：scan_local 纳入 `flowcharts/*.md`（meta=None，reconcile 跳过）——与 note-templates 的 templates 扩展同一改动点。

### R2 前端

- `FlowchartView` 工作视图：文档列表侧栏 + 编辑区 + 顶部双态分段切换。
- 大纲模式：树编辑器（R1 快捷键全套、节点行内编辑、折叠/展开子树、拖拽调序 v1 可后置为上下移按钮）。
- 流程图模式：mermaid 自动布局渲染；双击节点行内改文本（改的是树数据）；缩放跟随 mermaid 容器现有能力。
- `useFlowcharts` hook + api/types 封装（隔离模式）；防抖自动保存（800ms）+ 切换文档/视图 flush。

## Out of Scope (v1)

- 自由拖拽节点/手动连线/跨分支箭头（可在树模型上后续扩展额外边）
- 泳道图/时序图等其它图类型（数据模型只有树；mermaid 图类型切换留后续）
- 流程图图片导出（mermaid 已有 SVG，导出 png 留后续）
- 节点样式/颜色定制

## Acceptance Criteria

- [ ] 工作视图第四项入口；文档列表新建/重命名/删除正常
- [ ] 大纲模式：Enter/Tab/Shift+Tab/删除（子树确认）全套正确；刷新持久化
- [ ] 切换流程图视图：同数据自动布局出图，层级与大纲一致；双击节点改文本回写树数据
- [ ] 切回大纲：改动无损；每文档记住上次模式
- [ ] 手编 markdown 文件（嵌套列表）→ 应用内刷新正确解析；手改 frontmatter 标题生效
- [ ] 同步：A 端新建流程图 → B 端同步出现；删除传播；notes/resources 同步回归不破
- [ ] `cargo test` 基线全绿+新增（树↔markdown 互转/CRUD/文件名过滤）、`tsc`/`build` 全绿
