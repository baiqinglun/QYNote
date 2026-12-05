# design.md — AI 知识库记忆层（ai-memory）

## 1. 总体结构

```
<库根>/
  notes/  resources/  qynote.db      # 现有布局不变
  ai-memory/                          # 新增：每个库一份，用户可见可编辑
    INDEX.md                          # AI 管理：知识库概览 + 主题地图（整理时重写）
    custom.md                         # 用户拥有：持久约定，自动化永不改写
    changelog.jsonl                   # 活跃变更日志（JSON Lines，≤500 条）
    changelog-archive.jsonl           # 归档（超限挪移，记录不丢失）
    topics/<topic>.md                 # 主题摘要（markdown，含 note id 引用）
```

两条数据流：

```
写路径（同步、确定性、无 LLM）：
  create/save/delete/import ──成功──▶ changelog.jsonl 追加一条事件（best-effort）

读路径（注入 + 整理）：
  agent 会话启动 ──▶ 读 INDEX + custom + changelog 尾部 ──▶ 注入系统提示
  「整理记忆」（手动）──▶ 读 changelog+INDEX+topics+库统计 ──▶ 单次 LLM ──▶ 原子重写 INDEX/topics
```

## 2. 模块划分与职责

| 位置 | 职责 |
|---|---|
| `src-tauri/src/ai/memory.rs`（新增） | 记忆存储层：模板生成、事件追加、读取、截断归档、损坏行容错、注入上下文组装 |
| `src-tauri/src/ai/consolidate.rs`（新增） | LLM 整理流程：收集输入 → 调 LLM（注入假实现便于测试）→ 解析输出 → 原子落盘 |
| `src-tauri/src/storage/library.rs` | `LibraryPaths` 增加 `ai_memory_dir` 字段 |
| `src-tauri/src/ai/agent.rs` | `build_system_prompt` 增加 memory 上下文参数 |
| `src-tauri/src/commands/ai.rs`、`commands/notes.rs` | 新命令 + 写路径挂接 |
| `src-tauri/src/ai/tools.rs` | AI 工具写路径挂接 |
| `src/lib/api.ts` + `src/hooks/useAiMemory.ts`（新增） | 前端命令封装 |
| `src/components/AiPanel.tsx` | 记忆区块（状态、查看、整理按钮、打开文件夹） |
| `src/components/SettingsDialog.tsx` | 记忆开关 |

## 3. 关键设计决策

### 3.1 挂接点：调用层而非 service 内部

`notes::service` 函数签名是 `(conn, notes_dir)`，是纯存储层；而记忆需要库根目录概念，且服务层不应知道 AI 的存在。因此挂接在**调用层**的两处（均已持有 `LibraryState` 锁，可直接拿 `paths.ai_memory_dir`）：

- UI 路径：`commands/notes.rs` 的 `create_note` / `save_note` / `delete_note` / `import_notes` 成功返回前调用 `memory::record_event(...)`
- AI 路径：`ai/tools.rs` 的 `create_note` / `update_note` / `delete_note` 成功分支调用同一函数

拒绝的备选：给 service 全部写函数加 `ai_memory_dir: Option<&Path>` 参数（侵入 5 个签名、污染存储层语义）。

事件载荷从各写函数的返回值取（`NoteDetail` / `SaveResult` 已含 id/title/kind/tags），不在 service 内做标签 diff（v1 记录保存后的标签全量即可）。

### 3.2 changelog 用 JSONL 而非 markdown

- 一行一事件：`{"at":"2026-11-30T12:34:56Z","action":"created","noteId":"<uuid>","title":"…","kind":"card","tags":["…"]}`
- 追加安全（单行原子性）、机器可读、LLM 整理时结构化解析
- 人类可读性由前端 AI 面板渲染保证，而非文件格式本身
- 损坏行（半行写入等）：读取时跳过并在计数中标记，不报错

### 3.3 有界策略：挪移归档而非删除

写入时检查行数：`changelog.jsonl` > 500 条 → 最旧 250 条原子挪入 `changelog-archive.jsonl`（读→截→重写活跃文件、追加归档文件）。满足 PRD"每次更新都有记录"（归档永久保留、可审阅、可被整理读取），同时活跃文件保持小。

### 3.4 注入预算

`ai_agent_start` 组装（锁内读取，锁外拼接进 prompt）：

| 内容 | 预算 |
|---|---|
| `INDEX.md` | ≤ 4 KB |
| `custom.md` | ≤ 4 KB |
| changelog 最近条目 | 最近 20 条 |

总预算 8 KB；单项超预算截断并注入"（已截断）"标注。文件不存在视为空（惰性重建兜底）。

### 3.5 整理协议（consolidate）

1. **输入**：changelog（活跃+归档，各截断至前 500 条）+ 现 INDEX.md + topics/ 现状 + 库统计（笔记总数、标签频次表，来自现有 `list_notes` / `list_tags`）
2. **调用**：单次非流式 `/chat/completions`（复用 `AiConfig` 与现有 reqwest client 模式），要求 JSON 输出：
   ```json
   { "indexMd": "…", "topics": [ { "name": "机器学习基础", "contentMd": "…" } ] }
   ```
   topics 为**全量语义**（输出即最终状态），实现按输出重建 `topics/` 目录，避免增量合并逻辑。
3. **落盘（原子）**：全部写入 `.tmp` 后 rename 替换；成功后才把已折叠的 changelog 挪入归档
4. **失败**：任何一步失败返回 `AppError::Ai`，所有记忆文件保持原样
5. 整理函数把"调用 LLM"抽象为 `async fn(config, prompt) -> String` 参数，测试注入假实现

### 3.6 开关与设置

`app_settings` 键 `ai_memory_enabled`（缺省 `"1"` = 开）。关闭时：`record_event` 直接返回、注入组装返回 `None`、前端隐藏记忆区块。复用现有 `ai_model` 的 settings 读写模式。

### 3.7 custom.md 的所有权边界

- 模板由内置代码生成（含使用说明注释），非 LLM 生成
- 整理流程**不读取 custom.md 作为输出素材、不写它**；只原样注入系统提示
- INDEX.md / topics/ 归 AI 管理，用户可改但整理时会覆盖（UI 文案明示）

## 4. 数据结构

```rust
// memory.rs
pub struct MemoryEvent {
    pub at: String,        // UTC ISO-8601
    pub action: MemoryAction, // Created | Updated | Deleted | Imported
    pub note_id: String,
    pub title: String,
    pub kind: String,      // card | long | table
    pub tags: Vec<String>,
}

pub struct MemoryContext {   // 注入给 agent 的已组装文本
    pub index_md: String,
    pub custom_md: String,
    pub changelog_tail: String,   // 已格式化的最近条目
    pub truncated: bool,
}
```

命令返回（camelCase 序列化，遵循现有 IPC 契约）：

```ts
// api.ts
type AiMemoryOverview = {
  enabled: boolean;
  dirPath: string;
  indexMd: string;
  customMd: string;
  changelog: { at: string; action: string; noteId: string; title: string; kind: string; tags: string[] }[];
  changelogTotal: number;   // 活跃+归档
  topics: { name: string; contentMd: string }[];
  lastConsolidatedAt: string | null;  // INDEX.md frontmatter 读取
};
```

## 5. 兼容性与回滚

- **无 DB 迁移**：纯文件层，旧库打开时惰性建目录；切换库目录（`switch_root`）天然随 root 走
- **回滚**：关闭开关即逻辑回滚；彻底回滚 = 删除 `ai-memory/` 目录 + git revert，无残留状态
- **风险**：写路径锁内多一次文件 append——本地 SSD 毫秒级，与现有 notes 正文落盘同量级；`save_note` 高频自动保存下 changelog 追加开销可忽略

## 6. 测试策略

- `memory.rs` 单测：模板生成、追加/读取、500 条截断归档、损坏行跳过、预算截断、注入组装（含空文件）
- `tools.rs` 集成：AI 工具 create/update/delete 后 changelog 出现对应事件
- `consolidate.rs`：假 LLM 返回合法/非法 JSON 两条路径——落盘成功且 changelog 归档、失败不落盘
- `commands/notes.rs` 挂接：现有 service 测试外补 UI 路径事件断言
- 前端：`tsc --noEmit` + 构建通过（组件逻辑轻，不强制组件测试）
