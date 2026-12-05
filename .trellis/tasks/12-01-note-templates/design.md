# design.md — 笔记模板

## 1. 模板文件格式

```
<root>/templates/
  读书笔记模板.md
  会议纪要.md
```

```markdown
---
kind: card
tags: [读书, 输出]
---

## 一句话总结

## 三个要点

- 
```

- 文件名 = 模板名（保存时过滤 Windows 非法字符，冲突加 `-2` 递增后缀）
- frontmatter 用 `---` 围栏的极简解析（kind 单值、tags YAML 流式数组；手写解析不引 yaml 库；解析失败按默认 card/空 tags 容错）
- 正文 = frontmatter 之后原文

## 2. 模块划分

| 位置 | 职责 |
|---|---|
| `src-tauri/src/templates/mod.rs` + `store.rs`（新增领域） | 文件 CRUD + frontmatter 解析（纯函数可测） |
| `src-tauri/src/commands/templates.rs` | `templates_list` / `templates_upsert` / `templates_delete` |
| `src-tauri/src/storage/library.rs` | `LibraryPaths.templates_dir` + 库打开惰性建目录 |
| `src-tauri/src/sync/manifest.rs`（Step A 后扩展） | scan_local 纳入 `templates/*.md`（meta None）；reconcile 跳过 |
| `src/lib/templates.ts`？→ 否：类型进 types.ts、封装进 api.ts（隔离模式一致） | |
| `src/hooks/useTemplates.ts`（新增） | 列表查询 + upsert/delete mutations |
| `src/components/TemplatePickerDialog.tsx`（新增） | 选择/管理双态对话框 |
| `src/components/NavigationRail.tsx` / `GridNoteCard.tsx` / `NoteEditor.tsx` | 三入口最小改动 |

## 3. 契约（camelCase）

```ts
type NoteTemplate = { fileName: string; name: string; kind: NoteKind; tags: string[]; content: string };
type TemplateUpsertInput = {
  fileName: string | null;   // null=新建；有值=更新该文件（name 与现名不同=改名）
  name: string;              // 模板名（决定文件名）
  kind: NoteKind;
  tags: string[];
  content: string;
};
```

| 命令 | 入参 | 返回 |
|---|---|---|
| `templates_list` | — | `NoteTemplate[]`（按文件名排序） |
| `templates_upsert` | `{ input: TemplateUpsertInput }` | `NoteTemplate`（含最终 fileName——改名/去重后的实际值） |
| `templates_delete` | `{ fileName: string }` | `{ deleted: boolean }` |

## 4. 关键设计

- **从模板创建** = 前端组装 `create_note({ kind, title, content, tags })`——零后端新逻辑，模板使用完全复用现有写路径（含 ai-memory 记录、恢复协议）。
- **同步扩展最小化**：scan 的目录遍历加一个 templates 分支；`ManifestEntry.meta = None` 表示"纯文件条目"，reconcile 对此类只做文件存在性确认、不碰 SQLite。墓碑/冲突逻辑天然复用。
- **对话框模式**：参照 ImportNotesDialog 的弹层结构（标题栏/内容区/底部按钮），列表+预览双栏；管理态为列表项上的悬停图标钮（重命名=行内输入、删除=ConfirmDialog 复用）。
- **NoteEditor 入口**：工具条追加一个图标钮（复用 CopyIcon，title「存为模板」；ui-minimalism 遗留未消费图标优先）。

## 5. 次序与回滚

- 后端（templates 域 + lib.rs）排在 settings-sync Step A 之后（lib.rs 冲突）；与 whiteboard 后端（schema v7 + lib.rs）互斥——**两后端串行**，先到先做。
- 前端（types/api/hooks/RailMenu/GridNoteCard/NoteEditor）排 whiteboard 前端之后（types.ts/api.ts/hooks/index.ts 冲突）。
- 同步扩展排 Step A 之后任意时点（sync/manifest.rs 归 Step A 现有）。
- 回滚：删除 templates/ 目录与命令注册即无痕；同步扫描扩展独立 revert。

## 6. 测试策略

- frontmatter 解析纯函数单测（完整/缺字段/坏格式/非法字符名）
- upsert 改名/去重后缀/删除单测；`templates_dir` 惰性创建
- 同步扩展：scan 含 templates 断言、reconcile 对 meta=None 跳过断言（挂 Step A 的假 S3 测试基建）
- 前端 tsc + build；对话框交互手动验收
