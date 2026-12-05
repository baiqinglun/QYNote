# CodeMirror 6 实时编辑器（一期行为对齐 + 二期实时渲染）

## Goal

采用**路线 A（Obsidian live preview）**把笔记编辑器从纯 `textarea` 升级为 CodeMirror 6：

- **一期（行为对齐）**：CM6 替换 textarea，全部既有行为无感迁移——用户感觉不到内核换了；
- **二期（实时渲染）**：装饰器层实现 Typora 观感——标题/粗斜体/行内代码/链接实时样式、图片内嵌显示、非当前行隐藏语法标记。

自定义语法（`resource://` 图、`|尺寸`、图页嵌入、noteLink、高亮、表格）与防抖保存协议**全部保留**。2026-12-01 用户确认选型。

## Background

- 现编辑器：`NoteEditor.tsx` 持有 textarea（受控）+ `lib/markdown.ts` 自定义解析器 + `MarkdownPreview` 分栏预览（滚动同步）。
- textarea 方案的既有能力清单（一期必须逐项对齐）：防抖保存（onChange→setContent）、列表 toggle/回车续写（`lib/listEdit.ts` 纯函数 + execCommand 回写）、latex 补全（onKeyDown 分支 + isComposing 保护）、图片粘贴管线（粘贴→入库→按 pasteImageMode 上传/保留，PicGo 任务）、`insertSignal` 插入信号（nonce 防重）、选中文字操作、分栏滚动同步。
- 选 A 不选 ProseMirror 系真 WYSIWYG / Vditor IR 的理由：自定义语法扩展成本与 round-trip 风险（B）、定制度（C）——见对话记录。CM6 中文 IME 有 Obsidian 大规模验证。
- **次序约束：一期实现排 `12-01-picgo-image-hosting` Step3–5 完成之后**（同改 NoteEditor.tsx）。

## Decisions

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 内核 | CodeMirror 6 官方包：`@codemirror/state` `@codemirror/view` `@codemirror/commands` `@codemirror/language` `@codemirror/lang-markdown`（精确锁版本，参照 pdfjs-dist 先例）；**不引 React 包装库**（@uiw/react-codemirror 不用），手写薄封装组件 |
| D2 | 文档模型 | 一期仍是**纯 markdown 文本**（CM6 Text doc），不用结构化节点——与保存协议/解析器零冲突；装饰只改观感不改文档 |
| D3 | 回写与撤销 | 全部修改经 `dispatch({changes, selection})` 单事务完成；CM6 原生 history 取代 execCommand 方案（Ctrl+Z/Y 逐步撤销） |
| D4 | 一期范围 | 无任何新观感——样式用 EditorView.theme 对齐现有 textarea（字号/行高/边框/配色令牌），避免一期混入视觉变化 |
| D5 | 二期核心 | ① markdown 语法行内样式（标题分级/粗斜体/行内码/链接/高亮）② 图片内嵌 widget（`resource://` 经现有预览通道解析、外链直连；懒加载；失败占位）③ **非当前行隐藏语法标记**（光标所在行恢复源码）——这是 Typora 观感的关键，默认开启 |
| D6 | 不做 | 结构化节点/源码-富文本双模式切换、任务列表 checkbox 交互（PRD v1 延续不做）、协作/多光标、移动端虚拟键盘特调 |
| D7 | 模式简化（2026-12-02 用户确认） | 界面只保留**「编辑 ↔ 预览」**两种模式切换，**移除分栏**；编辑态本身即实时预览（二期装饰承载），分栏专属的滚动同步/进度 seek UI 一并移除 |
| D8 | 三期写入体验（2026-12-02 用户要求） | 列表 Tab/Shift-Tab 缩进；表格行回车续写骨架 + 空行退出 + 工具栏插入表格；图片拖放入库/上传管线；公式（inline `$…$` / block `$$…$$`）补全覆盖与 live 展示；live 预览语法展示打磨（列表标记/数学/引用块/分隔线）；`==高亮==` 为 stretch（lang-markdown 扩展可行则做，否则降级记录） |

## Requirements — 一期（行为对齐）

- R1 封装组件 `src/components/editor/CmEditor.tsx`：props 对齐受控语义——`value`/`onChange(text)`/`onSelectionChange`（如需）；外部 value 变化 diff 后 dispatch（防光标跳动的受控模式）；内部编辑经 updateListener 上抛；提供命令句柄（getSelection/insertAtCursor/replaceRange/setSelection）。
- R2 NoteEditor 接入：textarea 替换为 CmEditor；以下全部对齐——
  - 防抖保存路径不变（onChange → 既有 setContent 逻辑）；
  - 列表工具：`lib/listEdit.ts` 纯函数复用，封装为 CM6 command（取 doc+selection → 纯函数 → 单 dispatch 回写+恢复选区；Ctrl+Z 走原生 history）；
  - 回车续写：keymap 处理（Enter，排除修饰键与 IME composing）；
  - latex 补全：现有 onKeyDown 分支迁到 CM6 keymap/dom 事件（行为逐字对齐，补全 UI 如为 React 层则保留原实现与挂载方式）；
  - 图片粘贴：`EditorView.domEventHandlers({ paste })` 承接现有管线（识别→入库→按模式上传替换）；
  - `insertSignal`：effect 监听 → 在 CM6 当前选区处插入（事务语义）+ nonce 回执不变；
  - 分栏滚动同步：改挂 CM6 scrollDOM，逻辑不变。
- R3 IME：中文输入法组合（composing）期间不触发任何改写类 command；人工真机验证。
- R4 性能：万字符级文档输入无卡顿（CM6 增量渲染天然满足，验收抽查）。

## Requirements — 二期（实时渲染装饰）

- R5 行内语法样式：标题（H1–H4 分级字号/字重）、粗体/斜体/删除线/高亮、行内代码（底色等宽）、链接（resourceLink/noteLink 语义色）——基于 `lang-markdown` 语法树 + `@lezer/highlight` highlighter（含 QYNote 自定义扩展语法的高亮映射）。
- R6 图片内嵌：`![…](resource://<id>|或#page…)` 与外链在编辑态渲染为真实图片 widget（高度受 `|尺寸` 语法约束；懒加载；加载失败占位框+alt）；widget 内不加载多余预览数据（复用现有解析函数与缓存）。
- R7 非当前行隐藏语法标记：光标所在行的 `**` `` ` `` `![` `]()` 等标记可见（可编辑源码），其余行隐藏标记只留内容；选区覆盖/多光标范围行恢复可见；装饰随选区增量更新。
- R8 代码块/表格在编辑态保持等宽样式与语法着色（不要求渲染成假表格，保持源码形态+着色即可）。

## Acceptance Criteria — 一期

- [ ] 既有行为回归清单逐条通过：保存（含防抖与版本冲突 UI）、列表 toggle/续写（含空项退出/缩进保留）、latex 补全、图片粘贴两模式、insertSignal 插入（含表格笔记排除）、选中操作、分栏滚动同步、标题框/标签不受影响
- [ ] 中文 IME 组合输入正常、组合中回车不被拦截
- [ ] Ctrl+Z / Ctrl+Y（或 Ctrl+Shift+Z）原生历史逐步撤销/重做
- [ ] `npx tsc --noEmit`、`npm run build` 全绿；主 chunk 体积增量报告（CM6 预期 +100~200KB 量级，允许）

## Acceptance Criteria — 二期

- [ ] 编辑态直接看到标题分级样式/粗斜体/行内代码/链接配色；不改变保存的 markdown 文本
- [ ] 图片在编辑态内嵌显示，`|尺寸` 生效，失败显示占位
- [ ] 非当前行语法标记隐藏、光标行恢复源码；移动光标实时切换
- [ ] round-trip：打开笔记→不编辑→切换预览→无内容 diff（装饰不改文档的回归保障）
- [ ] 万字符文档滚动/输入流畅；`tsc`/`build` 全绿

## Requirements — 三期（模式简化 + 写入体验，2026-12-02）

- R9 模式简化：`EditorMode` 收敛为 `"edit" | "preview"`；分栏分支/滚动同步/seek 进度 UI/`ColumnsIcon` 相关全部移除；模式切换 UI 变两态；`insertSignal` 预览暂存切回逻辑保留
- R10 列表缩进：Tab/Shift-Tab 对列表行缩进（2 空格）/反缩进（含多行选区）；非列表行 Tab 行为安全（不吞焦点）
- R11 表格写入：表格行内回车 → 自动补下一行 `|  |…` 骨架（列数对齐）；全空行回车 → 移除该行退出表格；工具栏「插入表格」按钮（表头+分隔+空行模板）
- R12 图片拖放：编辑器拖入图片文件 → 复用粘贴管线（入库 + pasteImageMode 上传/保留）；非图片拖放不接管
- R13 公式写入：latex 补全确认覆盖 inline `$…$` 与 block `$$…$$` 两种上下文；live 预览对数学 span 给予视觉区分（inline chip / block 底色）
- R14 语法展示打磨：列表标记（bullet/序号着色、悬挂缩进观感）、引用块、分隔线的 live 样式；`==高亮==` stretch 项

## 人工验收（每期结束各跑一遍）

一期：按 AC 清单在 `npm run tauri dev` 真机逐项点验（重点 IME 与粘贴）。
二期：打开含图/含表格/含代码块的笔记目验观感；中文 IME 下编辑粗斜体行验证标记隐藏/恢复不抖动。
三期：模式切换只剩编辑/预览；Tab 缩进列表、表格回车续骨架/空行退出、插入表格、拖图入库、公式补全两上下文；分栏移除后无残留死代码。
