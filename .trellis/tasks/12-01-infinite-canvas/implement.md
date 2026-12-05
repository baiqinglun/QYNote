# implement.md — 无限画布执行清单

> 前置条件：ai-memory 任务已完成收尾（文件冲突：`lib.rs`、`commands/mod.rs`）。
> 每步可编译可测试；回滚点 = 每步 git checkout 对应文件。

## Step 1 后端：迁移与领域服务

- [ ] `storage/schema.rs`：迁移 v6 `canvas_items` 表（见 design.md §3，含部分唯一索引）
- [ ] 新建 `src-tauri/src/canvas/mod.rs` + `canvas/service.rs`：
  - `CanvasItem` 模型（serde camelCase，含 join 出的 excerpt/tags/kind/noteExists）
  - `get_items` / `create_item`（校验 note_id 存在且未占用、组 title 默认）/ `upsert_items`（事务批量）/ `delete_items`（组→成员 parent 置 NULL）
  - 笔记删除联动：`notes::service::delete_note` 成功路径上调用 `canvas::service::mark_stale(conn, note_id, title)`（快照 stale_title、note_id 置 NULL）——注意这会碰 notes/service.rs，需与 ai-memory 的挂接改动协调合并
  - 组嵌套校验：parent_group_id 必须指向 item_type='group' 且该组自身 parent 为 NULL
  - 单测：CRUD、唯一冲突、组删除、失效快照、嵌套拒绝
- [ ] `storage/db.rs`：迁移清单登记 v6

验证：`cargo test`

## Step 2 后端：命令层

- [ ] 新建 `src-tauri/src/commands/canvas.rs`：`canvas_get` / `canvas_create_item` / `canvas_upsert_items` / `canvas_delete_items` 薄封装
- [ ] `commands/mod.rs` + `lib.rs` 注册（若 ai-memory 已改动这两处，在其基础上追加）

验证：`cargo test`

## Step 3 前端：画布核心

- [ ] `src/lib/types.ts`：`CanvasItem` 等类型（与后端 serde 对齐）
- [ ] `src/lib/api.ts`：四个命令封装
- [ ] 新建 `src/hooks/useCanvas.ts`：加载、本地副本、选中集、防抖 800ms 批量保存、卸载 flush
- [ ] 新建 `src/components/CanvasView.tsx`：视口容器（translate+scale）、滚轮以指针为中心缩放（10%–300%）、空白拖拽平移、Ctrl+拖拽框选、命中测试、「回到内容」适配包围盒
- [ ] 新建 `src/components/CanvasNoteCard.tsx`（标题+excerpt+标签、类型着色、失效灰显态、<0.5 缩放降级标题胶囊）与 `src/components/CanvasGroupBox.tsx`（组框、标题改名、颜色、拖动带成员）
- [ ] 视口数学抽纯函数（缩放反解/包围盒适配/螺旋空闲位探测）便于测试

验证：`npx tsc --noEmit`

## Step 4 前端：集成入口

- [ ] `src/lib/constants.ts`：`WorkspaceSection` 加 `"canvas"`；`NavigationRail.tsx` 工作视图加「画布」项（新图标，参照 Icons.tsx 现有风格）
- [ ] `App.tsx`：section 路由渲染 CanvasView；切换 section 时 flush
- [ ] `GridNoteCard.tsx` 上下文菜单「添加到画布」/已存在置灰
- [ ] 画布工具条：「从库中添加」搜索弹层（复用 useNotes 数据）、「清理失效项」

验证：`npm run build`

## Step 5 全量检查与收尾

- [ ] `cargo test` + `tsc --noEmit` + `npm run build` 全绿
- [ ] PRD 验收清单逐条手动验证
- [ ] trellis-check 质量检查 → spec 更新 → 提交

## 手动验收脚本

1. 三视图切换互不干扰；导航计数正确
2. 网格卡片「添加到画布」→ 画布出现引用项；在编辑器改标题 → 画布项同步
3. 滚轮缩放指针居中；空白拖拽平移；Ctrl+拖拽框选多选；多选整体拖动；重启应用布局还原
4. 右键建组 → 拖卡片进/出组 → 成员关系正确持久化；拖组框成员随动；组框拖入另一组框被拒绝；解组/删除组/改名/换色
5. 删除一条已在画布的笔记 → 画布项灰显失效 → 清理失效项移除；从画布移除卡片 → 笔记仍在
6. 「从库中添加」搜索放置；「回到内容」适配
