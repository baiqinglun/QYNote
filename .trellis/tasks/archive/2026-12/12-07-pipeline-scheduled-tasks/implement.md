# Implement：管道定时任务

执行顺序按阶段；A–C 为后端（src-tauri/），D 为前端（src/），**文件集不相交可并行**。每阶段末验证命令必须实际运行通过再进下一阶段。

## Phase A：持久化与域模型（后端）

- [ ] schema.rs：新增 `SCHEMA_V16`（design §1 两条建表 + pipeline_runs 两列 ALTER）
- [ ] db.rs：migrations() 注册 (16, SCHEMA_V16)；**同步两处硬编码断言**（version==16、表清单 20 张）
- [ ] jobs/model.rs：TriggerSchedule / SaveScheduleInput / TriggerRunRecord / PeriodContext / PeriodSources（serde 形态照 design §2）；outcome 字面量常量
- [ ] jobs/store.rs：两张表 CRUD（list/get/save/delete、insert_trigger_run、finish_trigger_run、list_trigger_runs(schedule_id, limit)）；校验（time_of_day 正则、weekly weekday 必填 0–6、daily weekday 必须 None、pipeline_id 存在性）
- [ ] 单测：store CRUD（内存库 fixture 照现有测试模式）、校验非法输入矩阵
- [ ] 验证：`cargo check` + `cargo test`（db.rs 迁移测试必须绿）

## Phase B：执行器集成（后端）

- [ ] todos/store.rs：`completed_at` 字段 + upsert 推断三分支；旧 JSON 兼容单测
- [ ] pipeline/model.rs：`PipelineStep` 加 CollectPeriod / WriteDiary variant + STEP_* 常量 + step_type() + serde 单测断言；`PipelineRunSpec` 加 `period_context: Option<PeriodContext>`
- [ ] **所有既有 PipelineRunSpec 构造点补 None**（commands/pipeline.rs、zotero/import.rs、executor 测试；zotero 顺手 source='zotero' 标注）
- [ ] pipeline/store.rs：validate_steps 新规则（collect-period 首位；write-diary 前需 ai-template）
- [ ] executor.rs：合成 job 插入（§5.1）；CollectPeriod / WriteDiary 步骤执行（§5.2）；StepDeps 两方法 + AppStepDeps 生产实现 + 测试用 TestDeps 内存实现
- [ ] notes/service.rs：`list_notes_in_window`（UTC 字典序 BETWEEN）；本地自然日→UTC 边界换算函数 + 单测
- [ ] diary 小节写入 `write_diary_section`（新建/追加/替换三态单测，tempdir）
- [ ] `collect_period` 收集器 + Markdown 形态（§5.3）单测（窗口过滤、来源全空失败）
- [ ] 验证：`cargo test`（executor 既有测试零回归）

## Phase C：调度引擎（后端）

- [ ] jobs/engine.rs：`next_slot` / `due_slot` 纯函数 + §3 清单单测
- [ ] 触发执行 `handle_due_slot`（§4 顺序：管道校验→AI 校验→互斥→组 spec→trigger_runs→spawn 线程）；`scheduler://event` emit
- [ ] `spawn_scheduler` + lib.rs setup 接线（照 spawn_auto_sync 惯例）；commands/schedule.rs 四命令 + lib.rs 注册
- [ ] 验证：`cargo test` + `cargo check` 全绿

## Phase D：前端（可与 A–C 并行，按 design §7–9 契约写）

- [ ] types.ts：TriggerSchedule / TriggerRunRecord / SaveScheduleInput / PeriodSources / PipelineStep union 扩展
- [ ] api.ts：四命令封装 + pipelineRun 的可选 period 参数
- [ ] stepMeta.tsx：两新步骤 label/icon/describe
- [ ] ScheduleDialog.tsx：调度列表/表单/下次运行预览/触发历史
- [ ] PipelinesView：行内「定时」入口 + 顶部两个预设按钮（templates_upsert→pipeline_save→schedule_save 组合链，见 §9.3）
- [ ] RunDialog：collect-period 管道切时间窗模式（§9.4）
- [ ] App：listen("scheduler://event") → toast + invalidate
- [ ] BuilderDialog validateSteps 镜像新规则
- [ ] 验证：`npm run build` + `npm run test:frontend`

## Phase E：全量验证与联调

- [ ] `cargo test` + `cargo check` + `npm run build` + `npm run test:frontend` 四连全绿
- [ ] 联调冒烟（需人工/或代理用 dev 运行）：临时把调度时刻设为 2 分钟后 → 观察 trigger_runs 出现 fired → 日记出现「AI 归纳」节；改 offset=0 验证当日；停用重启验证补跑路径
- [ ] 回归红线复查（design §10）：老管道 UI/行为、Zotero 链、pipeline://progress 负载

## 回滚点

- Phase A 失败：revert schema.rs/db.rs（迁移未上线无痕）；jobs/ 为纯新增目录直接删。
- Phase B 失败：executor/model 改动单 commit 粒度回退；todos completed_at 向后兼容可独立保留。
- Phase C/D 失败：前端与引擎互不依赖，可独立回退；数据库表保留无害（无调度行时不触发）。
