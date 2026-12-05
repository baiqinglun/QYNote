# 编辑器列表工具：选中行转列表与回车续写

## Goal

NoteEditor **源编辑模式**新增「无序列表」「有序列表」两个按钮：选中文字（或光标所在行）一键把**所有行**变为列表；在列表行内**回车自动续接标识**（无序 `- `，有序 `1. `→`2. ` 递增）；空列表项回车退出列表。标准 markdown 编辑器行为（Typora/VSCode 语义）。

## Background

- NoteEditor 为原生 textarea，目前无任何 markdown 格式工具栏；本任务同时补齐最小格式入口（两个按钮）。
- 列表变换与续写都是纯文本操作，抽纯函数实现；textarea 的撤销（Ctrl+Z）体验必须保持（优先 `document.execCommand('insertText')` 路径保撤销栈，webview Chromium 支持）。
- **实现排 `12-01-picgo-image-hosting` 实现完成之后**（同改 NoteEditor.tsx；链：截图 → PicGo → 本任务）。

## Decisions（推荐默认，2026-12-01 未另行确认）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 按钮位置 | 编辑区新增轻量按钮行（textarea 上方或标题行内，跟随现有布局，极简规范）：两个图标按钮（无序列表/有序列表），title + aria-label，**仅编辑模式显示**（预览模式无意义） |
| D2 | 按钮行为（toggle） | 选中范围自动扩展到整行；所有命中行**已是**该类列表 → 移除标识；否则 → 添加。无序统一 `- `；有序按行序 `1. ` `2. ` 递增。空行跳过（不加也不移除）；保留行首既有缩进。无选中（纯光标）→ 只处理光标所在行 |
| D3 | 回车续写 | textarea `onKeyDown` 拦截 Enter：当前光标所在行匹配 无序 `-`/`*`/`+` 或 有序 `数字.` → 自动补标识（无序沿用该行符号；有序 = 当前数字+1）；**行中回车** → 剩余文本随换行带走新标识；**空项回车**（光标前只有标识无内容）→ 移除标识只换行（退出列表）；非列表行 Enter 默认行为不变 |
| D4 | 范围 | v1 不做嵌套/Tab 缩进、不做任务列表 `- [ ]`、不做 markdown 语法高亮 |

## Requirements

- R1 纯函数层（建议 `src/lib/listEdit.ts`，无 DOM 依赖）：
  - `toggleList(text, selStart, selEnd, kind: "unordered" | "ordered") -> { text, selStart, selEnd }`
  - `listContinuation(text, caret) -> { text, caret } | null`（null = 非列表行，走默认 Enter）
- R2 NoteEditor 集成：按钮/回车调用纯函数后回写 textarea 并恢复光标/选区；`preventDefault` 仅在命中续写或退列表时；**Ctrl+Z 撤销可用**（execCommand 优先，直接 setState 为兜底并说明取舍）。
- R3 与既有保存机制兼容（走既有内容更新/防抖保存路径），与后续 PicGo 工具栏按钮、截图插入信号不冲突。

## Acceptance Criteria

- [ ] 选中多行点无序按钮 → 每非空行加 `- `；再点 → 全部移除
- [ ] 选中多行点有序按钮 → `1. ` `2. ` 递增；再点 → 全部移除
- [ ] 无序列表行行尾回车 → 新行自动 `- `；有序行回车 → 数字自动 +1
- [ ] 空列表项回车 → 标识移除（退出列表）
- [ ] 非列表行回车行为不变；列表操作与续写后 Ctrl+Z 正常撤销
- [ ] `npx tsc --noEmit`、`npm run build` 全绿
