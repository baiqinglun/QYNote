# Design：管道定时任务（AI 定时归纳日报与周报）

基于 research.md 的代码事实。模块注释约定、serde camelCase、短锁模式（AppStepDeps）全部沿用现有惯例。**前后端按本文契约并行实现。**

## 0. 总体架构

```
┌ 前端 ──────────────────────────────────────────────┐
│ PipelinesView ─ 定时管理（ScheduleDialog）+ 预设按钮 │
│ RunDialog ─ collect-period 管道的时间窗选择          │
│ App ─ listen("scheduler://event") → toast/invalida │
└──────────────┬─────────────────────────────────────┘
        invoke（新命令面）        ▲ emit
┌ 后端 ─────────┴───────────────────┴───────────────┐
│ commands/schedule.rs ─ schedules_* / trigger_runs_list
│ jobs/model.rs ─ TriggerSchedule / TriggerRun / PeriodContext
│ jobs/store.rs ─ v16 两张表 CRUD + 槽位判定
│ jobs/engine.rs ─ spawn_scheduler 后台循环（参照 sync/engine.rs:658）
│ pipeline/executor.rs ─ PeriodContext 注入 + collect-period / write-diary 步骤
│ todos/store.rs ─ completed_at 字段
└────────────────────────────────────────────────────┘
```

新后端代码放 `src-tauri/src/jobs/`（现有空占位，注释「任务队列与每日更新调度」正是预留落点）。

## 1. 数据库迁移（SCHEMA_V16）

照 v11 增量格式（schema.rs:351-362）：`BEGIN; ...; INSERT INTO schema_version (version) VALUES (16); COMMIT;`

```sql
CREATE TABLE trigger_schedules (
  id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL,
  name TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('daily','weekly')),
  time_of_day TEXT NOT NULL,              -- 'HH:MM'，本地时区，正则 ^\d{2}:\d{2}$
  weekday INTEGER,                        -- weekly 必填：0=周一 … 6=周日；daily 必须 NULL
  day_offset INTEGER NOT NULL DEFAULT -1, -- daily：目标日 = 触发日 + day_offset（天）
  catch_up INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_slot TEXT,                         -- 最后一次已处置（触发或跳过）的槽位，'YYYY-MM-DDTHH:MM' 本地
  created_at TEXT NOT NULL,               -- UTC RFC3339（同 notes 惯例）
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_trigger_schedules_enabled ON trigger_schedules(enabled);

CREATE TABLE trigger_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,              -- 无外键：调度删除后历史仍列（同 pipeline_runs 惯例）
  schedule_name TEXT NOT NULL,            -- 快照
  pipeline_id TEXT NOT NULL,
  planned_slot TEXT NOT NULL,             -- 'YYYY-MM-DDTHH:MM' 本地
  outcome TEXT NOT NULL CHECK (outcome IN ('fired','catch_up','skipped','failed')),
  detail TEXT NOT NULL DEFAULT '',        -- 跳过/失败原因；fired 时为空
  run_id TEXT,                            -- outcome ∈ fired/catch_up 且成功启动时关联 pipeline_runs.id
  created_at TEXT NOT NULL
);
CREATE INDEX idx_trigger_runs_created_at ON trigger_runs(created_at DESC);
CREATE INDEX idx_trigger_runs_schedule ON trigger_runs(schedule_id, created_at DESC);

ALTER TABLE pipeline_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE pipeline_runs ADD COLUMN schedule_id TEXT;
```

**必须同步更新** `db.rs` 测试：`version == 15` → `16`（db.rs:79）、表清单 18 → 20 张（db.rs:87-92）。Zotero 运行记录顺手在 `zotero/import.rs` 组 begin_run 输入处标 `source='zotero'`（单行改动；不改动其余逻辑）。

## 2. 域模型（jobs/model.rs，serde camelCase 与前端 types.ts 对齐）

```rust
pub const TRIGGER_DAILY: &str = "daily";
pub const TRIGGER_WEEKLY: &str = "weekly";

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TriggerSchedule {
  pub id: String,
  pub pipeline_id: String,
  pub name: String,
  pub trigger_kind: String,       // "daily" | "weekly"
  pub time_of_day: String,        // "HH:MM"
  pub weekday: Option<u8>,        // weekly: Some(0..=6)
  pub day_offset: i32,            // 仅 daily 语义
  pub catch_up: bool,
  pub enabled: bool,
  pub last_slot: Option<String>,
  pub created_at: String,
  pub updated_at: String,
}

pub struct SaveScheduleInput {   // 命令入参（camelCase）
  pub id: Option<String>,        // None = 新建
  pub pipeline_id: String,
  pub name: String,
  pub trigger_kind: String,
  pub time_of_day: String,
  pub weekday: Option<u8>,
  pub day_offset: Option<i32>,   // 缺省 -1
  pub catch_up: Option<bool>,    // 缺省 true
  pub enabled: Option<bool>,     // 缺省 true
}

pub const OUTCOME_FIRED: &str = "fired";
// catch_up / skipped / failed 同为字面量常量

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TriggerRunRecord { /* 与 trigger_runs 行对齐：id, scheduleId, scheduleName, pipelineId, plannedSlot, outcome, detail, runId: Option<String>, createdAt */ }

/// 触发时注入执行器的时段上下文（进 PipelineRunSpec）
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodContext {
  /// 本地时区语义的自然日窗口，含头含尾
  pub window_start_date: String,  // "YYYY-MM-DD"
  pub window_end_date: String,    // "YYYY-MM-DD"
  /// 日报写回目标日 = 触发日 + day_offset；weekly 为 None（周报走 create-note）
  pub diary_target_date: Option<String>,
  /// 周报标题（weekly 才有）：如 "周报 2026-W49"
  pub report_title: Option<String>,
  pub sources: PeriodSources,
  pub catch_up: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PeriodSources { pub diary: bool, pub todos: bool, pub notes: bool }
```

**窗口语义（单测必须覆盖）**：
- daily：窗口 = 单个自然日 `目标日 00:00 – 目标日 24:00`（本地），目标日 = 触发日 + day_offset。
- weekly：窗口 = `触发日-6 天的 00:00 – 触发日 24:00`（最近 7 个自然日，含触发日）；`report_title = "周报 " + 触发日 ISO 周`（`IsoWeek`，格式 `YYYY-Www`，如 2026-W49）。

## 3. 槽位计算（jobs/engine.rs，纯函数可测）

```rust
/// 计算严格晚于 after_slot 的下一个触发槽位（本地 NaiveDateTime 语义）。
/// daily：每天 time_of_day；weekly：每周 weekday 的 time_of_day。
fn next_slot(schedule: &TriggerSchedule, after: NaiveDateTime) -> Option<NaiveDateTime>
/// 判定 now 时刻是否产生未处置槽位：last_slot 为基准。
fn due_slot(schedule: &TriggerSchedule, now: NaiveDateTime) -> Option<NaiveDateTime>
```

- 引擎循环（照 spawn_auto_sync 惯例：`std::thread::spawn` + `loop { thread::sleep(30s) }`，lib.rs setup 启动，参照 engine.rs:658-699）：
  每轮读 enabled 调度（短锁）→ `due_slot` 命中 → 处置 → 更新 `last_slot`（无论结果，槽位一次性消费）。
- **补跑**：`now - slot > 间隔一个周期` 以内的过期槽位即视为错过；错过多个只处置**最新一个**。catch_up=true → `catch_up` 触发；false → 写 `skipped` 记录（detail="错过触发时刻，补跑已关闭"）。无历史（last_slot NULL）的新调度只从「创建之后的下一个槽位」开始，不追历史。
- 单测用固定 `NaiveDateTime` 覆盖：跨日（23:50 与 00:10 槽位）、跨周边界、day_offset 不影响槽位只影响窗口、错过 3 个槽位只补 1 个、新建调度不追历史。

## 4. 触发执行（jobs/engine.rs，参照 zotero/import.rs:386-514）

处置一个到期槽位的顺序：
1. 读调度 → 查管道（短锁）。管道缺失：写 `failed`（detail="关联管道不存在"）+ **自动 enabled=false**（避免每轮刷失败）。
2. AI 配置校验（锁内 `load_ai_config` + `validate`，同 commands/pipeline.rs:101-108）。失败：写 `failed`（detail=校验消息），槽位仍消费。
3. `try_begin_run` 全局互斥（executor 的 PipelineRunGuard）。冲突：写 `skipped`（detail="已有管道运行中"）。
4. 组 `PeriodContext`（§2 窗口语义）+ `PipelineRunSpec { period_context: Some(ctx), file_paths: vec![] , .. }` → 写 `trigger_runs` 行（outcome=fired/catch_up，run_id 关联）→ `std::thread::spawn(move || run_pipeline(...))`，source='scheduled'。线程结束时若 RunOutcome 失败，把对应 trigger_runs.detail 补写失败摘要（新增 store 函数 `finish_trigger_run(id, detail)`）。
5. 每步 emit `scheduler://event`（payload 见 §8），任何路径（含 skipped/failed）都发，前端 toast 有据。

## 5. 执行器集成（pipeline/executor.rs）

### 5.1 PeriodContext 注入
- `PipelineRunSpec` 加字段 `pub period_context: Option<PeriodContext>`（默认 None；**所有既有构造点补 None**——commands/pipeline.rs、zotero/import.rs、测试）。
- `run_pipeline` 开头：若 `spec.period_context.is_some()` 且 steps 含 `collect-period`，在文件队列头部插入合成 `FileJob`（`fileName = period_context.report_title.unwrap_or("时段内容") + ".md"`；周报链的 create-note 标题=文件名去扩展名 → 自动得到「周报 2026-W49」）。file_paths 保持为空。

### 5.2 新步骤（PipelineStep 新 variant，tagged enum 同款）

```rust
#[serde(rename = "collect-period", rename_all = "camelCase")]
CollectPeriod { sources: PeriodSources },   // 无 sources 字段 = 全 true（serde default）

#[serde(rename = "write-diary", rename_all = "camelCase")]
WriteDiary { heading: String },             // 缺省 "AI 归纳"（serde default）
```

- 字面量常量 `STEP_COLLECT_PERIOD`/`STEP_WRITE_DIARY` + `step_type()` 分支（照 STEP_* 惯例，model.rs 单测「常量=serde tag」同步加断言）。
- **CollectPeriod 执行**：`deps.collect_period(window, sources) -> CollectedPeriod`（新 StepDeps 方法）。收集结果拼成 Markdown 三节（来源无内容则该节写「（本时段无记录）」；**三节全空 → JobState::Failed("时段内无任何可归纳内容")**）。文本填入当前 job 的 `text_buf`（用合成 job；若用户在普通文件管道里手动加了此步骤且无 period_context → 该文件 job 失败，消息「collect-period 需要时段上下文（定时触发或运行对话框选择时间窗）」）。
- **WriteDiary 执行**：需要 `job.filled_content`（ai-template 产物）+ `spec.period_context.diary_target_date`，二者缺一即 job 失败（明确消息）。`deps.write_diary_section(date, heading, md) -> ()`：
  - `get_entry` 读原文（不存在则空文档）；若已有 `## {heading}` 小节则**整节替换**，否则追加到文末（前置空行）；再 `save_entry` 原子写回。小节识别用行首精确匹配 `## {heading}`，只处理首个匹配。
- `store::validate_steps` 新规则（前端镜像同款）：`CollectPeriod` 必须为第一步；`WriteDiary` 前必须存在 `AiTemplate`；`WriteDiary` 需要日记语义（仅提示级，不强制）。validate 的既规则全保留。
- **StepDeps 新方法**（tr 本具默认实现？不——按现有 trait 风格加必须方法，TestDeps 实现收集/写入的内存版）：`collect_period` / `write_diary_section`。生产 `AppStepDeps` 实现：diary `store::get_entry/save_entry`（纯文件，Q4）；todos `todos_list` 全量后按 `completed_at` 窗口过滤（§6）；notes 新增 `notes_service::list_notes_in_window(conn, start_utc, end_utc) -> Vec<(title, updated_at)>`（`WHERE updated_at BETWEEN ? AND ?`，UTC 字典序比较，Q6）——窗口边界换算：本地自然日 → 本地 00:00 → `Local.from_local_datetime(...).single()` 转 UTC RFC3339；歧义/不存在时刻（DST）取 earliest 合理值并注释（中国无 DST，测试覆盖常规路径即可）。

### 5.3 CollectedPeriod Markdown 形态（ai-template 的输入）

```markdown
# 时段内容（2026-12-06）
## 日记
<各日日记原文拼接，多日以 ### 日期 分节>
## 已完成待办
- [x] 标题（四象限标签）
## 笔记动态
- 新建/更新：《标题》（updated_at 本地化显示）
```

## 6. todos completed_at

- `TodoItem` 加 `#[serde(default)] pub completed_at: Option<i64>`（Unix 毫秒，向后兼容旧 JSON）。
- upsert 推断（store.rs，服务端权威）：新 done=true 且旧（按 id 查）done=false 或不存在 → now；新 done=false → None；否则保留旧值。旧文件里已 done 的条目 completed_at=NULL → 不参与窗口收集（历史数据不追溯，PRD 可接受）。
- 单测：翻转推断三分支 + 旧 JSON 反序列化兼容。

## 7. 命令面（commands/schedule.rs；lib.rs generate_handler 注册）

```rust
schedules_list() -> Vec<TriggerSchedule>
schedule_save(input: SaveScheduleInput) -> TriggerSchedule   // upsert；校验 time_of_day 格式/weekly weekday 必填/pipeline_id 存在
schedule_delete(id: String) -> DeleteResult
trigger_runs_list(schedule_id: Option<String>, limit: Option<u32>) -> Vec<TriggerRunRecord>  // 默认 50
```

前端 api.ts 封装同款 `call<T>`；types.ts 增 `TriggerSchedule` / `TriggerRunRecord` / `SaveScheduleInput` / `PeriodSources`（与 model.rs serde 形态逐字对齐）。

## 8. 事件契约

- 名：`scheduler://event`。payload（camelCase）：
```ts
{ scheduleId: string; scheduleName: string; pipelineId: string;
  plannedSlot: string; outcome: "fired"|"catch_up"|"skipped"|"failed";
  detail: string; runId?: string; catchUp: boolean }
```
- 前端 App 层 `listen` → toast（fired/catch_up：成功语义；skipped/failed：warning/error）+ invalidate `["trigger-runs"]`。**不改** usePipelineRunner 的 runId 过滤（定时运行不进实时进度视图，以历史记录为准）。

## 9. 前端 UI

### 9.1 stepMeta/types 四处同步（types.ts union → stepMeta 三件套 → 后端 enum → validate 镜像）
- labels：`collect-period`「收集时段内容」、`write-diary`「写入日记」。

### 9.2 ScheduleDialog（新组件 src/components/pipeline/ScheduleDialog.tsx）
- PipelinesView 每行加「定时」按钮（含已配调度数徽标）；对话框：该管道的调度列表 + 新建/编辑表单（kind 切换 daily/weekly、time input、weekday 下拉、dayOffset number（-1/0 带说明）、catchUp/enabled 开关、下次运行时间预览（前端按同款算法复算展示））+ 该调度触发历史（trigger_runs_list，时间/结果/补跑徽标/detail）。

### 9.3 预设（PipelinesView 顶部两个按钮）
- 「每日日报归纳」「每周周报归纳」：前端组合链 `templates_upsert`（内置模板常量，文件名 `日报归纳.md` / `周报归纳.md`，存在即覆盖）→ `pipeline_save`（steps：daily=`collect-period → ai-template(日报归纳.md) → write-diary`；weekly=`collect-period → ai-template(周报归纳.md) → create-note(long, tags:["周报"])`）→ `schedule_save`（daily 09:00 offset -1 / weekly 周五 18:00）→ 打开 ScheduleDialog。已存在同名管道时提示并直接跳到其调度配置。
- 前端调 `pipeline_save` 前 `pipelines_list` 查重（重名 -2 由后端处理，沿用 Builder 的处理方式）。

### 9.4 RunDialog 时间窗模式
- 管道 steps 含 `collect-period` 时：文件选择区替换为「时间窗」选择（快捷项：今天/昨天/本周/上周/自定义起止 date input）→ `pipeline_run` 新增可选参数 `period: { windowStartDate, windowEndDate, sources } | null`（命令组 PeriodContext：diary_target_date=windowEndDate（手动日报语义）、report_title=周报命名规则仅当 weekly——**手动运行不带调度语义，标题取 "时段内容"**，避免误建周报标题）；不选文件直接运行。其余管道不变。

## 10. 兼容与回归红线

- 所有既有构造 `PipelineRunSpec` 处补 `period_context: None`；Zotero 链只加 source='zotero' 标注一行。
- 老管道 UI/行为零变化（RunDialog 仅对含 collect-period 的管道切换模式）。
- executor 并发模型、FileJob 既有字段、失败隔离语义不动；`pipeline://progress` 负载不变。
- db.rs 两处硬编码断言必须同步，否则 `cargo test` 红。

## 11. 测试要求（断言点）

- Rust：`next_slot/due_slot` 槽位单测（§3 清单）；trigger_schedules/trigger_runs store CRUD；`validate_steps` 新规则（含非法组合拒绝）；todos completed_at 三分支+旧 JSON 兼容；`collect_period` 收集器（tempdir fixture：日记/待办/笔记各造数据，窗口过滤正确，全空报错）；`write_diary_section`（新建/追加/替换三态，原文保留）。
- 前端：types/stepMeta 一致性既有测试模式跟随；（时间窗）纯函数若有抽 lib 加测。
- 全量：`cargo test`、`npm run build`、`npm run test:frontend`。
