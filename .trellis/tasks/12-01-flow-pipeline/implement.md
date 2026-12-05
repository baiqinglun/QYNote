# implement.md — 流程管道执行清单

> **次序约束**：全队列末尾。前置：settings-sync Step A、note-templates（模板数据源）、白板（lib.rs/types.ts 串行冲突）均收工。
> 每步可编译可测试。

## Step 1 后端：存储与校验

- [ ] 迁移 v8（pipelines + pipeline_runs）+ db.rs 登记
- [ ] `pipeline/store.rs`：CRUD（重名 -2）+ `validate_steps` 纯函数 + 单测
- [ ] `commands/pipeline.rs`：pipelines_list/save/delete + runs_list + lib.rs 注册

验证：`cargo test` && `cargo build`

## Step 2 后端：执行引擎

- [ ] `Cargo.toml`：新增 `pdf-extract`
- [ ] `pipeline/pdf.rs`：文本提取 + 无文本层检测 + 24k 截断标注；catch_unwind 包裹；fixture 双路径单测
- [ ] `pipeline/executor.rs`：StepExecutor trait + 4 实现（save-resource 复用 resources 导入、pdf-extract、ai-template 走 call_llm 模式、create-note 走 notes::service）；并发 2 队列、中止检查点、progress 事件、运行落库；假 LLM/假执行器单测（成功/失败隔离/中止）
- [ ] `pipeline_run` / `pipeline_abort` 命令 + lib.rs 注册

验证：`cargo test` && `cargo build`（0 warning）

## Step 3 前端

- [ ] types.ts/api.ts：PipelineDef/Step/Run 等类型 + 命令封装 + `pipeline://progress` 订阅类型
- [ ] `hooks/usePipeline.ts` + index 导出
- [ ] `pipeline/PipelineBuilderDialog.tsx`：编排（添加/排序/删除/参数/保存/重名校验）
- [ ] `pipeline/PipelineRunDialog.tsx`：选管道+选文件+实时状态列表+产出笔记+重试失败项/中止
- [ ] RailMenu「↑」入口「流程管道…」；极简图标钮规范
- [ ] ShortcutDialog 数据源（ShortcutsSection）如无新快捷键则不动

验证：`npx tsc --noEmit` && `npm run build`

## Step 4 全量检查

- [ ] `cargo test` + `tsc` + `build` 全绿
- [ ] PRD 验收清单逐条手动验证（端到端 3 PDF 场景必测）
- [ ] trellis-check → 提交

## 手动验收脚本

1. Builder 建管道：原件入库→PDF解析→AI模板解析（选读书模板）→生成笔记（long）→保存
2. 非法管道（无内容来源的 create-note）保存被拦
3. 端到端 3 个文本 PDF → 全部成功，笔记正文符合模板结构、标签=模板∪步骤、原件在资料库、网格可搜到
4. 混入 1 个扫描件 → 该文件失败明示无文本层，其余完成；「重试失败项」换有效文件成功
5. 运行中点中止 → 当前文件完成后停止；重启应用管道与运行历史仍在
