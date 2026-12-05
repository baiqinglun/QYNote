# implement.md — 流程图工具执行清单

> **次序约束**：后端等 settings-sync Step A（lib.rs）；前端排 types/api/hooks 冲突链尾（白板→模板→本任务）。同步 scan 扩展与 note-templates 的 templates 扩展同点，先到先改、后到追加。

## Step 1 后端：flowcharts 域（等 Step A 后）

- [ ] `storage/library.rs`：`flowcharts_dir` + 惰性创建
- [ ] `src-tauri/src/flowcharts/`：parseOutline/serializeOutline 纯函数（round-trip 单测）、CRUD（list/get/save/delete/rename）、文件名过滤
- [ ] `commands/flowcharts.rs` 五命令 + lib.rs 注册
- [ ] `sync/manifest.rs`：scan 加 `flowcharts/*.md`（若 templates 已加则追加一行；reconcile 对 meta=None 一律跳过——确认该逻辑已覆盖）

验证：`cargo test` && `cargo build`

## Step 2 前端：双模式视图

- [ ] types.ts/api.ts：FlowchartDoc/OutlineNode + 五命令封装
- [ ] `hooks/useFlowcharts.ts`：文档列表、当前文档树 state、防抖保存+flush、模式偏好持久化
- [ ] `outline/OutlineEditor.tsx`：树编辑（Enter/Tab/Shift+Tab/方向键/删除子树确认/折叠展开/行内编辑）
- [ ] `outline/OutlineToMermaid.ts`：树→graph TD（转义/映射表/200 节点保护）+ 单测
- [ ] `FlowchartView.tsx`：文档侧栏 + 双态分段（复用 mermaid 渲染 + 双击节点轻输入框回写）+ WorkspaceSection/NavigationRail/App.tsx 路由集成
- [ ] 极简图标钮规范；`hooks/index.ts` 导出

验证：`npx tsc --noEmit` && `npm run build`

## Step 3 全量检查

- [ ] `cargo test` + `tsc` + `build` 全绿
- [ ] PRD 验收清单逐条手动验证（双设备同步流程图文档）
- [ ] trellis-check → 提交

## 手动验收脚本

1. 新建流程图文档 → 大纲模式录入三层树（Enter/Tab）→ 切流程图 → 层级与大纲一致
2. 流程图双击节点改文本 → 切回大纲该节点已改；重启后数据与模式偏好还原
3. 手改 md 文件（缩进 4 空格/Tab 混用）→ 刷新解析正确
4. 同步双设备传播；notes/resources 回归
