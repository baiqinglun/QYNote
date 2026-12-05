# design.md — 流程图工具（流程图↔大纲双模式）

## 1. 数据模型：大纲树即文件

```markdown
---
title: 用户下单流程
---

- 打开商城
  - 浏览商品
    - 加入购物车
  - 搜索直达
- 登录校验
  - 已登录 → 下单
  - 未登录 → 登录/注册
- 支付
```

- 缩进层级 = 树；`-` 列表项 = 节点；frontmatter 仅 `title`（v1）。
- 解析容错：2/4 空格与 Tab 混用缩进归一；非法超缩进按最近合法父级挂载。
- 互转纯函数：`parseOutline(md) -> OutlineNode[]` / `serializeOutline(nodes) -> md`（往返无损，round-trip 单测）。

```ts
type OutlineNode = { id: string; text: string; children: OutlineNode[]; collapsed?: boolean };
// id 仅前端态（编辑定位用），序列化时不落盘
```

## 2. 模块划分

| 位置 | 职责 |
|---|---|
| `src-tauri/src/flowcharts/store.rs`（新增域） | 文件 CRUD + 解析/序列化 + 文件名过滤 |
| `src-tauri/src/commands/flowcharts.rs` | list/get/save/delete/rename 五命令 |
| `src-tauri/src/storage/library.rs` | `flowcharts_dir` + 惰性创建 |
| `src-tauri/src/sync/manifest.rs`（与 templates 同点扩展） | scan 加 `flowcharts/*.md`（meta=None） |
| `src/components/FlowchartView.tsx`（新增工作视图） | 文档列表 + 双模式编辑区壳 |
| `src/components/outline/OutlineEditor.tsx`（新增） | 树编辑器（快捷键/折叠/行内编辑） |
| `src/components/outline/OutlineToMermaid.ts`（新增） | 树 → `graph TD` 代码生成（编号 id N1/N2…，标签转义） |
| `src/hooks/useFlowcharts.ts` | 文档列表、当前文档防抖保存、模式偏好（localStorage per 文档） |

## 3. 关键设计

### 3.1 双模式同源

- 唯一数据源 = `OutlineNode[]`（useFlowcharts 持有 + 防抖 800ms 序列化落盘）。
- 大纲模式直接编辑树；流程图模式 `OutlineToMermaid` 现算 mermaid 代码 → 复用 `MermaidDiagram` 渲染（key=树内容 hash，避免无谓重渲染）。
- 双击流程图节点 → `mermaid` 渲染的节点不可直接编辑 → **改为弹出轻量输入框（节点文本回填）→ 确认后按 id 回写树**（mermaid 节点 id 与树节点 id 一一对应：生成时用 N<index> 并维护映射表）。

### 3.2 mermaid 生成规则

- 父 → 子：`N1 --> N2`；多子级自然展开（TD 自上而下）。
- 节点形状：叶子用 `[文本]`，有子级用 `[文本]` 统一矩形（v1 不做菱形判断/圆角差异——形状语义属于数据模型扩展）。
- 文本转义：`"`/`[`/`]`/换行 处理；超长文本截 40 字符加 `…`（title 属性不进 mermaid，接受）。
- 节点上限保护：>200 节点时流程图模式提示「节点过多，建议折叠后查看」并只渲染展开部分。

### 3.3 同步扩展

- 与 note-templates 的 `templates/` 扩展同一改动点（`scan_local` 增目录、meta=None、reconcile 跳过）——**两任务谁先到谁加 scan 目录列表，后到的加自己那行**，冲突面极小；implement.md 注明。

### 3.4 视图集成

- `WorkspaceSection` 加 `"flowcharts"`；NavigationRail 工作视图组第四项（新 DiagramIcon，1.75 线宽风格）。
- App.tsx section 路由分支；与画布互不干扰（各自独立视图状态）。

## 4. 次序与回滚

- 后端排 settings-sync Step A 之后（lib.rs）；前端排 types.ts/api.ts/hooks index 冲突链尾（白板、模板之后）。
- 回滚：删 flowcharts/ 目录与命令注册即无痕；scan 扩展独立 revert。

## 5. 测试策略

- parseOutline/serializeOutline round-trip、混合缩进容错、空文档单测
- OutlineToMermaid：转义/深度树/映射表一致性单测
- store CRUD/文件名过滤/惰性建目录单测
- 同步扩展挂假 S3 全流程回归
- 前端 tsc + build；双模式手动验收
