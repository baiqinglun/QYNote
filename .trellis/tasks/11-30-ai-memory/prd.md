# AI 知识库记忆层：ai-memory 文件夹

## Goal

在应用内为 AI 建立可人工审阅的知识库记忆层：库根目录下的 `ai-memory/` 文件夹存放分层记忆（索引 / 主题摘要 / 有界变更日志 / 用户约定），笔记每次内容更新都有记录，AI 会话自动获得记忆上下文，从而"越用越懂"这个知识库。记忆存**地图与指针**（带 note id），不复制笔记正文。

## Background

- 现状：AI 助手（`src-tauri/src/ai/`）每次会话对知识库一无所知，只能靠工具现场检索；没有跨会话积累的认知。
- 模式参照：`CLAUDE.md`/`AGENTS.md`（人可审阅的项目记忆）与分层 agent memory（常驻小索引 + 按需主题 + 有界日志）。
- 关键结论（讨论定案）：只追加不整理会退化为"日志膨胀 + 摘要漂移"，所以必须**确定性记录 + LLM 整理**两层配合。

## Requirements

### R1 记忆文件夹（每个库一份）

- 库根目录下 `ai-memory/`，含：
  - `INDEX.md` — AI 管理的知识库概览与主题地图（整理时由 AI 重写）
  - `custom.md` — 用户拥有的持久约定（标签习惯、命名约定等），任何自动化流程不改写
  - `changelog.jsonl` — 有界变更日志（JSON Lines，每行一个事件）
  - `changelog-archive.jsonl` — 超限后最旧记录的挪移归档（记录不丢失）
  - `topics/` — 按主题的摘要（markdown，含 note id 引用）
- 新库与已有库打开时惰性创建模板；目录被手动删除后能自动重建。

### R2 确定性记录（不调 LLM）

- 所有笔记写路径成功后向 `changelog.jsonl` 追加一条事件：时间、动作（created/updated/deleted/imported）、note id、标题、类型、标签。**UI 与 AI 助手两条路径都要覆盖。**
- 记录为 best-effort：追加失败只记日志，绝不阻断笔记写操作。
- changelog 有界：超过上限（500 条）时最旧一半挪入 `changelog-archive.jsonl`，活跃文件保持精简；归档不删除（满足"每次更新都有记录"）。

### R3 AI 感知（注入）

- Agent 会话系统提示注入：`INDEX.md` + `custom.md` + changelog 最近条目（有字节预算，超限截断并注明"已截断"）。
- 记忆中引用笔记必须带 note id，AI 凭 id 调 `get_note` 取原文——记忆不是真相源，笔记才是。

### R4 整理（LLM 驱动，v1 手动触发）

- AI 面板提供「整理记忆」：读取 changelog（含归档）+ 现有 INDEX/topics + 库统计，单次 LLM 调用产出新 INDEX 与主题摘要，原子落盘；已折叠的 changelog 条目移入归档。
- `custom.md` 永不被整理改写；整理失败时不改动任何记忆文件。

### R5 透明可控

- AI 面板可查看记忆文件内容、触发整理、打开 ai-memory 文件夹；用户可手工编辑任何记忆文件。
- 设置中可关闭记忆功能（关闭后：不追加记录、不注入提示）；开关存 `app_settings`。

## Constraints

- 记忆追加在 `LibraryState` 锁内同步完成（本地文件，毫秒级）；**写路径上禁止发起任何网络/LLM 调用**。
- 无数据库迁移（纯文件层）；遵循 `.trellis/spec/backend/tauri-rust.md` 命令层与错误分层契约。
- 不引入向量库/嵌入，不复制笔记正文进记忆文件。

## Out of Scope (v1)

- 阈值触发的自动后台整理（仅手动「整理记忆」按钮）
- 语义检索/向量索引
- 记忆跨库同步、导出

## Acceptance Criteria

- [ ] 打开新库与已有库后 `ai-memory/` 存在且含全部模板文件
- [ ] UI 与 AI 助手分别执行新建/修改/删除/导入后，`changelog.jsonl` 出现对应记录（含 note id）
- [ ] 手动删除 `ai-memory/` 目录后，下一次笔记写操作自动重建且无报错
- [ ] 将 ai-memory 目录置为只读模拟失败时，笔记保存仍然成功，日志出现告警
- [ ] Agent 系统提示包含 INDEX/custom/changelog 尾部内容；超预算时截断且带标注
- [ ] 「整理记忆」成功后：changelog 已折叠条目进入归档、topics/ 出现或更新摘要、INDEX.md 更新、`custom.md` 内容原样保留
- [ ] 整理失败（如断网/无效 API Key）时不改动任何记忆文件，用户看到错误
- [ ] 关闭记忆开关后：无新记录写入、系统提示无记忆注入
- [ ] `cargo test` 全部通过；memory 模块有单测（追加/截断/归档/模板/损坏行容错/整理落盘与失败不落盘）
