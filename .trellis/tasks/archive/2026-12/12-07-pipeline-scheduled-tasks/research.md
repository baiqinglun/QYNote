# Research: 管道定时任务技术事实收集

- Query: 为「管道定时任务」功能设计收集代码事实（迁移/执行器/命令/日记/待办/笔记/AI/后台任务/前端/运行历史）
- Scope: internal
- Date: 2026-12-07
- 仓库根: D:\Github\QYNote（Tauri2 + Rust + React，SQLite 在 src-tauri/src/storage/）

## ⚠ 坑总览（先读）

1. **全局单运行互斥**：`PipelineRunGuard`（AtomicBool CAS）同时只允许一个管道运行；定时触发撞上手动/Zotero 运行会 `INVALID_INPUT`。Zotero 先例是 `emit_skipped("已有管道运行中")`（src-tauri/src/zotero/import.rs:466-471）。
2. **DB 迁移测试硬编码**：`db.rs:79` 断言 `version == 15`、`db.rs:87-92` 断言 18 张表名单——新增迁移必须同步改这两个断言。
3. **单一库锁**：所有 DB 访问经 `LibraryState(Mutex<LibraryRuntime>)`；必须短锁（AppStepDeps 模式，每次调用临时锁，不跨 await 持锁，executor.rs:166 注释）。定时任务每步操作照抄该模式。
4. **AI 未配置**：`AiConfig::validate()` 要求 api_key 非空（src-tauri/src/ai/model.rs:35-38）；无人值守时不能弹窗，应参照 Zotero `emit_skipped`（import.rs:454）记日志/事件后静默跳过。
5. **日记日期=前端本地时区约定**：`formatDiaryDate(new Date())` 取本地日期（src/components/diary/DiaryView.tsx:78；src/lib/diaryTemplate.ts:22-28）；后端是 NaiveDate 无时区。定时任务写日记需后端自算 `Local::now().date_naive()`，午夜边界语义要明确定义。
6. **待办无「完成时间」字段**：只有 `done: bool` + `updated_at`（完成会被后续编辑覆盖），「某日完成的待办」目前查不出来（见 Q5）。
7. **前端运行状态机只认 UI 发起的 runId**：`usePipelineRunner` 监听 `pipeline://progress` 时按当前 runId 过滤（src/hooks/usePipeline.ts:191），无活动 run 时事件直接丢弃（:188-190）。定时运行进度前端默认收不到，需要新增通知路径或改过滤器。
8. **不引 tokio 直依赖**：执行器与同步引擎均用 `std::thread` + `std::thread::sleep`（executor.rs:3-5 模块注释）；定时器先例同款（Q8）。
9. **`emit` 从任意线程可用、全局广播**：`app.emit` 不需要窗口句柄（sync/engine.rs:577-581、executor.rs:100-106）；前端 `listen()` 收。但无窗口时（Tauri 窗口全关）事件没人收——定时结果持久化在 DB 才可靠。
10. **`pipeline_runs_list` 无过滤参数**：固定 `LIMIT 20` created_at 倒序（pipeline/store.rs:278-285）；定时任务查「上次运行/状态统计」需新 store 函数。
11. **`src-tauri/src/jobs/mod.rs` 是空占位**：注释「任务队列与每日更新调度。本期不实现任何逻辑」（jobs/mod.rs:1-3）——定时任务的自然落点。

## 1. 数据库迁移现状

- 最新版本 **v15**（SCHEMA_V15，src-tauri/src/storage/schema.rs:27-39）。顺序迁移在 `run_migrations`（src-tauri/src/storage/db.rs:21-34）：读 `MAX(schema_version)`，逐条执行 `version > current` 的脚本；清单在 `migrations()`（db.rs:37-55）。
- **pipelines / pipeline_runs**（迁移 v9，schema.rs:311-334）：

```sql
CREATE TABLE pipelines (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  steps_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE pipeline_runs (
  id TEXT PRIMARY KEY,
  pipeline_id TEXT,                 -- 无外键：管道删除后历史仍列
  pipeline_name TEXT NOT NULL,      -- 快照名
  status TEXT NOT NULL CHECK (status IN ('running','done','aborted','failed')),
  total_files INTEGER NOT NULL DEFAULT 0, ok_files INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX idx_pipeline_runs_created_at ON pipeline_runs(created_at DESC);
```

- **新增表写法样例**（v11，增量建表，schema.rs:351-362）：`BEGIN; ALTER/CREATE ...; INSERT INTO schema_version (version) VALUES (11); COMMIT;`。新增 `trigger_schedules` 即：新增 `pub const SCHEMA_V16: &str`（同格式）→ db.rs migrations() 加 `(16, SCHEMA_V16)` → 更新 db.rs 测试断言（坑 2）。

## 2. 管道执行器输入流

- **入口**（同步阻塞函数，src-tauri/src/pipeline/executor.rs:873-879）：

```rust
pub fn run_pipeline(
    deps: Arc<dyn StepDeps>, registry: Arc<ExecutorRegistry>,
    spec: PipelineRunSpec, abort_flag: Arc<AtomicBool>, sink: Arc<dyn ProgressSink>,
) -> RunOutcome
```

- **输入**：`PipelineRunSpec { run_id, pipeline: PipelineDef, file_paths: Vec<PathBuf>, job_context: Option<JobSeedContext> }`（executor.rs:853-858）——是**磁盘文件路径列表**，不是笔记 id。
- **事件**：`ProgressSink` trait（executor.rs:85-87）；生产 `AppProgressSink` 用 `app.emit("pipeline://progress", PipelineProgress{...})`（:49, :100-106）。负载 camelCase：`{runId, fileName, stepIndex, stepType, state: queued|running|ok|failed, okFiles, totalFiles, message}`（:61-72）；**运行级收尾事件** `fileName=""` + `stepType="run"` + `state=done|aborted|failed`（:1024-1033）。
- **并发模型**：文件队列 `Arc<Mutex<VecDeque>>` + 手写 2 个 `std::thread` 工作线程（`MAX_WORKERS=2`，executor.rs:52, :947-988）；`run_pipeline` 阻塞到结束，调用方（命令层/Zotero）用 `std::thread::spawn` 包住。
- **中间产物传递**：`FileJob`（executor.rs:353-384）逐步骤累积：`text_buf`（pdf-extract 产物，24k 截断）、`filled_content`（ai-template 产物）、`template_tags`、`note_ids`、`resource_id`、`metadata_context`、`metadata_note_md` 等。
- **失败隔离**：单文件某步失败 → `JobState::Failed(原因)`，跳过后续步骤，不影响其他文件（模块注释 executor.rs:7-9；逐文件循环 `run_file_through_steps` :1044）。中止检查点在步骤边界（AbortRegistry AtomicBool）。
- **run record 写入点**：开始 `deps.begin_run`（executor.rs:885，插 running 行）→ 结束 `deps.finish_run`（:1015，更新 status/ok_files/finished_at/summary）；汇总从 job 状态生成 summary（:1001-1014）。失败仅 `log::warn` 不中断。

## 3. 命令注册模式

- 现有命令（src-tauri/src/commands/pipeline.rs）：`pipelines_list`(:43)、`pipeline_save`(:53)、`pipeline_delete`(:63)、`pipeline_run`(:75)、`pipeline_abort`(:146)、`pipeline_runs_list`(:156)。
- **加新命令三步**：① `commands/<域>.rs` 写 `#[tauri::command] pub fn xxx(...)`；② lib.rs `invoke_handler(tauri::generate_handler![...])` 注册（lib.rs:161-285，pipeline 段在 :200-205）；③ 前端 api.ts 加封装。
- `pipeline_run` 后台执行样例（commands/pipeline.rs:113-141）：`try_begin_run` 占互斥 → 组 `PipelineRunSpec` → `std::thread::spawn` 内建 `AppStepDeps` + `AppProgressSink` + `ExecutorRegistry::default_registry()` → `run_pipeline` → 结束 `unregister` + `drop(running)`。命令立即返回 `RunStarted { run_id }`。
- **前端 API 封装样例**（src/lib/api.ts:515-517）：

```ts
pipelineRun(pipelineId: string, filePaths: string[]): Promise<PipelineRunHandle> {
  return call<PipelineRunHandle>("pipeline_run", { pipelineId, filePaths });
}
```

`call<T>` 是唯一 IPC 出口，错误统一转 AppError（api.ts:1-4）。嵌套入参样例：`pipelineSave` → `call("pipeline_save", { input })`（api.ts:508-510）。

## 4. 日记域

- **布局**：`<root>/diary/YYYY-MM-DD.md` 一天一文件，同日重复保存即覆盖；模板在 `diary/templates/<名>.md`（src-tauri/src/diary/store.rs:1-17）。`diary_dir = root/diary`（storage/library.rs:32, :45）。写入 tmp + fsync + 原子替换。
- **API**（diary/store.rs）：`list_entries(dir) -> Vec<DiaryEntryMeta>`(:229)、`get_entry(dir, NaiveDate) -> DiaryEntry`(:257，不存在返回 `exists:false` 不报错)、`save_entry(dir, NaiveDate, content) -> DiaryEntryMeta`(:280)、`delete_entry`(:293)、模板 CRUD(:306-388)。日期先过 `parse_entry_date`(:115-125)：正则 `^\d{4}-\d{2}-\d{2}$` + `NaiveDate` 解析。
- **命令**：`diary_list/get/save/delete` + 模板四条（lib.rs:232-239）。前端 `src/lib/api.ts:565-595`。
- **前端视图**：`src/components/diary/DiaryView.tsx`（懒加载 App.tsx:64）+ `CalendarWidget.tsx`；初始日期 `formatDiaryDate(new Date())`（本地时区，坑 5）。
- 定时任务写日记：store 函数全是纯文件操作（只要 `diary_dir`），可直接调用，无 DB。

## 5. 待办域

- **存储**：`<root>/todos/todos.json` 单文件 JSON 数组（todos/store.rs:1, :27）；`todos_dir = root/todos`（library.rs:33）。
- **数据模型**（`TodoItem`，todos/store.rs:46-58）：`id / title / done:bool / todo_type(四象限 kebab-case) / date: Option<String>(关联日期 YYYY-MM-DD) / created_at / updated_at`（Unix 毫秒）。
- **「某日完成的待办」不可查**：无 `completed_at` 字段；`done` 翻转只体现为 `updated_at` 变化且会被后续编辑覆盖。若定时摘要需要「今日完成」，要么前端从 `todos_list()` 全量拉回按 done+date 近似，要么加字段（改 JSON 结构向后兼容：serde default）。排序：date 升序 null 最后 → created_at（:141-151）。API：`todos_list/upsert/delete`（lib.rs:240-242）。

## 6. 笔记时间戳与范围查询

- 字段：`notes.created_at / updated_at TEXT` UTC ISO-8601（schema.rs:49-50）；生成用 `now_rfc3339()` = `Utc::now().to_rfc3339_opts(Micros, true)`（notes/service.rs:37-39，微秒 + Z 后缀）。**字典序 = 时间序**（schema.rs:222-223 注释明确依赖此性质），字符串 `BETWEEN`/`>=` 比较可行。
- **现有查询没有时间范围过滤**：`list_notes(conn, kind)` 固定 `ORDER BY updated_at DESC`（notes/service.rs:271-274）；`list_note_cards`（:285）同理。定时任务「取今日修改/创建的笔记」需新增 SQL（`WHERE updated_at >= ?1 AND updated_at <= ?2`，注意 UTC 时间戳 vs 本地「一天」的边界换算）。

## 7. AI 调用链

- ai-template 步骤：`AiTemplateStep`（executor.rs:539-547）。流程：读模板 `deps.load_template` → `deps.ai_config()`（锁内 `load_ai_config(conn)` + `validate()`，executor.rs:233-242）→ 组 prompt `build_template_prompt_with_metadata`（:578-601）→ `LlmCaller.call`。
- LLM 生产实现 `RealLlm`（executor.rs:456-463）：`tauri::async_runtime::block_on(consolidate::call_llm(config, prompt))`。`call_llm` 是纯 reqwest POST `/chat/completions`，120s 超时内置（ai/consolidate.rs:133-137）——**不依赖前台窗口/事件/前端参与**，后台线程可直调。
- 坑 4：无人值守时 AI 未配置（api_key 空）`validate()` 报「请先在偏好设置中填写 API Key」；Zotero 自动运行先例：校验失败 `emit_skipped("AI 配置无效")`（zotero/import.rs:452-455）。定时任务需决定：跳过该次 or 整个 run 标 failed（命令层 pipeline_run 启动即校验，commands/pipeline.rs:101-108）。

## 8. 后台常驻任务先例

- **spawn_auto_sync**（src-tauri/src/sync/engine.rs:658-699，lib.rs setup :139 启动）：`std::thread::spawn` + `loop { thread::sleep(30s); 读配置; 未配置/关闭则顺延; 到期且无运行 → 执行 }`；互斥用 `SyncRunGuard`（同款 CAS）；异步部分再 `tauri::async_runtime::spawn`。**没有 tokio interval 先例**——代码库刻意避免 tokio 直依赖（executor.rs:3-5）。
- **后台线程 emit 事件**：`emit_progress` 直接 `app.emit(...)`（engine.rs:577-581）；管道 `AppProgressSink` 同款（executor.rs:100-106）。AppHandle 可 clone 进任意线程。
- **完整「后台触发管道」先例——Zotero 本地接收服务**：setup 起 HTTP 服务线程（lib.rs:103-113）→ `import_handler(&app)`（commands/zotero.rs:87-90）→ `maybe_spawn_auto_pipeline`（zotero/import.rs:386-514）：校验管道/AI → `try_begin_run`（失败 emit_skipped）→ 组 `JobSeedContext` → `std::thread::spawn(run_pipeline)`。定时触发器可整体参照此函数。
- `jobs/mod.rs` 空占位（坑 11）。

## 9. 前端管道 UI

- **PipelinesView.tsx**（103 行，src/components/pipeline/）：列表 + 新建/编辑/删除/运行按钮；不 own 数据——`query: usePipelines` 结果由 App 传入（:9-16）；删除用 `useDeletePipeline` mutation + ConfirmDialog；编辑态 `{ pipeline: PipelineDef|null }` 传给 Builder。
- **PipelineBuilderDialog.tsx**（669 行）：本地 `useState` 管理 `name/steps/行错误`（:331-336）；客户端 `validateSteps` 镜像后端 `validate_steps` 规则（:61）；保存走 `useSavePipeline`（重名 -2 由后端处理）。
- **PipelineRunDialog.tsx**（731 行）：文件选择 → `usePipelineRunner().start(pipeline, paths)`；逐文件进度 + 产出笔记胶囊 + 中止/重试失败项 + **运行历史折叠区**（:568 起）；`runsQuery = usePipelineRuns(isOpen)`（:93）。对话框关闭后后台运行继续、订阅不断（usePipeline.ts:119-121 注释）。
- **stepMeta.tsx 步骤注册表**（58 行）：`PIPELINE_STEP_LABELS: Record<PipelineStep["type"], string>`（:13-18）、`PipelineStepIcon`（:21）、`describeStepBrief`（:43）。**新增步骤类型要同步四处**：types.ts union、stepMeta 三件套、后端 `PipelineStep` enum + store::validate_steps。
- 状态中枢：`src/hooks/usePipeline.ts`——react-query queries + mutations（:37-74）；`usePipelineRunner` 运行状态机：`listen("pipeline://progress")` 按 runId 过滤聚合（:182-238），终态后读 `pipeline_runs_list` 回填 noteIds/权威状态并 invalidate notes/tags/resources（:240-282）；3s 兜底轮询（:29, :292-320）。App 接线：`usePipelineRunner`（App.tsx:113）、`PipelineRunDialog`（App.tsx:1653）。

## 10. 运行历史

- 后端：`pipeline_runs_list` → `store::list_runs(conn, 20)`（pipeline/store.rs:278-285）`ORDER BY created_at DESC LIMIT 20`，无 pipeline/status/时间过滤参数；`summary_json` 解析为 `[{fileName, ok, noteIds, error}]`（store.rs:300-324）。
- 前端：**唯一的运行历史 UI 是 PipelineRunDialog 内的折叠区**（PipelineRunDialog.tsx:568+），仅对话框打开时拉取（enabled=isOpen）。无独立历史页面。`PipelineRunRecord` 类型在 src/lib/types.ts（与后端 model.rs:102-116 对齐）。
- 定时任务的「触发记录」若要持久化+展示：可直接复用 pipeline_runs（pipeline_id 快照语义已支持管道删除后仍列），但无「触发来源」字段——想区分手动/Zotero/定时需加列或新表。

## Related Specs

- `.trellis/spec/backend/` — 后端分层规范（写码前必读）
- `src-tauri/src/pipeline/executor.rs` 模块注释（:1-22）— 执行器设计约定（与 Tauri 解耦、可注入测试）
- Zotero 自动运行管道：`.trellis` 相关 PRD 见各任务；代码 zotero/import.rs:386-514 为最佳参照实现

## Caveats / Not Found

- 未找到任何 cron/croner/schedule 类依赖或定时器 crate；现成先例只有「sleep 轮询」式 spawn_auto_sync。
- 未找到「按时间范围查笔记/资源」的现成函数（Q6）；未找到「按管道过滤运行记录」的函数（Q10）。
- 前端 `PipelineRunDialog.tsx`/`PipelineBuilderDialog.tsx` 仅读关键段落（文件选择、校验、历史折叠区），未逐行读完 1400 行——若设计需要文件选择器细节（dialog API）需另行确认。
