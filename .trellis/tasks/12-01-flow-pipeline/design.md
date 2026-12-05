# design.md — 流程管道

## 1. 数据模型（迁移 v8，一次两表）

```sql
CREATE TABLE pipelines (
  id TEXT PRIMARY KEY,              -- uuid
  name TEXT NOT NULL,               -- 唯一（重名 -2 由 service 层保证）
  steps_json TEXT NOT NULL,         -- PipelineStep[] JSON（camelCase）
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE pipeline_runs (
  id TEXT PRIMARY KEY,
  pipeline_id TEXT REFERENCES pipelines(id) ON DELETE SET NULL,
  pipeline_name TEXT NOT NULL,      -- 快照（管道删除后历史仍可读）
  status TEXT NOT NULL CHECK (status IN ('running','done','aborted','failed')),
  total_files INTEGER NOT NULL DEFAULT 0,
  ok_files INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '[]',   -- 每文件结果 [{fileName, ok, noteIds, error}]
  created_at TEXT NOT NULL, finished_at TEXT
);
```

```ts
type PipelineStep =
  | { type: "save-resource"; category?: string }
  | { type: "pdf-extract" }
  | { type: "ai-template"; templateFileName: string; extraInstruction?: string }
  | { type: "create-note"; kind: NoteKind; tags?: string[] };   // 缺省继承模板 tags
type PipelineDef = { id: string; name: string; steps: PipelineStep[]; updatedAt: string };
```

## 2. 模块划分

| 位置 | 职责 |
|---|---|
| `src-tauri/src/pipeline/mod.rs` + `store.rs` | pipelines/pipeline_runs CRUD（重名 -2、校验 D3 纯函数） |
| `src-tauri/src/pipeline/executor.rs` | 步骤执行器 `trait StepExecutor` + 4 实现；文件队列并发 2；中止标志；`pipeline://progress` 事件；运行落库 |
| `src-tauri/src/pipeline/pdf.rs` | pdf-extract 封装：提取文本、无文本层检测、字符截断（24k）标注 |
| `src-tauri/src/commands/pipeline.rs` | `pipelines_list/save/delete` / `pipeline_run` / `pipeline_abort` / `pipeline_runs_list` |
| `src/components/pipeline/PipelineBuilderDialog.tsx` | 编排编辑器 |
| `src/components/pipeline/PipelineRunDialog.tsx` | 执行与实时进度 |
| `src/hooks/usePipeline.ts` | 定义 CRUD + run/abort + 进度事件订阅 + runs 历史 |

## 3. 关键设计

### 3.1 执行引擎

- `pipeline_run` 校验配置与 AI 配置后 spawn 后台任务（参照 ai_agent_start）；全局互斥（同时仅一个运行，进行中拒绝重入）。
- 文件队列 `Arc<Mutex<Vec<FileJob>>>`，tokio 并发 2 消费；`FileJob { fileName, path, state: Pending|Running(stepIdx)|Ok(noteIds)|Failed(reason), textBuf }`。
- 中止：AbortRegistry 同款 AtomicBool；检查点在每个步骤边界（当前步骤跑完即停，状态 aborted）。
- 进度事件负载：`{ runId, fileName, stepIndex, stepType, state, okFiles, totalFiles, message }`（camelCase）。

### 3.2 ai-template 步骤 prompt

```
你是结构化笔记助手。严格按照以下模板结构输出 markdown（保留模板的标题层级与段落骨架，
用给定内容填充；模板中的说明性注释删除）：
<模板正文>
<附加指令（可选）>
待处理内容：
<截断至 24000 字符的 PDF 文本>
```

- LLM 调用复用 `ai::consolidate` 同款非流式模式（AiConfig 校验在 run 入口）；温度默认，超时 120s/文件步骤。
- 输出即笔记正文；`create-note` 步骤 tags = 步骤参数 tags ∪ 模板 frontmatter tags（去重）。

### 3.3 依赖与校验（D3 纯函数）

`validate_steps(steps) -> Result<(), String>`：
- ai-template 必须带 templateFileName（Builder 下拉限制来源，引擎再校验模板文件存在）
- create-note 的前置步骤链中必须存在 pdf-extract 或 ai-template（否则无内容来源）
- save-resource / pdf-extract 顺序无约束；管道可为空 → 拒绝保存

### 3.4 失败语义

- 步骤失败 → 文件 Failed(reason)（reason 含步骤类型）；已生成的中间产物不回滚（如原件已入库则保留）。
- 重试失败项 = 以同管道新 run 只含失败文件（前端组装）。

## 4. 前端交互

- **Builder**：参照 ImportNotesDialog 弹层骨架；步骤行 = 图标+类型名+参数摘要+上移/下移/删除图标钮；「添加步骤」下拉（RailMenu 同款模式）；模板下拉数据来自 useTemplates。
- **Run 对话框**：管道下拉 + 文件多选（dialog，pdf 过滤）+ 文件状态列表（图标：排队 Clock/运行 Spinner/成功 Check/失败 Alert，失败行展开原因）+ 产出笔记胶囊（点击 onOpenNote）+ 底部「重试失败项」「中止」。
- 入口：RailMenu「↑」下拉加「流程管道…」（title+aria-label）。

## 5. 次序与回滚

- **实现排全队列末尾**：依赖 note-templates（模板数据源）与 settings-sync Step A（lib.rs/Cargo.toml 追加冲突）；`pdf-extract` crate 新增在其时点引入。
- 回滚：删两表迁移回退（v8 增量）+ 模块删除；无既有行为耦合。
- 风险：pdf-extract 对畸形 PDF 可能 panic——executor 用 `catch_unwind` 包裹单文件解析，降级为该文件 Failed（不拖垮批次）。

## 6. 测试策略

- validate_steps 全分支单测；store 重名 -2/CRUD 单测
- executor：假 StepExecutor + 假 LLM 跑编排（成功/中途失败/中止/并发 2 顺序正确）；pdf.rs 用极小内置 PDF fixture（含文本层）+ 无文本 fixture 双路径
- 前端 tsc + build；Builder/Run 手动验收
