# 画布白板手绘层：写字与画图

## Goal

在现有无限画布上新增**手绘图层**：用户可切换画笔直接在画布上写字、画图（笔画）、放置文字框，与笔记卡片/组共存同一空间。笔画存独立 `canvas_strokes` 表，随画布平移缩放联动。

## Background

- 无限画布（任务 12-01-infinite-canvas）已落地：CanvasView 单容器 transform 视口、useCanvas 防抖批量保存、canvas_items 表（note/group 两类）、工具条极简规范。
- 白板以**画布手绘层**形态存在（用户定案）；画布数据在 SQLite，**不参与 S3 双向同步**（设置+同步任务 D2 决策：db 不上云），多设备不同步画布——已知悉接受。
- 「写字」= 手写笔画 + 文字框两种方式都支持。

## Decisions（推荐默认，最终总结呈现）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 存储 | 独立 `canvas_strokes` 表（迁移 v7），不混入 canvas_items（避免污染 note 型重 join）；新命令三件套，与 items 防抖保存同模式 |
| D2 | 工具模式 | 画布工具条增加四模式：**选择（现有）/ 画笔 / 橡皮 / 文字**；非选择模式下滚轮仍缩放、空格+拖拽（或中键拖拽）平移 |
| D3 | 画笔 | 颜色取标签色板色 + 黑/灰（默认黑），粗细 3 档（细/中/粗）；笔画点序列抽稀后存相对整数坐标 |
| D4 | 橡皮 | 笔画级擦除（指针经过命中笔画即整笔删除），非像素级 |
| D5 | 文字 | 点击落点 → 行内输入框（双击已有点可改）→ 失焦/Enter 保存为 text 型笔画 |
| D6 | 撤销重做 | 会话内操作栈（Ctrl+Z / Ctrl+Y），仅内存；不做跨会话历史 |
| D7 | 层级 | 笔画渲染在**卡片层之下**（画布表面注记语义）；画在卡片上会被卡片遮住，圈选卡片外围可见 |

## Requirements

### R1 数据与命令（后端）

- 迁移 v8（多画布任务占用 v7）：`canvas_strokes` 表（id/canvas_id TEXT REFERENCES canvases(id)/kind: path|text/color/width/text/points_json/z/x,y,w,h 包围盒/created_at/updated_at）。
- 命令：`canvas_strokes_get`（按 canvasId）、`canvas_save_strokes`（批量 upsert，含 text 型，按 canvasId）、`canvas_delete_strokes`（ids）。
- `canvas_get` 契约不变（strokes 走独立命令，避免既有前端改动）。

### R2 绘制交互（前端）

- 工具条四模式切换（极简图标钮 + title/aria-label；当前模式高亮）。
- 画笔：按住拖拽实时出线（pointer events 采集，screenToWorld 转世界坐标，抽稀：距离阈值合并点），松手成笔；绘制中禁止误触发卡片拖拽。
- 颜色/粗细选择浮层（画笔模式下工具条旁小浮层，复用标签色板）。
- 橡皮：指针命中笔画高亮提示，点击/拖过删除整笔。
- 文字：点击空白处行内输入；text 型笔画双击可再编辑。
- 撤销/重做：Ctrl+Z / Ctrl+Y 覆盖画笔/橡皮/文字操作；快捷键在 ShortcutDialog 数据源补充。

### R3 渲染与持久化

- 笔画用 SVG path 渲染于卡片层之下，跟随视口 transform；点数大时性能可接受（polyline 合并 path）。
- 保存：与 items 同模式——变更 diff 防抖 800ms 批量提交，卸载/切视图 flush；重启还原。

## Out of Scope (v1)

- 图形工具（矩形/箭头/连线）、像素级橡皮、压感
- 白板笔画 S3 同步（画布数据整体不同步，见 Background）
- 笔画选中移动/缩放编辑、手写识别

## Acceptance Criteria

- [ ] 工具条四模式切换正常；非选择模式下平移/缩放可用且不误触卡片
- [ ] 画笔出线平滑（抽稀无明显锯齿），颜色 8 色 + 粗细 3 档生效
- [ ] 橡皮划过整笔删除；文字框创建/编辑/保存正常
- [ ] Ctrl+Z/Ctrl+Y 对画笔/橡皮/文字操作生效，会话内正确
- [ ] 笔画随画布平移缩放联动；渲染在卡片层之下；重启后笔画还原
- [ ] `canvas_strokes` 三命令契约与前端对齐；迁移 v7 旧库升级无损
- [ ] `cargo test`（基线全绿+新增）、`tsc --noEmit`、`npm run build` 全绿
