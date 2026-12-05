# 标签管理：重命名与重名合并

## Goal

在**模板区**内新增标签管理（2026-12-02 用户需求）：TemplatesView 增加「模板 / 标签」内部页签，标签页提供全库标签列表（含使用计数）、**重命名**与**删除**。核心语义：**重命名目标与已有标签重名 → 自动合并为一个标签**——两标签的笔记统一挂到保留标签下（同时持有两标签的笔记只留一个）。

## Background

- `tags(id, name UNIQUE)` + `note_tags(note_id, tag_id, PK(note_id,tag_id), tag FK CASCADE)`：合并天然由 PK 去重（`UPDATE OR IGNORE` 跳过已同时持有两标签的行），删旧标签 CASCADE 清残余。
- `notes/service.rs::list_tags` 已有（按频次排序，无计数）；`normalize_tags` 为写入端归一先例。
- App 导航为 `activeSection` 区块制，`templates` 区渲染 `TemplatesView`（该视图内部目前无页签）。
- 前端 `useTags` 查询缓存键 `["tags"]` 已存在；笔记列表/详情缓存键 `["notes"]`/`["note", id]`。

## Decisions

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 入口 | TemplatesView 顶部内部页签「模板 / 标签」（不新增侧栏区块，极简） |
| D2 | 合并语义 | 重命名时目标名已存在 → 合并：`UPDATE OR IGNORE note_tags SET tag_id=新 WHERE tag_id=旧` → `DELETE FROM tags WHERE id=旧`（CASCADE）；同持两标签的笔记只留新标签；返回 `{merged, affectedNotes}`（affectedNotes = 原持有旧标签的笔记数，用于提示） |
| D3 | 重命名确认 | 前端保存前对已加载列表做存在性预检：重名 → 确认弹窗「将合并到《新名》，N 篇笔记受影响」；后端仍以实际执行结果为准 |
| D4 | 删除 | 删除标签 = 从全部笔记移除该标签（CASCADE）；确认弹窗展示计数；空标签（计数 0）可直接删 |
| D5 | 归一 | 重命名新名 trim；空名/超长拒绝（InvalidInput）；大小写敏感维持 `name UNIQUE` 现状（不引入大小写折叠） |
| D6 | 不做 | 标签颜色/分组管理、批量多选合并（非重名路径的手动合并）、模板编辑器内标签行为变更 |

## Requirements

### R1 后端（notes 域扩展 + 命令）
- `notes/service.rs`：`list_tags_with_count(conn) -> Vec<TagUsage { name, count }>`（频次降序、名称升序）；`rename_tag(conn, old, new) -> RenameTagOutcome { merged, affected_notes }`（事务：merge 分支 D2 / rename 分支 `UPDATE tags SET name`；old 不存在 → NotFound；new 空或与 old 同名 → InvalidInput）；`delete_tag(conn, name) -> affected_notes`（不存在 → NotFound）
- 命令：`list_tags_with_count` / `rename_tag` / `delete_tag`（async 线程池、短持锁，参照 `list_tags` 命令写法）+ lib.rs 注册
- 单测（tempdir + 既有 notes service 测试基建）：list 计数排序；rename 普通路径（note_tags 不变仅名换）；**merge 路径（含同持两标签的笔记去重）**；rename NotFound/InvalidInput；delete（含 CASCADE 后 note_tags 清空、计数返回）

### R2 前端
- `types.ts`：`TagUsage` / `RenameTagOutcome`；`api.ts` 三方法；hooks（`useTagsWithCount` / `useRenameTag` / `useDeleteTag`，成功后失效 `["tags"]` `["tags-with-count"]` `["notes"]` 与当前打开笔记 `["note", id]` 缓存——重命名会改变已打开笔记的标签区）
- TemplatesView：顶部页签（模板/标签），标签面板：计数徽标列表（频次降序）、行内重命名（Esc 取消/回车保存）、删除确认（含计数）、合并确认弹窗（D3）、操作结果 notice（复用现有提示通道或就地反馈，选最小改动）

## Acceptance Criteria
- [ ] 标签页列出全库标签与计数，排序正确
- [ ] 重命名到新名：全库该标签更名，笔记标签区同步显示新名（含已打开笔记）
- [ ] **重命名到已有名：确认后合并——原两标签的并集笔记都只挂新标签，同持笔记无重复标签，旧标签消失**
- [ ] 删除标签：确认后从全部笔记移除；计数 0 标签可直接删
- [ ] `cargo test` 新增全绿基线全绿；`npx tsc --noEmit`、`npm run build` 全绿
