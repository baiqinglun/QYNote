/**
 * 启动骨架屏（12-02-app-skeleton-shimmer）：应用冷启动时覆盖全屏的占位层，
 * 初始数据就绪后由父级（App.tsx「启动骨架屏门控」注释块）控制淡出并卸载。
 *
 * 结构对位真实主界面（不做逐像素还原，D2）：
 * - 左侧导航栏：logo 圆点 + 标题条 + 新建/导入双胶囊 + 6 个导航胶囊项 + 底部状态点，
 *   对位 NavigationRail（w-52、右边框、bg-rail）；
 * - 顶部页签条：固定工作区胶囊 + 两个短文档胶囊，对位 WorkspaceTabsBar（h-10、bg-list）；
 * - 主区域：网格工具条 + 9 张卡片占位（标题行 + 三行摘要），对位笔记网格；
 * - 底部状态栏细条，对位编辑器 StatusBar 的壳层位置。
 *
 * 纯展示组件（R1）：无内部状态；所有占位块复用 index.css 的 .skeleton-shimmer
 * 扫光工具类；颜色全部走主题变量（Tailwind dark 类自动切换），深浅色自适应；
 * leaving 为 true 时整体 200ms 淡出（仅过渡 opacity，不触发布局，D6）。
 */

interface AppSkeletonProps {
  /** 数据就绪、开始交棒时置 true：骨架整体降透明，过渡完成后由父级卸载 */
  leaving?: boolean;
}

export function AppSkeleton({ leaving = false }: AppSkeletonProps): JSX.Element {
  return (
    <div
      role="status"
      aria-label="正在加载笔记库"
      className={`fixed inset-0 z-[60] flex select-none flex-col bg-canvas text-fg transition-opacity duration-200 ease-out ${
        leaving ? "pointer-events-none opacity-0" : "opacity-100"
      }`}
    >
      <div className="flex min-h-0 flex-1" aria-hidden="true">
        {/* 左侧导航栏占位：容器结构对位 NavigationRail（w-52、右边框、rail 底色） */}
        <div className="hidden h-full w-52 lg:flex shrink-0 flex-col border-r border-border bg-rail">
          {/* 品牌头：logo 圆点 + 标题条 + 主题按钮占位（对位 h-12 头部） */}
          <div className="flex h-12 shrink-0 items-center justify-between border-b border-border-subtle px-3">
            <div className="flex items-center gap-2 px-1">
              <span className="skeleton-shimmer h-5 w-5 rounded-full" />
              <span className="skeleton-shimmer h-3 w-16 rounded-sm" />
            </div>
            <span className="skeleton-shimmer h-5 w-5 rounded-md" />
          </div>

          {/* 新建 / 导入双按钮占位 */}
          <div className="flex shrink-0 gap-1.5 border-b border-border-subtle p-3">
            <span className="skeleton-shimmer h-7 flex-1 rounded-md" />
            <span className="skeleton-shimmer h-7 flex-1 rounded-md" />
          </div>

          {/* 导航胶囊项 ×6（高度对位真实 NavItem 条目） */}
          <div className="flex-1 space-y-1.5 overflow-hidden px-2.5 py-3">
            {Array.from({ length: 6 }, (_, index) => (
              <span
                key={index}
                className="skeleton-shimmer block h-7 w-full rounded-md"
              />
            ))}
          </div>

          {/* 左栏底部：状态点 + 三个功能图标占位 */}
          <div className="flex shrink-0 items-center justify-between border-t border-border-subtle px-2.5 py-1.5">
            <span className="skeleton-shimmer ml-1.5 h-1.5 w-1.5 rounded-full" />
            <div className="flex items-center gap-1">
              {Array.from({ length: 3 }, (_, index) => (
                <span key={index} className="skeleton-shimmer h-5 w-5 rounded-md" />
              ))}
            </div>
          </div>
        </div>

        {/* 主区域占位：页签条 + 工具条 + 卡片网格 */}
        <div className="flex min-w-0 flex-1 flex-col bg-canvas">
          {/* 页签条：固定工作区胶囊 + 两个短文档胶囊（对位 WorkspaceTabsBar h-10） */}
          <div className="hidden h-10 shrink-0 lg:flex items-end gap-1 border-b border-border-subtle bg-list px-2 pt-1">
            <span className="skeleton-shimmer h-6 w-16 rounded-t-md" />
            <span className="skeleton-shimmer h-6 w-24 rounded-t-md" />
            <span className="skeleton-shimmer h-6 w-20 rounded-t-md" />
          </div>

          {/* 网格工具条：搜索框 + 两个筛选胶囊（对位 NoteGridView 顶部 h-12 过滤栏） */}
          <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border-subtle px-4">
            <span className="skeleton-shimmer h-6 w-64 max-w-full rounded-md" />
            <span className="skeleton-shimmer h-6 w-20 rounded-md" />
            <span className="skeleton-shimmer h-6 w-16 rounded-md" />
          </div>

          {/* 卡片网格：9 张占位卡（标题行 + 三行摘要，对位 GridNoteCard 外壳） */}
          <div className="grid flex-1 content-start gap-3 overflow-hidden p-4 [grid-template-columns:repeat(auto-fill,minmax(min(100%,220px),1fr))]">
            {Array.from({ length: 9 }, (_, index) => (
              <div
                key={index}
                className="flex h-28 flex-col gap-2 rounded-lg border border-border bg-elevated p-3 shadow-sm"
              >
                <div className="flex items-center justify-between">
                  <span className="skeleton-shimmer h-3.5 w-24 rounded-sm" />
                  <span className="skeleton-shimmer h-4 w-4 rounded-full" />
                </div>
                <span className="skeleton-shimmer h-2.5 w-full rounded-sm" />
                <span className="skeleton-shimmer h-2.5 w-5/6 rounded-sm" />
                <span className="skeleton-shimmer h-2.5 w-2/3 rounded-sm" />
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* 底部状态栏细条（对位编辑器 StatusBar 的壳层位置，D2） */}
      <div
        className="flex h-7 shrink-0 items-center gap-2 border-t border-border-subtle bg-rail px-3"
        aria-hidden="true"
      >
        <span className="skeleton-shimmer h-2 w-24 rounded-full" />
        <span className="skeleton-shimmer h-2 w-16 rounded-full" />
        <span className="flex-1" />
        <span className="skeleton-shimmer h-2 w-12 rounded-full" />
      </div>
    </div>
  );
}
