<!-- TRELLIS:START -->
# Trellis Instructions

These instructions are for AI assistants working in this project.

This project is managed by Trellis. The working knowledge you need lives under `.trellis/`:

- `.trellis/workflow.md` — development phases, when to create tasks, skill routing
- `.trellis/spec/` — package- and layer-scoped coding guidelines (read before writing code in a given layer)
- `.trellis/workspace/` — per-developer journals and session traces
- `.trellis/tasks/` — active and archived tasks (PRDs, research, jsonl context)

If a Trellis command is available on your platform (e.g. `/trellis:finish-work`, `/trellis:continue`), prefer it over manual steps. Not every platform exposes every command.

If you're using Codex or another agent-capable tool, additional project-scoped helpers may live in:
- `.agents/skills/` — reusable Trellis skills
- `.codex/agents/` — optional custom subagents

Managed by Trellis. Edits outside this block are preserved; edits inside may be overwritten by a future `trellis update`.

<!-- TRELLIS:END -->

## 版本号迭代（强制）

每次更新（代码、文档、依赖）都必须同时迭代项目版本号，遵循语义化版本 `MAJOR.MINOR.PATCH`：

| 改动规模 | 判定 | 版本变化 |
|---|---|---|
| 小改动 | bug 修复、文案/样式微调、单文件小修改、文档更新 | PATCH +1 |
| 中等改动 | 新增功能、单模块重构、行为调整 | MINOR +1，PATCH 归零 |
| 大改动 | 架构调整、破坏性变更、跨模块大重构、对外发布 | MAJOR +1，MINOR/PATCH 归零 |

版本号必须在以下位置保持一致，提交前逐一核对：

- `package.json` → `version`
- `package-lock.json` → 顶层与 `packages[""]` 的 `version`
- `src-tauri/Cargo.toml` → `version`
- `src-tauri/tauri.conf.json` → `version`
- `src-tauri/Cargo.lock` → `[[package]]` 中 `name = "qynote"` 的 `version`（手动同步）

判定有歧义时按更高一档处理。

