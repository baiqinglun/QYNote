# design.md — 无限画布（组卡片平级）

## 1. 总体结构

```
NavigationRail「工作视图」
  ├─ 笔记网格 (notes)      # 现有
  ├─ 画布 (canvas)         # 新增：CanvasView
  └─ 资料库 (resources)    # 现有
```

数据流：

```
网格「添加到画布」/ 画布内「从库添加」──▶ canvas_create_item ──▶ DB
拖拽/缩放/组成员变化 ──(防抖 800ms 批量)──▶ canvas_upsert_items ──▶ DB
进入画布 ──▶ canvas_get 全量项 ──▶ 前端渲染（单层 transform 容器）
```

## 2. 模块划分

| 位置 | 职责 |
|---|---|
| `src-tauri/src/canvas/mod.rs` + `canvas/service.rs`（新增领域） | canvas_items CRUD、成员几何结算、失效标记；与 notes 领域解耦，仅引用 notes 表 id |
| `src-tauri/src/commands/canvas.rs` | 4 个命令薄封装 |
| `src-tauri/src/storage/schema.rs` | 迁移 v6：`canvas_items` 表 |
| `src/components/CanvasView.tsx`（新增） | 画布视口（pan/zoom/框选）+ 卡片/组渲染 |
| `src/components/CanvasNoteCard.tsx`、`CanvasGroupBox.tsx`（新增） | 两类实体渲染件 |
| `src/hooks/useCanvas.ts`（新增） | 项加载、选中集、防抖批量保存、成员结算 |
| `src/lib/constants.ts`、`NavigationRail.tsx`、`App.tsx` | section 扩展 + 入口 + 路由 |

## 3. 数据模型（迁移 v6）

```sql
CREATE TABLE canvas_items (
  id TEXT PRIMARY KEY,                -- UUID
  canvas_id INTEGER NOT NULL DEFAULT 0,   -- D2：预留多画布，MVP 恒 0
  item_type TEXT NOT NULL CHECK (item_type IN ('note','group')),
  note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,  -- note 型引用；组为 NULL
  stale_title TEXT,                   -- 笔记删除后的失效显示名（note_id 置 NULL 前快照）
  parent_group_id TEXT REFERENCES canvas_items(id) ON DELETE SET NULL,
                                      -- 仅 note 型可指向 group；group 必须为 NULL → 组不可嵌套
  title TEXT NOT NULL DEFAULT '',     -- 组标题（note 型冗余存当前标题，便于列表显示）
  x REAL NOT NULL DEFAULT 0,
  y REAL NOT NULL DEFAULT 0,
  width REAL NOT NULL DEFAULT 280,
  height REAL NOT NULL DEFAULT 160,
  z REAL NOT NULL DEFAULT 0,          -- 叠放序，拖动置顶
  color TEXT,                         -- 组颜色（主题色板 key），note 型 NULL
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_canvas_note_unique ON canvas_items(canvas_id, note_id)
  WHERE note_id IS NOT NULL;          -- 同一笔记在一张画布上只放一份
CREATE INDEX idx_canvas_parent ON canvas_items(parent_group_id);
```

- `note_id ON DELETE SET NULL` + 删除前 service 层快照 `stale_title` → 失效标记（R2）。
- 组被删除时成员 `parent_group_id` 置 NULL（成员保留原位）→ 与 D3 一致。
- 部分唯一索引天然允许组行 note_id 为 NULL。

## 4. 后端契约（camelCase）

```ts
type CanvasItem = {
  id: string; itemType: "note" | "group";
  noteId: string | null; staleTitle: string | null;
  parentGroupId: string | null;
  title: string; x: number; y: number; width: number; height: number;
  z: number; color: string | null;
  // note 型附带的同源渲染数据（join notes/tags 一次带回，避免逐项查询）：
  excerpt: string | null; tags: string[]; kind: NoteKind | null;
  noteExists: boolean;
};
```

命令：

| 命令 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `canvas_get` | — | `CanvasItem[]` | 全量（单画布项数量级 ≤ 千，全量拉取合理） |
| `canvas_create_item` | `{ itemType, noteId?, title?, color? }` | `CanvasItem` | 位置由前端传入（视口中心附近）或默认 0,0 |
| `canvas_upsert_items` | `{ items: CanvasItemPatch[] }` | `CanvasItem[]` | 批量位置/尺寸/z/成员/组标题颜色变更；事务内执行 |
| `canvas_delete_items` | `{ ids: string[] }` | `{ deleted: number }` | 组删除→成员 parent 置 NULL；失效项清理走同一命令 |

成员几何结算（拖卡片进/出组）在**前端**判定（拖拽结束时的几何包含测试），后端只存结果——后端不重算几何，保持 service 薄。

## 5. 前端设计

### 5.1 视口与变换（自研，不引依赖）

- 单容器 `transform: translate(px, py) scale(k)`，`k ∈ [0.1, 3]`；滚轮以指针为中心缩放（`pointer 坐标不变`方程解 px/py）。
- 空白处按下拖拽 = 平移；卡片/组上按下拖拽 = 移动实体（多选时整体移动）。
- 框选：空白处按住 Shift 或左键框选（与平移区分：空白**单击拖拽=平移**，**Ctrl+拖拽=框选**，避免语义冲突）；命中测试用世界坐标矩形相交。
- 缩放 < 0.5 时卡片降级为标题胶囊（`CanvasNoteCard` 内部按 k 切换渲染密度）。
- 「回到内容」：计算所有项包围盒 → 反解 px/py/k 适配视口（留 10% padding）。

### 5.2 状态与保存

- `useCanvas`：React Query 持有 `canvas_get` 结果；本地 mutable 副本驱动拖拽（60fps），变更集 diff 后防抖 800ms 调 `canvas_upsert_items`；组件卸载/section 切换时 flush。
- 拖拽期间禁用 React Query 缓存回写冲突：保存成功后仅 invalidate 无正在拖拽的项（简化：保存后 setQueryData 用本地最新态覆盖）。

### 5.3 添加路径

- `GridNoteCard` 上下文菜单加「添加到画布」（调 `canvas_create_item`，传视口中心世界坐标——网格视图无视口，传 0,0 由画布首次进入时做一次空闲位散布）。
- 画布工具条「从库中添加」：弹出轻量搜索列表（标题/标签 contains，数据来自现有 `useNotes`），点击落点为当前视口中心附近空闲位（简单网格探测：从中心螺旋找无重叠位置）。

## 6. 兼容性与回滚

- 迁移 v6 增量建表，旧库升级无损；回滚 = 删表 + revert（无数据依赖）。
- 与 ai-memory 任务的文件交集仅 `lib.rs` / `commands/mod.rs` 注册处——**canvas 实现严格排在 ai-memory 完成之后**。
- 性能预算：千项级渲染降级策略（缩略渲染已含）；拖拽 60fps 由本地副本+transform 保证。

## 7. 测试策略

- service 单测：CRUD、note_id 唯一约束冲突、组删除成员置 NULL、笔记删除失效快照、组不可嵌套校验（parent 指向 note 型或组型 parent 时拒绝）。
- 前端：tsc + build；视口数学（缩放反解、包围盒适配）抽纯函数单测（vitest 未配置则用最简 node 断言脚本或标注手动验证）。
- 手动验收：PRD 清单逐条。
