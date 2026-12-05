# design.md — CodeMirror 6 实时编辑器

## 1. 架构总览

```
NoteEditor（容器：标题/标签/保存协议/insertSignal/pasteImageMode）
 └─ CmEditor（薄封装，替换 textarea）
     ├─ EditorView + state（纯 markdown Text doc，D2）
     ├─ updateListener → onChange → 既有防抖保存
     ├─ keymap：Enter 列表续写 / latex 补全 / 修饰键放行
     ├─ domEventHandlers：paste（图片管线）
     ├─ commands：列表 toggle（listEdit.ts 复用）/ insertSnippetAtCursor 语义
     ├─ 一期：EditorView.theme 对齐现有 textarea 观感（D4）
     └─ 二期：highlighter（语法样式）+ ViewPlugin 装饰（图片 widget、非当前行隐藏标记）
```

## 2. 模块划分

| 位置 | 内容 |
|---|---|
| `src/components/editor/CmEditor.tsx` | 薄封装：props `{ value, onChange, onSelectionChange?, commandsRef? }`；受控 diff dispatch；对外暴露 `{ getSelection, insertAtCursor, replaceSelection, setSelection, focus }` 命令句柄（NoteEditor 的 insertSignal/选中操作经句柄调用） |
| `src/components/editor/cmTheme.ts` | 一期 `EditorView.theme`：对齐现有 textarea 的字号/行高/内边距/配色令牌（Tailwind 变量以 CSS 变量方式引用或对齐 css-design 令牌）；二期追加 highlight 样式 |
| `src/components/editor/cmListCommands.ts` | `toggleListCommand(kind)` / `enterContinuation(view)`：取 `state.doc.toString()+selection` → 复用 `lib/listEdit.ts` → 单 dispatch `{changes, selection}`（原子、入原生 history） |
| `src/components/editor/cmPaste.ts` | `pasteHandler(event, view)`：承接图片粘贴管线（回调注入 NoteEditor 的入库/上传逻辑，保持管线逻辑留在 NoteEditor 侧） |
| 二期 `src/components/editor/cmDecorations.ts` | ① highlighter：`lang-markdown` 语法树 → `@lezer/highlight` 样式映射（含自定义扩展：高亮 `==`、`|尺寸` 图等）② `imageWidget`（WidgetType，img 渲染 + 预览解析复用）③ `livePreviewPlugin`（ViewPlugin：非当前行隐藏标记装饰，selection 变更增量重建） |
| `src/components/NoteEditor.tsx` | textarea 换 CmEditor；insertSignal/latex 补全/粘贴/滚动同步逐项迁移；保存协议不动 |

## 3. 关键设计

### 3.1 受控模式与保存（一期）
- 内部真相在 CM6 doc；`onChange` 上抛走既有防抖保存。外部 value 变化（冲突回读/恢复/程序化 setContent）与内部 doc diff：不同 → `dispatch({changes: {from:0, to:doc.length, insert: value}})` 并保持光标相对位置（首选策略：diff 起点定位，实现可从简单的整体替换+光标 clamp 开始，冲突场景用户会重新定位）。
- **insertSignal**：nonce effect → `insertAtCursor(text)`（事务插入，选区移到插入文本尾部，语义对齐 textarea 版）；容器 consumed 回执机制原样复用。

### 3.2 列表与撤销（一期，D3）
- `listEdit.ts` 纯函数输入输出是 (text, selStart, selEnd)——与 CM6 的 (doc string, selection ranges) 天然对接（v1 只处理主选区，多选区循环亦可）。
- 全部回写单事务 → CM6 history 自动成一步撤销；execCommand 兜底逻辑删除（textarea 版的取舍不再存在）。
- Enter 续写：keymap `Enter` handler 返回 true 表示已处理（preventDefault 语义）；`event.isComposing` / 修饰键检查与现有逻辑对齐；latex 补全激活时优先级保持现状（补全先吃 Enter）。

### 3.3 粘贴（一期）
- `EditorView.domEventHandlers({ paste })`：识别剪贴板图片 → 调 NoteEditor 注入的 `onImagePaste(file)` → NoteEditor 走既有入库/上传管线；未识别图片返回 false 放行默认文本粘贴。
- CM6 的粘贴默认经 input 规则处理纯文本——现有「文本粘贴行为不变」由放行保证。

### 3.4 滚动同步（一期）
- 现有分栏同步基于 textarea scrollTop；改为读/写 `view.scrollDOM`。同步算法（比例映射）不动。

### 3.5 二期装饰
- **行内样式**：`lang-markdown` parser 覆盖标准 markdown；QYNote 扩展（`==高亮==`、图片 `|尺寸`、resource 链接）若 parser 不识别，先按通用 inline 处理（样式降级可接受），二期不强行为扩展语法造 parser——记录为已知限制。
- **图片 widget**：`WidgetType.toDOM` 建 `<img>`；`resource://` 解析复用现有 markdown.ts 的资源解析 + 预览缓存（模块级 Map，同 FigurePage 机制）；`|400` → width 约束；`eq` 方法避免无谓重建；懒加载（`loading="lazy"` + 视口外不请求）。
- **非当前行隐藏标记**：ViewPlugin 维护 Decoration 集——遍历 visible ranges 内的粗体/斜体/行内码/图片标记节点，非光标行（`state.selection.main.head` 所在行之外）replace decoration 隐藏标记字符；选区/光标变更 → `mapEffect` 增量重建；图片 widget 例外：标记隐藏但 widget 保留显示。
- **性能**：装饰仅处理可视区（viewport），万字符文档无压力；`computed` 缓存 syntaxTree 读取。

## 4. 次序与回滚

- 一期排 PicGo Step3–5 完成之后；一期验收通过才进二期（PRD 门槛）。
- 回滚：CmEditor 换回 textarea 的 diff 集中在 NoteEditor 一处；一期不引入视觉变化，回滚无感。

## 5. 测试策略

- 纯函数复用（listEdit）已有 41 断言覆盖；新增「受控 diff dispatch」「命令句柄」为集成层，人工验收。
- 每期：`npx tsc --noEmit` + `npm run build` + chunk 体积报告；真机 IME/粘贴/撤销逐项点验（AC 清单）。
- 二期 round-trip 保障：装饰只读不改文档 + AC「打开→切换预览→无 diff」人工验证。
