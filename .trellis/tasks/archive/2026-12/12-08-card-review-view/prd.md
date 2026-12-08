# 卡片回顾视图：按范围翻看旧笔记

## Goal

导航新增独立「回顾」（review）视图（flomo 每日回顾形态，用户已确认）：按**创建时间范围**与**标签**筛选旧笔记卡片，随机/顺序翻看，点击卡片进入该笔记编辑。纯前端实现，不改后端。

## Requirements

### R1 入口与接线
- 左侧导航栏新增「回顾」入口（图标风格与 diary/todos 一致），`WorkspaceSection` 联合类型加 `"review"`；App 接线（switchSection、懒加载渲染、workspace tab 语义）**镜像 diary section 的既有模式**。

### R2 筛选范围
- **时间范围**（按卡片 createdAt，本地时区）：预设档位——「一周前～一月前」「一月前～三月前」「三月前～一年前」「一年前以前」+「自定义起止」（两个 date input）；档位语义相对今天滚动。
- **标签**：多选（数据取自当前笔记卡片的 tags 去重集），选中任一即要求卡片含该标签。
- 类型（kind）可选筛；默认全部。
- 筛选条件持久化 localStorage（key 仿 `qynote.review.filter`），重进视图保留。

### R3 翻看形态
- 筛选结果非空时进入翻卡模式：一屏一张大卡（标题、摘录、标签胶囊、创建日期），底部「上一张 / 下一张 / 随机换一张」；默认随机起点，随机按钮从不重复连续两张。
- 显示「第 x / N 张」与当前筛选摘要。
- **点击卡片 → 打开该笔记编辑**（走既有 requestAction({type:"select",id}) 链路）；提供「返回回顾」回到当前卡片位置（实现按 diary 现有返回模式即可，不强求精确恢复翻卡游标，但筛选条件需保留）。
- 空库/筛选无结果：空态提示 + 调整筛选引导；结果集变化时游标复位。

### R4 约束
- 零后端改动：数据源 `listNoteCards()`（NoteGridItem 含 createdAt/tags/excerpt），客户端过滤（库规模量级可接受）。
- 不改动既有笔记列表/过滤行为；不引入新依赖。

## Acceptance Criteria
- [ ] 导航出现「回顾」入口，点击切换视图，再点其他 section 正常切回。
- [ ] 四个预设档位 + 自定义起止 + 标签多选 + kind 筛选均正确过滤（含边界：起止同日、未来日期）。
- [ ] 翻卡：上一张/下一张到头即禁用或循环（二选一，实现定并在 UI 体现）、随机不连续重复；「第 x/N」准确。
- [ ] 点卡片进入笔记编辑，返回后筛选条件保留。
- [ ] 筛选条件刷新应用后保留（localStorage）。
- [ ] 空态与无结果空态正常。
- [ ] `npm run build` + `npm run test:frontend` 通过；筛选/随机纯函数有单测（仿 src/lib/*.test.ts）。

## Notes
- 预期涉及：`src/lib/constants.ts`、`src/components/NavigationRail.tsx`、`src/App.tsx`、新 `src/components/review/ReviewView.tsx`、新 `src/lib/review.ts`（+测试）。
- 竞态注意：另一任务（12-07 管道定时）的后端代理正在改 src-tauri/，本任务**不得触碰 src-tauri/**；App.tsx 前端代理已完成不再变动，可安全编辑。
