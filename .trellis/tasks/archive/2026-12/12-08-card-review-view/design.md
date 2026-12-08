# Design：卡片回顾视图

数据流单向：`useNotesGrid`（或直接 `listNoteCards` 查询）→ `applyReviewFilter(items, filter)` 纯函数 → 卡片游标状态。

## 1. 类型与常量

```ts
// src/lib/review.ts
export type ReviewRange =
  | { type: "preset"; preset: "1w-1m" | "1m-3m" | "3m-1y" | "before-1y" }
  | { type: "custom"; start: string; end: string };  // "YYYY-MM-DD"，含头含尾

export interface ReviewFilter {
  range: ReviewRange;
  tags: string[];              // 任一命中即通过（OR）
  kind: NoteKind | "all";
}

export function resolveRangeDays(range: ReviewRange, today: Date): { startMs: number; endMs: number }
// preset 相对 today 滚动：1w-1m = [today-30d 00:00, today-7d 23:59:59.999]；before-1y = [-∞, today-365d 23:59:59.999]
// custom：本地时区日界解析（沿用 src/lib/diaryTemplate.ts 的本地日期惯例）

export function applyReviewFilter(items: NoteGridItem[], filter: ReviewFilter, today: Date): NoteGridItem[]
// createdAt 解析为 ms（RFC3339 → Date.parse）后落区间 + tags OR 命中 + kind

export function pickRandomIndex(count: number, previous: number): number
// count<=1 → 0；否则 [0,count) 内排除 previous 的均匀随机
```

localStorage：`qynote.review.filter`（JSON；解析失败/非法值回退默认 `{range:{type:"preset",preset:"1m-3m"},tags:[],kind:"all"}`），读写封装成 `loadReviewFilter()/saveReviewFilter()` 可测纯函数（try/catch 包 localStorage）。

## 2. 接线（镜像 diary）

- `constants.ts`：`WorkspaceSection` 加 `"review"`。
- `NavigationRail.tsx`：照 diary 按钮块（:705 附近）加「回顾」按钮，图标从 `Icons.tsx` 现有集合选（如 History/Rotate 类；没有就近语义的用 diary 同款风格备选），`onSelectSection("review")`。
- `App.tsx`：
  - `executeAction` 的 `switchSection` 分支与 `workspaceViewKey`（:221 模式）按 diary 的处理方式补 "review"；
  - 主区懒加载渲染 `<ReviewView />`（React.lazy + Suspense，照 DiaryView :64 模式）；
  - 视图内点击卡片 → 现有 `requestAction({ type: "select", id })`（先 `switchSection notes` 再 select，镜像 diary 打开笔记的既有链路——实现时以 App 里 diary→notes 的真实调用为准，勿自创）。

## 3. ReviewView 组件结构

```
ReviewView
├─ 筛选栏：范围预设下拉/分段 + 自定义双 date input + 标签多选（chips，来源=当前卡片集 tags 去重）+ kind 下拉
├─ 卡片舞台：标题（大字）/摘录（clamp 6 行）/标签胶囊/创建日期；空态分支
└─ 底部控制条：上一张 · 第 x/N · 下一张 · 随机换一张
```

- 状态：`filter`（持久化）、`cursor`（number，结果集变化→复位 0 并重随）、随机历史仅记 `previous`。
- 结果集用 `useMemo(filter)`；「上一张/下一张」到头禁用（PRD 二选一选定：禁用式）。
- 样式沿用 GridNoteCard/现有卡片视觉令牌（bg-elevated/border/rounded 等 Tailwind 语义类），新组件放 `src/components/review/ReviewView.tsx`。

## 4. 测试

- `src/lib/review.test.ts`：resolveRangeDays 各 preset 边界（相对固定 today）、custom 含头含尾/起止同日/起倒置回退、applyReviewFilter 区间/标签 OR/kind/空集、pickRandomIndex 唯一元素与排除 previous、loadReviewFilter 非法 JSON 回退。

## 5. 红线

- 不碰 src-tauri/（12-07 后端代理在写）；不动 notes 既有过滤/列表行为；不新增 npm 依赖；diary/todos 接线语义不被破坏。
