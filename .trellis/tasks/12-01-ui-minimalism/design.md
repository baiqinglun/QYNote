# design.md — 界面极简化

## 1. 原则

- **图标 + tooltip**：所有图标按钮 `title` 与 `aria-label` 齐备；无障碍不降级。
- **一处一功能**：同一功能全局只保留一个常驻入口 + 快捷键；次入口全部删除。
- **渐进披露**：折叠/悬停承载次要信息，常驻界面只留主路径。
- **行为零变化**：只动 JSX/样式/图标，不改 hook 调用、命令、状态逻辑。

## 2. 入口映射表（删什么，替代路径在哪）

| 被删/改动 | 替代路径 |
|---|---|
| Rail 新建卡片/长笔记/表格 3 按钮 | 新「+」下拉菜单（同位置）；Ctrl+N / Ctrl+Shift+N 不变 |
| Rail 导入卡片/导入笔记 2 按钮 | 新「↑」下拉菜单；网格空态/资料库导入不受影响 |
| Rail「笔记库」「状态」筛选 7 项 | 网格工具条分段控件（同一份 kindFilter/statusFilter 状态，App.tsx L63-64） |
| Rail「全部笔记」+「全部状态」 | 合并为「全部」单项（重置 kind+status） |
| Rail 计数数字（9 个） | 仅激活项显示 |
| Rail「本地安全库」文字 | 绿点 + title tooltip（保留） |
| Rail「快捷键 / AI 助手 / 偏好设置」文字 | 图标 + tooltip（功能不变） |
| GridView 头部 3 新建 + 1 导入 | Rail「+」「↑」菜单；快捷键不变 |
| GridView 密度分段「舒适/紧凑」文字 | 两个行高图标（复用现有分段交互） |
| 标签胶囊 count | hover title 显示 |
| AiPanel 清空对话 XIcon | 新 EraserIcon（关闭仍为 X） |
| MemorySection 折叠态统计/整理/反馈 | 仅展开态渲染；折叠头一行（图标+徽标数字） |
| MemorySection「刷新」按钮 | react-query invalidate（已有） |
| MemorySection 括号技术说明 | 移入各 section 的 title tooltip |
| Editor 类型分段（卡片/长笔记） | 只读类型徽标（创建后类型不可变，现状实为摆设——确认：save_note 虽有 kind 字段但 UI 无改类型入口） |
| Editor 状态/模式/保存/存新版文字 | 图标化：草稿=DraftIcon、归档=ArchiveIcon、编辑/分栏/预览沿用现有图标、保存=SaveIcon、存新版=HistoryIcon |
| Editor 文档头时间戳行 | 标题 hover tooltip「创建于… · 更新于…」 |
| StatusBar 快捷键提示 / % 数字 | 删除（进度条已有）；字/行/版本合并一段，悬停展开完整信息 |

## 3. 组件改动清单

| 文件 | 改动 |
|---|---|
| `Icons.tsx` | +7 图标：Refresh / ChevronRight / MoreHorizontal / Eraser / Save / Copy / Filter（对齐现有 24×24、stroke 1.5 风格） |
| `NavigationRail.tsx` | 重构布局（见 §2）；新增 `RailIconButton`（图标钮）与轻量下拉菜单（原生 popover 或绝对定位菜单，参照现有 LinkPickerPopover 模式） |
| `NoteGridView.tsx` | 头部按钮删除、密度图标化、标签胶囊去 count |
| `AiPanel.tsx` | 双 X 区分、MemorySection 折叠态瘦身、文案压缩 |
| `NoteEditor.tsx` | 头部图标化、类型徽标、时间戳进 tooltip |
| `StatusBar.tsx` | 精简为两段 + hover 详情 |
| `GridNoteCard.tsx` | 无改动（类型徽标已 icon+文字，保留） |

## 4. 风险与兼容

- **可达性回归**：图标化后键盘/读卡器用户依赖 aria-label——验收逐个点验。
- **菜单组件新增**：下拉菜单是新交互件，复用现有 popover 定位思路，键盘 Esc/失焦关闭。
- **与 infinite-canvas 任务的顺序**：canvas 会改 NavigationRail/App/constants——本任务先完成，canvas 规划文档已注明沿用极简规范，届时在新区块上遵循即可。
- **与 ai-memory 后端代理**：零文件交集（src-tauri/ 不动），可并行。
- 回滚：纯前端渲染层改动，git revert 即可。

## 5. 验证

- `npx tsc --noEmit` + `npm run build`
- 人工点验 §2 映射表全部替代路径 + 验收清单
- 视觉对比：导航栏行数改前/改后记录进任务报告
