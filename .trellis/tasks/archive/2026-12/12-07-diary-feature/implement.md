# 实施计划：日记功能

> 按序执行；每步末尾有验证命令。后端（B）与前端（F）两批，B 先行（F 依赖命令契约）。
> 所有命令在仓库根 `D:\Github\QYNote` 执行；cargo 需 `export PATH="/c/Users/bql/.cargo/bin:$PATH"`。

## B 批：后端 diary 域 + sync（对应 AC5/AC6 + AC3 存储侧）

- [ ] B1 `storage/library.rs`：`LibraryPaths` 加 `diary_dir`；补移动库迁移测试断言。
- [ ] B2 `diary/store.rs`（+ model 类型）：条目 CRUD、模板 CRUD、日期校验、原子写，全部单元测试（design §6 store 清单）。镜像 `flowcharts/store.rs` 结构与测试风格。
- [ ] B3 `commands/diary.rs` 8 条薄锁转发命令 + `commands/mod.rs`、`lib.rs`（mod、setup `ensure_dir` warn-容错、`generate_handler!` 追加）。
- [ ] B4 `sync/manifest.rs` 三处（scan/validate/conflict）+ 三个 diary 测试 + 扩展现有拒绝测试。
- [ ] 验证：`cargo test`（src-tauri）全绿；`cargo check` 无警告级新增。
- [ ] 回滚点：B 批独立可 revert，不影响前端。

## F 批：前端（对应 AC1–AC4、AC8）

- [ ] F1 `lib/types.ts` Diary* 类型镜像；`lib/api.ts` 8 个方法（唯一 invoke 站点）。
- [ ] F2 `lib/diaryTemplate.ts` + `lib/diaryTemplate.test.ts`（占位符替换）。
- [ ] F3 `hooks/useDiary.ts`（query keys + 5 个 mutation）+ `hooks/index.ts` 导出。
- [ ] F4 `Icons.tsx` 加 DiaryIcon/CalendarIcon；`lib/constants.ts` WorkspaceSection 加 `"diary"`。
- [ ] F5 `components/diary/CalendarWidget.tsx`（月网格/标记点/今日/翻月/折叠记忆）。
- [ ] F6 `components/diary/DiaryView.tsx`（日期导航 + CmEditor/MarkdownPreview + 防抖自动保存 + 模板选择条 + 模板管理弹层）。
- [ ] F7 `NavigationRail.tsx`（日记导航项 + CalendarWidget 挂底部固定区）；`App.tsx`（lazy 分支、diaryFocusDate state、回调接线）。
- [ ] 验证：`npm run typecheck`、`npm run lint`、`npx vitest run src/lib/diaryTemplate.test.ts`（以 package.json 实际脚本为准）。
- [ ] 回滚点：F 批独立可 revert。

## 收尾（Phase 2.2 → 3）

- [ ] Q1 全量检查：`cargo test` + typecheck + lint + vitest 全绿（最后一轮全范围）。
- [ ] Q2 人工验收映射：AC1–AC8 逐条核对并勾选 prd.md。
- [ ] S1 spec 更新：若 file-based domain 场景有新经验（如 templates 子目录冲突副本规则），补进 `.trellis/spec/backend/tauri-rust.md`。
- [ ] C1 提交：**只暂存 diary 相关文件**（新文件 + 改动文件清单见 git status 过滤 `diary|Diary|constants|App|NavigationRail|Icons|types|api|hooks|manifest|library|mod.rs|lib.rs`——注意工作区有 12-06-web-resource 任务的未提交改动，严禁混入）；提交信息遵循 git-conventions（`feat: 日记功能——独立日记域、自定义模板与左下角日历`）。
