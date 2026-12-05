# design.md — 画布白板手绘层

## 1. 总体结构

```
CanvasView
  ├─ 笔画层 <svg>（世界坐标，渲染于卡片层之下）
  ├─ 卡片/组层（现有 CanvasNoteCard / CanvasGroupBox）
  └─ 工具条（现有 + 四模式切换 + 画笔属性浮层）
```

```
绘制流：pointerdown(画笔模式) ─▶ pointermove 采点+抽稀 ─▶ pointerup 成笔
       ─▶ 本地 strokes 副本 ─(diff 防抖 800ms)─▶ canvas_save_strokes
```

## 2. 模块划分

| 位置 | 职责 |
|---|---|
| `src-tauri/src/storage/schema.rs` | 迁移 v7 `canvas_strokes` |
| `src-tauri/src/canvas/service.rs`（扩展） | strokes CRUD（独立函数区，note 型 join 逻辑不混入） |
| `src-tauri/src/commands/canvas.rs` | +3 命令 |
| `src/hooks/useStrokes.ts`（新增） | 笔画副本、工具模式状态、操作栈（undo/redo）、防抖保存 |
| `src/components/CanvasView.tsx`（扩展） | 模式路由的 pointer 处理、笔画层 SVG、工具条改造 |
| `src/components/CanvasToolbar.tsx`（拆出，新增） | 工具条 + 画笔属性浮层（从 CanvasView 拆出防膨胀） |
| `src/lib/canvasMath.ts` | + 点抽稀（Ramer–Douglas–Peucker 或距离阈值）、笔画包围盒、点到折线距离（橡皮命中） |
| `src/lib/types.ts` / `api.ts` | Stroke 类型与三命令封装 |

## 3. 数据模型（迁移 v8，多画布任务 v7 先行）

```sql
CREATE TABLE canvas_strokes (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL REFERENCES canvases(id),
  kind TEXT NOT NULL CHECK (kind IN ('path','text')),
  color TEXT NOT NULL DEFAULT '#1f2937',
  width REAL NOT NULL DEFAULT 2,        -- path 线宽；text=字号
  text TEXT,                            -- kind='text' 内容
  points_json TEXT,                     -- kind='path'：[[x,y],…] 相对包围盒整数坐标
  x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0,
  w REAL NOT NULL DEFAULT 0, h REAL NOT NULL DEFAULT 0,  -- 包围盒（世界坐标）
  z REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_canvas_strokes_canvas ON canvas_strokes(canvas_id);
```

- 点序列存**相对包围盒左上角的整数坐标**（四舍五入，体积约为浮点的 1/3）；渲染时 offset 回加。
- 前端类型：
```ts
type CanvasStroke = { id: string; kind: "path"|"text"; color: string; width: number;
  text: string | null; points: [number, number][] | null;   // 绝对世界坐标（前端展开后）
  x: number; y: number; w: number; h: number; z: number; };
```
序列化传输用绝对坐标（简单），落库前由后端算包围盒并归一化——**取舍**：为避免两端坐标语义歧义，最终定：**传输与存储都用绝对坐标点列**（整数化由前端抽稀时完成），后端仅存 points_json 原文 + 透传 bbox 字段由前端计算提供。后端不做几何处理（与 items 的成员几何在前端结算同一原则）。

## 4. 命令契约

| 命令 | 入参 | 返回 |
|---|---|---|
| `canvas_strokes_get` | — | `CanvasStroke[]` |
| `canvas_save_strokes` | `{ strokes: StrokePatch[] }` | `CanvasStroke[]`（保存后全量） |
| `canvas_delete_strokes` | `{ ids: string[] }` | `{ deleted: number }` |

`StrokePatch { id, kind?, color?, width?, text?: string|null, points?: [number,number][]|null, x?, y?, w?, h?, z? }`——**严格三态语义**（缺省=不变，null=清空，有值=设值），与 canvas_items upsert 同实现模式（serde Option<Option<T>> + 自定义反序列化）。

## 5. 交互设计

### 5.1 模式状态机

```
tool: "select" | "pen" | "eraser" | "text"   （useStrokes 持有）
select   ：现有全部行为不变
pen      ：pointerdown 在空白处即起笔（卡片上方按下也画——与 R2 一致，绘制优先）
           采点：pointermove 距上点 ≥ 2px(屏幕) 才记；松手 RDP 抽稀(ε=1.2 世界单位)后成笔
eraser   ：pointermove 实时命中检测（点到折线距离 ≤ max(8/k, width)）命中即删（本地立即消失，入 undo 栈）
text     ：点击落点 → 行内 textarea（世界坐标定位，字号=width）→ Enter/失焦保存；Esc 取消
```

- pen/eraser/text 模式下：滚轮缩放保留；**空格按住拖拽或中键拖拽 = 平移**（select 模式空白拖拽平移不变）。
- 撤销栈：`{ do: () => void, undo: () => void }` 闭包对（本地副本操作 + 标脏），上限 100 步。

### 5.2 工具条

- 追加：模式组（MousePointer2 选择 / Pen 画笔 / Eraser 橡皮 / Type 文字，当前态 ring 高亮，全部 title+aria-label）。
- pen 激活时浮出属性浮层：颜色圆点（TAG_COLOR_OPTIONS + 黑/灰，当前勾选）+ 粗细三档（点大小预览）。
- 图标新增：MousePointer2Icon/PenIcon/EraserIcon/TypeIcon（TypeIcon 已有）、UndoIcon/RedoIcon（补）。ui-minimalism 遗留未消费图标优先复用。

### 5.3 渲染

- `<svg>` 与卡片层同 transform 容器；所有 path 合并为**按颜色分组**的少量 `<path>` 元素（d 拼接）减少 DOM 节点；text 型渲染 `<foreignObject>` 或 SVG `<text>`（选 `<text>`，编辑态才挂 textarea）。
- k<0.3 时笔画可降级为简化路径（抽稀已存点足够，无需二次处理）。

## 6. 兼容与次序

- 迁移 v7 增量建表；旧库无损；回滚 = 删表 + revert。
- `canvas_get` 不变，既有画布功能零影响。
- **实施次序**（文件冲突约束）：
  - 后端（schema v7 + canvas/service.rs + commands/canvas.rs + lib.rs）必须等 **settings-sync Step A** 收工（lib.rs/schema.rs 归它当前所有）
  - 前端（types/api/hooks index/Icons/CanvasView）必须等 **settings-sync Step B** 收工（types.ts/api.ts/hooks/index.ts 归它）
  - 两路均可在对方收工后**并行**（后端 src-tauri / 前端 src 互不相交）

## 7. 测试策略

- 后端：strokes CRUD 单测（批量 upsert 三态、删除、空库）、迁移 v7 存在性断言
- 前端：canvasMath 纯函数单测（抽稀/包围盒/点线距离）；tsc + build
- 手动验收：PRD 清单逐条（重点：模式切换不误触卡片、undo 序列、重启还原）
