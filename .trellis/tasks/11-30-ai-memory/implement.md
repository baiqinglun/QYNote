# implement.md — AI 知识库记忆层执行清单

> 每步独立可编译、可测试；验证命令默认在仓库根执行。
> Rollback point：每步完成后代码处于绿色状态，`git checkout -- <files>` 可退回。

## Step 1 后端：memory.rs 存储层

- [ ] `storage/library.rs`：`LibraryPaths` 增加 `ai_memory_dir`（`from_root` 里 `root.join("ai-memory")`）
- [ ] 新建 `ai/memory.rs`：
  - `ensure_dir(paths)` 惰性建目录 + 写 `INDEX.md` / `custom.md` / 空 `changelog.jsonl` 模板
  - `MemoryEvent` / `MemoryAction` 结构与 jsonl 序列化
  - `record_event(dir, event)`：追加 + 超限挪移归档；失败仅返回 `Err`，由调用方决定吞掉
  - `read_overview(dir)`：读取全部记忆内容 + 统计
  - `build_memory_context(dir, enabled)` → `Option<MemoryContext>`：预算截断组装
  - 损坏行跳过容错
- [ ] `ai/mod.rs` 注册模块
- [ ] 单测覆盖：模板、追加、归档截断、损坏行、预算截断、空目录容错

验证：`cargo test`（src-tauri 下）全绿

## Step 2 后端：设置开关

- [ ] `ai/model.rs`：`ai_memory_enabled(conn) -> bool`（`app_settings` 键 `ai_memory_enabled`，缺省开）
- [ ] `commands/ai.rs`：`set_ai_memory_enabled` 命令；`lib.rs` 注册

验证：`cargo test`

## Step 3 后端：写路径挂接（确定性记录）

- [ ] `commands/notes.rs`：`create_note` / `save_note` / `delete_note` / `import_notes` 成功后 `record_event`（开关关闭或 IO 失败时静默 + `log::warn!`，不影响命令返回值）
- [ ] `ai/tools.rs`：`create_note` / `update_note` / `delete_note` 成功分支同样挂接
- [ ] 挂接点均从 `LibraryState` 取 `ai_memory_dir`；`import_notes` 按 N 条记录批量追加
- [ ] 集成测试：UI 工具函数与 AI 工具各断言 changelog 出现对应事件

验证：`cargo test`

## Step 4 后端：注入与整理

- [ ] `ai/agent.rs`：`build_system_prompt` 增加 `memory: Option<&str>` 参数；`ai_agent_start` 锁内调 `build_memory_context` 组装传入（更新现有单测）
- [ ] 新建 `ai/consolidate.rs`：
  - 收集输入（changelog 活跃+归档各前 500 条、INDEX、topics、`list_notes`/`list_tags` 统计）
  - `run_consolidate(config, dir, conn, llm_call)`，`llm_call` 为可注入的 async 闭包
  - 输出协议 `{ indexMd, topics:[{name, contentMd}] }`；解析失败 → `AppError::Ai`
  - 原子落盘（tmp + rename）：INDEX.md、topics/ 全量重建、changelog → 归档
- [ ] `commands/ai.rs`：`ai_memory_consolidate`（async，后台 spawn + 事件回推或同步等待，取同步等待，前端按钮态即可）、`ai_memory_read`、`open_ai_memory_dir`（复用 `open_folder_in_file_manager`）
- [ ] `lib.rs` 注册新命令
- [ ] 单测：假 LLM 合法输出落盘成功且 changelog 归档；非法输出/LLM 报错时不落盘

验证：`cargo test`

## Step 5 前端：API、Hook 与 UI

- [ ] `src/lib/api.ts`：`AiMemoryOverview` 类型 + `readAiMemory` / `consolidateAiMemory` / `setAiMemoryEnabled` / `openAiMemoryDir`
- [ ] 新建 `src/hooks/useAiMemory.ts`：加载 overview、整理按钮 pending 态、开关
- [ ] `src/components/AiPanel.tsx`：记忆区块（changelog 条数、上次整理时间、 topics 列表、「整理记忆」按钮、查看记忆/打开文件夹入口；整理失败 toast）
- [ ] `src/components/SettingsDialog.tsx`：记忆开关
- [ ] `src/hooks/index.ts` 导出

验证：`npm run build`（或 `tsc --noEmit` + vite build）通过

## Step 6 全量检查与收尾

- [ ] `cargo test` + 前端构建全绿
- [ ] 手动验收清单（对应 PRD Acceptance Criteria 逐条勾选）
- [ ] 走 2.2 质量检查 → 3.3 spec 更新（如有新模式沉淀）→ 3.4 提交

## 手动验收脚本

1. 启动应用，打开库 → 文件管理器确认 `ai-memory/` 模板齐全
2. UI 新建卡片、AI 助手创建长笔记、修改、删除、批量导入 → `changelog.jsonl` 行数与内容核对
3. 删除整个 `ai-memory/` → 任意保存操作 → 目录重建、记录继续
4. AI 面板「整理记忆」→ INDEX/topics 更新、changelog 进归档、`custom.md` 不变；手工在 `custom.md` 写一行约定 → 再整理 → 该行仍在
5. 断开网络（或填错 API Key）→ 整理 → 报错且文件无变化
6. 设置关闭记忆 → 保存笔记 → changelog 无新行；问 AI "我的知识库里有什么" → 回答中不体现 INDEX 内容（开关开时应体现）
