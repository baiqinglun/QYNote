# Implement：卡片回顾视图

单阶段（纯前端，一个实现代理完成）：

- [ ] `src/lib/review.ts`：ReviewRange/ReviewFilter 类型 + resolveRangeDays/applyReviewFilter/pickRandomIndex/loadReviewFilter/saveReviewFilter（design §1 契约）
- [ ] `src/lib/review.test.ts`：design §4 断言清单全绿
- [ ] `constants.ts` + `NavigationRail.tsx`：section 成员与入口按钮（镜像 diary）
- [ ] `App.tsx`：switchSection/workspaceViewKey/懒加载渲染 + 卡片→笔记打开链路（镜像 diary→notes 既有调用）
- [ ] `src/components/review/ReviewView.tsx`：筛选栏 + 卡片舞台 + 控制条（design §3）
- [ ] 验证：`npm run build` + `npm run test:frontend` 全绿，报告贴输出末尾

回滚点：全部为新增文件 + 三处既有文件小改（constants/NavigationRail/App 各一处区块），git 单提交可整体回退。
