# implement.md — 笔记模板执行清单

> **次序约束**：Step 1/3（后端+同步扩展）等 settings-sync Step A 收工；Step 2（前端）等 canvas-whiteboard Step 2 收工（types/api/hooks 冲突）。Step 1 与 Step 3 可合并为一次派发。

## Step 1 后端：模板域

- [ ] `storage/library.rs`：`LibraryPaths.templates_dir` + 库打开惰性建目录
- [ ] 新建 `src-tauri/src/templates/`：frontmatter 解析纯函数（单测：完整/缺字段/坏格式）、文件名安全过滤、CRUD（list 排序 / upsert 改名+去重后缀 / delete）
- [ ] `commands/templates.rs` 三命令 + `lib.rs` 注册（追加式）

验证：`cargo test` && `cargo build`

## Step 2 前端：入口与对话框

- [ ] `types.ts`/`api.ts`：NoteTemplate 等类型 + 三命令封装
- [ ] `hooks/useTemplates.ts` + `hooks/index.ts` 导出
- [ ] `TemplatePickerDialog.tsx`：选择态（列表/预览/标题输入/使用）+ 管理态（新建/行内重命名/删除 ConfirmDialog）+ 空态
- [ ] 三入口：RailMenu「+」→「从模板新建…」（从模板创建后 openNote 打开新笔记）；GridNoteCard 右键「存为模板」；NoteEditor 工具条「存为模板」图标钮
- [ ] 极简规范：全部图标钮 title+aria-label

验证：`npx tsc --noEmit` && `npm run build`

## Step 3 同步扩展（等 Step A 后，可与 Step 1 同批）

- [ ] `sync/manifest.rs`：scan_local 纳入 `templates/*.md`（meta=None）；reconcile 对 templates 路径跳过 db 对账；单测补断言（挂假 S3 全流程测试）
- [ ] 回归：notes/resources 同步既有测试不破

验证：`cargo test`

## Step 4 全量检查

- [ ] `cargo test` + `tsc` + `build` 全绿
- [ ] PRD 验收清单逐条手动验证（含双设备模板同步）
- [ ] trellis-check → 提交

## 手动验收脚本

1. 手写一个模板文件放进 templates/ → 对话框可见、预览正确
2. 「+」→ 从模板新建 → 标题「测试1」→ 创建打开，正文/标签核对；库中记录含 ai-memory changelog 事件
3. 编辑器「存为模板」→ 名称冲突自动 -2；网格卡片右键存为模板
4. 手改模板 frontmatter 标签 → 刷新生效；重命名/删除/空态新建
5. 同步后模拟设备 B：模板出现/删除传播；notes/resources 同步回归
