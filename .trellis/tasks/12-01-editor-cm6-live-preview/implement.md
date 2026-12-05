# implement.md — CM6 实时编辑器执行清单

> **次序约束**：一期排 `12-01-picgo-image-hosting` Step3–5 完成之后（同改 NoteEditor.tsx）。
> **期门槛**：一期 AC 全过 → 才派发二期。

## 一期：textarea → CM6 行为对齐

- [ ] 依赖：`npm install @codemirror/state @codemirror/view @codemirror/commands @codemirror/language @codemirror/lang-markdown`（精确锁版本）
- [ ] `src/components/editor/CmEditor.tsx`：薄封装（受控 diff dispatch、命令句柄、theme 对齐 textarea 观感）
- [ ] `cmListCommands.ts`：toggle/Enter 续写接 `lib/listEdit.ts` → 单事务回写
- [ ] NoteEditor 接入：防抖保存、latex 补全、图片粘贴（domEventHandlers → 既有管线）、insertSignal、分栏滚动同步逐项迁移
- [ ] 删除 textarea 版专属实现（execCommand 回写、textarea onKeyDown 列表分支等），确认无死代码

验证：`npx tsc --noEmit` && `npm run build`（报告 chunk 增量）

一期人工验收（AC 全清单）：保存/列表/latex/粘贴两模式/插入信号/滚动同步/IME/Ctrl+Z

## 二期：实时渲染装饰

- [ ] highlighter：`@lezer/highlight` 样式映射（标题分级/粗斜/行内码/链接/删除线/高亮），`cmTheme.ts` 扩展
- [ ] 图片内嵌 widget（resource:// 复用现有解析缓存；`|尺寸`；懒加载；失败占位）
- [ ] 非当前行隐藏标记 ViewPlugin（光标行恢复源码、增量重建、图片 widget 例外保留）
- [ ] 代码块/表格等宽+着色（源码形态）
- [ ] round-trip 回归：装饰不改文档（打开→切预览无 diff）

验证：`npx tsc --noEmit` && `npm run build`；万字符文档人工性能抽查

二期人工验收：含图/表格/代码块笔记目验观感；IME 编辑粗斜体行验证标记隐藏/恢复

## 全量检查（任务收尾）

- [ ] `cargo test` + `npx tsc --noEmit` + `npm run build` 全绿
- [ ] trellis-check → 提交

## 三期：模式简化 + 写入体验（2026-12-02）

- [ ] `EditorMode` 收敛为 `edit | preview`：移除分栏分支/滚动同步/seek UI/ColumnsIcon（types.ts/NoteEditor.tsx/App.tsx）
- [ ] 列表 Tab/Shift-Tab 缩进（listEdit.ts 纯函数 + keymap，多行选区）
- [ ] 表格行回车续骨架/空行退出 + 工具栏「插入表格」
- [ ] 图片拖放 → 粘贴管线复用（CmEditor drop handler → onPasteImage 同源）
- [ ] 公式：补全覆盖 inline/block 确认 + live 数学 span 展示（正则装饰，同线配对防误伤）
- [ ] 语法展示打磨：列表标记/引用块/分隔线；`==高亮==` stretch
- [ ] 验证：tsc + build + node 断言（缩进/表格续写/数学装饰）；无分栏死代码 grep
