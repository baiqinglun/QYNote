# 实施计划：待办功能

> 后端（B）待 diary 后端代理完工后派发（避免 lib.rs / manifest.rs 接线冲突与 cargo 锁竞争）；
> 前端（F）立即派发，对 design.md §2 契约实施（与 diary 同款「前端先行对契约」模式）。

## B 批：后端 todos 域 + sync（AC4–AC6）

- [ ] B1 `storage/library.rs`：`todos_dir` + 移动库迁移测试断言。
- [ ] B2 `todos/store.rs`：list/upsert/delete + 校验矩阵 + 原子写 + 损坏文件显式报错 + 排序，单元测试照 design §6。
- [ ] B3 `commands/todos.rs` 3 条薄锁命令 + `commands/mod.rs` + `lib.rs` 接线（ensure_dir warn-容错 + generate_handler!）。
- [ ] B4 `sync/manifest.rs` 三处（scan `todos/*.json` / validate `todos/` 前缀 / conflict → `todos/conflict-<uuid>.json`）+ 三件套测试。
- [ ] 验证：`cargo test` 全绿（PATH 先 export /c/Users/bql/.cargo/bin）。

## F 批：前端（AC1–AC3、AC2 颜色）

- [ ] F1 types.ts 镜像 + api.ts 3 方法。
- [ ] F2 lib/todoColors.ts（type→色/中文标签映射）+ 测试。
- [ ] F3 hooks/useTodos.ts + hooks/index.ts 导出。
- [ ] F4 Icons.tsx 待办图标；constants.ts WorkspaceSection 加 "todos"。
- [ ] F5 components/todo/TodoView.tsx（分组/彩色方块切型/勾选/行内新建/编辑对话框/删除确认）。
- [ ] F6 CalendarWidget 扩展 todosByDate 色块；NavigationRail「待办」入口 + CalendarWidget 数据传入；App.tsx lazy 分支。
- [ ] 验证：`npx tsc --noEmit` + `npm run test:frontend` 全绿。

## 收尾

- [ ] Q1 全量检查（trellis-check：cargo + tsc + 测试）。
- [ ] Q2 AC1–AC7 逐条核对 prd.md。
- [ ] S1 spec 更新（若单文件域有新经验补入 tauri-rust.md）。
- [ ] C1 提交（仅 todo 相关文件；工作区混有其他任务改动，严禁混入——提交范围先与用户确认）。
