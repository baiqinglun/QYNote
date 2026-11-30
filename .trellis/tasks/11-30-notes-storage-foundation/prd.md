# 笔记与存储基础（里程碑1）

> 依据 `ARCHITECTURE.md` §2（技术分层）、§3（文件、数据库与双向链接）、§6（实现顺序）。
> 本任务只覆盖里程碑 1「笔记与存储」。筛选/双向链接 UI、AI 知识库、每日更新属于后续里程碑。

## Goal

从零搭建 Tauri 2 + React + TypeScript 工程，实现笔记（卡片/长笔记）的创建、保存、重新打开，以及正文文件与 SQLite 元数据的一致性保障：安全保存协议 + 异常退出后的重启恢复。

## Scope

### 包含

1. **工程脚手架**：Vite + React 18 + TS 前端；`src-tauri` Rust 工程，内部按 `commands` / `notes` / `storage` / `knowledge` / `jobs` 划分（`knowledge`、`jobs` 本期只建空模块占位）。
2. **数据库 schema**（SQLite，建表迁移）：`notes`、`tags`、`note_tags`、`properties`、`note_property_values`、`note_links`、`saved_views`、`pending_file_operations`。
3. **笔记 CRUD 与保存协议**：临时文件 → 待完成记录 → 替换正式文件 → 单事务更新元数据 → 清理记录；携带 `base_version` 检测并发编辑冲突。
4. **链接提取**：保存时用 Markdown 解析器从正文提取 `./<uuid>.md` 相对链接写入 `note_links`（只做存储与单测，反链查询 UI 属里程碑 2）。
5. **重启恢复**：启动时扫描 `pending_file_operations`，按文件哈希三分支处理（补提交 / 回滚 / 冲突报告）。
6. **最小前端验证界面**：笔记列表 + 编辑器，能完成「新建 → 编辑 → 保存 → 显示已保存 → 重启后重新打开」；能显示版本冲突与恢复冲突提示。
7. **Tauri 命令**：`create_note`、`list_notes`、`get_note`、`save_note`、`delete_note`、`get_recovery_report`。

### 不包含（后续里程碑）

- 标签/属性组合筛选、保存视图 UI（里程碑 2）
- 反链面板与失效链接展示（里程碑 2）
- FTS5/语义索引、AI 问答（里程碑 3）
- `knowledge_jobs` 调度、每日更新（里程碑 4）
- 整库备份、云端模型接入

## Requirements

- R1 笔记分 `card`（卡片）与 `long`（长笔记）两种 `kind`，共用同一模型与保存路径；卡片可转长笔记（更新 `kind` 字段即可）。
- R2 每条笔记一个 UUID，正文存 `<库目录>/notes/<uuid>.md`；SQLite 存标题、类型、状态、时间与 `save_version`。
- R3 保存请求必须携带读取时的 `save_version`；库已被他人更新时返回版本冲突错误，不覆盖。
- R4 保存全程先落盘临时文件并登记 `pending_file_operations`（含预期版本、新文件哈希、上一文件哈希、待提交元数据），再替换正式文件，再单事务提交 DB，成功后清理记录；任一步失败都能通过恢复流程收敛到一致。
- R5 应用启动时执行恢复；无法判定（哈希既不等于新哈希也不等于上一哈希）时保留现有文件并在恢复报告中报告冲突。
- R6 保存含 `[标题](./<目标uuid>.md)` 链接的正文后，`note_links` 表准确反映 source→target 集合（增删链接后同步）。
- R7 标签支持在保存时以名称列表写入（不存在则创建），本期无需筛选 UI。
- R8 时间统一存 UTC ISO-8601 字符串；`save_version` 从 1 起，每次成功保存 +1。
- R9 单库单连接、写串行（Mutex 保护），与架构「每个库串行处理写入」一致。

## Acceptance Criteria

- [ ] AC1 `npm install && npm run tauri dev` 可启动应用；新建卡片与长笔记、编辑标题与正文、保存后显示「已保存 v<n>」；完全退出再启动，笔记列表与内容完整恢复。
- [ ] AC2 `create_note` / `save_note` 传入不同 `kind` 均正常；卡片转长笔记（`save_note` 改 `kind`）后文件路径不变（UUID 不变）。
- [ ] AC3 `cargo test`（src-tauri）覆盖并通过：
  - 保存协议正常路径：文件内容、`save_version` 递增、`note_links`/`note_tags` 正确；
  - 版本冲突：用过期 `base_version` 保存被拒绝，文件与 DB 均未改变；
  - 恢复三分支：①文件已替换未提交事务 → 重启补提交且版本正确；②临时文件已写、正式文件未替换 → 重启回滚删除临时文件；③文件哈希与预期均不符 → 保留文件并报告冲突。
  - 链接提取：正文增删 `[](...uuid.md)` 链接后 `note_links` 同步。
- [ ] AC4 模拟异常退出（在「文件已替换、事务未提交」后中断进程或用测试构造该状态），重启后 `get_recovery_report` 显示已补完，笔记数据一致。
- [ ] AC5 `cargo check`、`cargo clippy` 无 error；`npm run build`（tsc + vite build）通过。
- [ ] AC6 版本冲突与恢复冲突在界面上有可见提示（文案即可，不要求精致样式）。

## Constraints

- Windows 10/11 优先（本机为 win32）；路径处理使用 Rust 标准库，不假设 POSIX 语义。
- Rust 工具链：stable MSVC（本机已装 VS2022 Build Tools + WebView2）。
- 包管理用 npm（本机无 pnpm）。
- spec 体系中 `frontend/`、`shared/`、`guides/` 适用；`backend/` 为 Electron/better-sqlite3 背景，仅取其通用模式（错误处理分层、数据库规范思想），具体 API 形态以本 design.md 的 Rust/Tauri 设计为准。
