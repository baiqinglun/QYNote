# 技术设计：待办功能（四象限类型 + 日期关联）

## 0. 架构决策

- **单文件域** `todos/todos.json`：待办是高频小项 CRUD，逐条文件（diary 式）会产生海量小文件；单 JSON 自包含、原子写一次落盘，sync 以单文件粒度进行（桌面单用户，无并发合并需求）。
- 与 diary 同属纯文件域先例（flowcharts 场景），**零 DB 迁移**；完整接 sync 三处。
- 颜色属前端展示层：Rust/JSON 只存 type 枚举，色彩映射在前端 token 层（红/蓝/黄/灰，暗色适配）。

## 1. 数据格式

`todos/todos.json`（UTF-8，无 BOM）：
```json
[
  { "id": "<uuid>", "title": "写周报", "done": false,
    "type": "important-urgent", "date": "2026-12-08",
    "createdAt": 1765000000000, "updatedAt": 1765000000000 }
]
```
type 枚举（serde 小写 kebab-case 字符串）：`important-urgent` | `important-not-urgent` | `urgent-not-important` | `normal`。date 为 `YYYY-MM-DD` 字符串或 null。

## 2. 后端（src-tauri）

### 2.1 目录/文件 — `storage/library.rs`
`LibraryPaths` 加 `todos_dir`（`<root>/todos`）+ 移动库迁移测试补断言；`lib.rs` setup 惰性 `ensure_dir`（warn-容错）。

### 2.2 域模块 — `todos/store.rs`（镜像 diary/store.rs 的原子写基建）
```rust
pub fn list(dir: &Path) -> AppResult<Vec<TodoItem>>   // 缺文件 → []；存在但解析失败 → AppError::Storage（防静默清库）；按 date asc（null 最后）+ createdAt 排序返回
pub fn upsert(dir: &Path, input: UpsertTodoInput) -> AppResult<Vec<TodoItem>>  // id 空 → 新建（新 uuid + now）；否则按 id 更新（缺失 → AppError::TodoNotFound? 用 InvalidInput "todo not found" 即可，不新增错误码）→ 返回排序后全量列表
pub fn delete(dir: &Path, id: &str) -> AppResult<bool> // 幂等；id 非 UUID → InvalidInput（先于路径/文件操作）
```
- 校验先行（先于任何读写）：id 必须 UUID；title 非空（trim 后）；type 必须枚举之一；date 若 Some 必须 `^\d{4}-\d{2}-\d{2}$` + NaiveDate 真实日期。
- 单文件原子写：`todos/todos.json.tmp` → fsync → `files::replace_file`（同 diary）；写前逐项校验全部通过才写（AC6）。
- updatedAt 由 store 写入（`now_rfc3339`→ 不，时间戳口径：毫秒 epoch 数（与文件域 mtime 一致）由 store 生成。

### 2.3 类型（todos/store.rs 内，serde camelCase）
```rust
#[serde(rename_all = "camelCase")] TodoItem { id, title, done: bool, r#type: TodoType(rename_all="kebab-case"), date: Option<String>, created_at: u64, updated_at: u64 }
UpsertTodoInput { id: Option<String>, title, done, r#type, date: Option<String> }
```
TS 镜像进 `src/lib/types.ts`：`TodoType` 联合类型、`TodoItem`、`UpsertTodoInput`。注意 `type` 是 TS 保留字 → 字段名 `type` 在 TS 端可用（对象属性不保留），serde 端用 `r#type` + rename `type`。

### 2.4 命令 — `commands/todos.rs`（3 条薄锁转发）
```rust
todos_list() -> Vec<TodoItem>
todos_upsert(input: UpsertTodoInput) -> Vec<TodoItem>   // 返回全量列表，前端一次 setState
todos_delete(id: String) -> DeleteResult                // { deleted }
```
接线：`commands/mod.rs` + `lib.rs`（mod + ensure_dir + `generate_handler!` 3 条）。

### 2.5 sync — `sync/manifest.rs` 三处 + 测试
1. scan_local：`todos/*.json`（跳过 .tmp）meta=None（新增段，照 diary 段）；
2. validate_sync_path：白名单加 `todos/` 前缀，扩展现有拒绝测试；
3. conflict_copy_path：`todos/` → `todos/conflict-<uuid>.json`。
测试照 diary 三件套（scan meta=None / conflict 落本目录 / validate 正反断言）。

## 3. 前端（src）

- `lib/types.ts`：`TodoType`/`TodoItem`/`UpsertTodoInput` 镜像；`lib/api.ts`：`api.todosList/todosUpsert/todosDelete`（唯一 invoke 站点）。
- `lib/todoColors.ts`：type → 色值映射常量（`important-urgent`=red-500 系、`important-not-urgent`=blue-500 系、`urgent-not-important`=amber-400 系、`normal`=neutral-400 系；暗色用 tailwind dark 或现有 token 等价物，照仓库现有配色习惯）+ 中文标签映射（重要且紧急/重要不紧急/紧急不重要/不重要不紧急）。可配 `todoColors.test.ts` 小测试。
- `hooks/useTodos.ts`：`TODOS_QUERY_KEY`、`useTodos()`、`useTodosUpsertMutation/DeleteMutation`（upsert 直接用返回的全量列表 setQueryData，删除 invalidate）。
- `components/todo/TodoView.tsx`：分组渲染（今天/未来/已完成/无日期，组头 + 计数）；行 = 彩色方块（按钮，点开四选一下拉切类型）+ 完成勾选框 + 标题（完成划线）+ 日期徽标 + 编辑/删除按钮；顶部行内新建（输入 + 类型下拉 + 日期输入）；编辑用小对话框（照 AddWebResourceDialog/useDialogFocus 模式）；删除走 ConfirmDialog。
- `components/diary/CalendarWidget.tsx` 扩展：props 增加 `todosByDate`（该日待办列表）；日期格内日记标记点旁渲染待办小色块（该日待办按优先级取第一个未完成项的 type 色；多个则显示一个方块 + 角标数）；布局互不重叠。
- 壳层：`constants.ts` WorkspaceSection 加 `"todos"`；NavigationRail 加「待办」导航项（新 `TodoIcon` 或复用方框勾选图标）；`App.tsx` lazy 分支；CalendarWidget 在 NavigationRail 处传入 todos 数据。

## 4. 错误与边界

| 条件 | 结果 |
| --- | --- |
| todos.json 缺失 | 空列表 |
| todos.json 损坏 | `Storage` 错误（UI 显示错误态，不静默清库） |
| id 非 UUID / title 空 / type 越界 / date 非法 | `InvalidInput`（先于文件读写） |
| 删除不存在 id | `{ deleted: false }` |
| 更新不存在 id | `InvalidInput`（message: todo not found） |
| sync 路径越界 | `validate_sync_path` 拒绝 |

## 5. 兼容与回滚

- 不改 notes/diary/templates/sketches 任何现有行为；旧 manifest 无 todos 条目 → 首次 sync 上传。
- 回滚：单 commit revert；`todos/` 目录残留无害（旧版不扫描）。

## 6. 测试要求

- store：list（缺失/正常/损坏三种）→ upsert 新建/更新/非法入参矩阵 → delete 幂等 → 原子写无 .tmp；排序断言。
- manifest：scan `todos/todos.json` meta=None；conflict 副本 `todos/conflict-<uuid>.json`；validate `todos/` 正反断言。
- library：移动库含 todos_dir。
- 前端：todoColors 映射测试；组件手工验收（AC1–AC3）。
