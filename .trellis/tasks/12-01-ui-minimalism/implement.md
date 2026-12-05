# implement.md — 界面极简化执行清单

> 只动 src/ 渲染层；与 ai-memory 后端代理并行安全；先于 infinite-canvas 实施完成。
> 每步后跑 `npx tsc --noEmit`；最终 `npm run build`。

## Step 1 图标与基础件

- [ ] `Icons.tsx`：新增 Refresh / ChevronRight / MoreHorizontal / Eraser / Save / Copy / Filter（24×24、stroke 1.5，与现有一致）
- [ ] `NavigationRail.tsx`：新增 `RailIconButton`（图标钮，title+aria-label 必填）与轻量下拉菜单（参照 LinkPickerPopover 定位模式，Esc/失焦关闭）

验证：`npx tsc --noEmit`

## Step 2 导航栏重构

- [ ] 快捷新建 3 + 导入 2 → 「+」「↑」两个图标下拉按钮
- [ ] 删除「笔记库」「状态」两组 7 项筛选；新增「全部」单项（重置 kind+status）
- [ ] 删除「工作视图」分组标题；计数仅激活项显示
- [ ] 底部行：「本地安全库」绿点 tooltip；快捷键/AI 助手/偏好设置图标化
- [ ] 记录改前后行数对比（验收用）

验证：`npx tsc --noEmit`；目测 rail 布局

## Step 3 网格视图

- [ ] 头部删 3 新建 + 1 导入；密度分段图标化；「N / M」胶囊保留
- [ ] 标签胶囊去 count（hover title）

验证：`npx tsc --noEmit`

## Step 4 AI 面板

- [ ] 清空对话换 EraserIcon
- [ ] MemorySection 折叠态单行化（图标+徽标数字）；统计/整理/反馈仅展开渲染；删技术说明与「刷新」按钮
- [ ] 未配置提示压为一行 + 图标按钮

验证：`npx tsc --noEmit`

## Step 5 编辑器与状态栏

- [ ] `NoteEditor.tsx`：类型分段→只读徽标；状态/模式/保存/存新版图标化；时间戳行→标题 hover tooltip
- [ ] `StatusBar.tsx`：删快捷键提示与 % 数字；字/行/版本合并 hover

验证：`npx tsc --noEmit`

## Step 6 全量验收

- [ ] `npm run build` 全绿
- [ ] design.md §2 映射表逐条点验替代路径
- [ ] PRD 验收清单逐条勾选（含无障碍：Tab 遍历全部图标钮可聚焦、读屏文案齐）
- [ ] trellis-check 质量检查 → 提交

## 回滚点

每步独立可编译；整体纯渲染层改动，`git checkout -- src/` 相关文件即可回退。
