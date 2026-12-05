# 手绘白板（原生 Excalidraw）— 执行计划

> 镜像 flowcharts 链路。每个阶段独立可验证、可回滚。全程参照「参考文件」一栏的具体实现照搬，不要发明新结构。

## 阶段 A：依赖与资产本地化（前端基础设施）

- [ ] A1 `npm install @excalidraw/excalidraw` + `npm install -D vite-plugin-static-copy`
- [ ] A2 确认包内 assets 实际路径：`ls node_modules/@excalidraw/excalidraw/dist`（找 `excalidraw-assets` 目录，0.17 在 `dist/`，0.18 可能在 `dist/prod/`）
- [ ] A3 `vite.config.ts` 加 `viteStaticCopy`（src=实际 assets 路径 → dest 为 dist 根下 `excalidraw-assets`；同时拷 `dist/*.woff2` 若包结构需要）
- [ ] A4 `index.html` head 内设置 `window.EXCALIDRAW_ASSET_PATH = "/excalidraw-assets/"`
- [ ] 验证：`npm run build` 通过；`dist/excalidraw-assets/` 存在字体与图标文件

## 阶段 B：后端 sketches 域

- [ ] B1 `src-tauri/src/storage/library.rs`：`sketches_dir` 字段 + 初始化 + 移动库迁移清单 + 既有测试补路径（照 flowcharts_dir 每一处）
- [ ] B2 新建 `src-tauri/src/sketches/mod.rs` + `store.rs`（参考 `flowcharts/store.rs` 的 list/get/save/create/delete/rename/update_meta 与 sanitize/-2 去重；JSON 读写替换 frontmatter 读写；单元测试覆盖：新建-列表-保存-改名-删除、重名 -2、损坏 JSON 容错、非法字符过滤）
- [ ] B3 新建 `src-tauri/src/commands/sketches.rs`（参考 `commands/flowcharts.rs` 薄锁转发 + tags 表写入；顶部写 IPC 契约注释）；`commands/mod.rs` 注册
- [ ] B4 `src-tauri/src/lib.rs`：`mod sketches;` + setup 惰性 ensure_dir + generate_handler 追加七命令
- [ ] B5 `src-tauri/src/sync/manifest.rs` 三处：scan_local（meta=None）、validate_sync_path、conflict_copy_path（照 flowcharts 三处 + 单元测试）
- [ ] 验证：`cargo fmt`、`cargo check`、`cargo test`（在 src-tauri/）全绿

## 阶段 C：前端 api / hook

- [ ] C1 `src/lib/types.ts`：SketchListItem / SketchDoc / SketchSaveInput / SketchFileNameResult / SketchDeleteResult（Flowchart 段后追加，含中文注释）
- [ ] C2 `src/lib/api.ts`：七方法（契约对齐 design.md §1）
- [ ] C3 新建 `src/hooks/useSketches.ts`（镜像 useFlowcharts：列表、打开、create/rename/delete/updateMeta、防抖 800ms 保存 + flush）；`src/hooks/index.ts` re-export
- [ ] 验证：`npx tsc --noEmit` 通过

## 阶段 D：视图与接线

- [ ] D1 `src/components/Icons.tsx`：手绘图标（内联 SVG，风格与现有图标一致）
- [ ] D2 新建 `src/components/SketchView.tsx`：布局镜像 FlowchartView（左侧文档列表 + 右侧编辑区）；编辑区 `lazy(() => import("@excalidraw/excalidraw"))` + Suspense；props：initialData（restore 解析，失败传 null）、onChange 防抖保存、langCode="zh-CN"、theme 跟随 useTheme；切换文档/卸载 flush
- [ ] D3 新建 `src/components/SketchGridCard.tsx`（镜像 FlowchartGridCard：图标 + 名称 + 标签/状态，无缩略图）
- [ ] D4 `src/lib/constants.ts`：ContentCategory/CATEGORY_LABELS/CATEGORY_OPTIONS + sketch「手绘」
- [ ] D5 `src/components/NavigationRail.tsx`：「画布」之下插「手绘」过滤项 + 新建手绘菜单项 + sketchesCount（照 flowchart 三处）
- [ ] D6 `src/App.tsx`：页签 kind "sketch" + openSketch action + openedSketchFile + select/create/rename/delete/confirm 处理器 + 确认弹窗 + allCards 注入 sketch 项 + 视图渲染分支（照 App.tsx 中 flowchart 全部接线点，grep "flowchart" 逐点对照）
- [ ] D7 `src/components/NoteGridView.tsx`（或网格分发处）：kind "sketch" → SketchGridCard 分支（照 flowchart 分支位置）
- [ ] 验证：`npm run build` 全绿

## 阶段 E：整体验证

- [ ] E1 `npm run build`（tsc + vite）通过
- [ ] E2 `cd src-tauri && cargo fmt --check && cargo check && cargo test` 通过
- [ ] E3 手动冒烟（`npm run tauri dev`）：新建手绘 → 画几笔 → 等 1s → 重开内容在；重命名 -2；删除弹窗 + 页签级联；断网打开编辑器图标/字体正常
- [ ] E4 对照 PRD 验收标准逐条勾选

## 审查关口

- 阶段 B 结束：后端契约冻结（前端 C/D 依赖 §1 表，不再改字段名）
- 阶段 D6 是最大改动面：只增不改既有 flowchart/canvas 分支语义

## 回滚点

- A：还原 vite.config/index.html/package.json 即可
- B：revert 后端域提交单元（lib.rs/manifest.rs 改动同 revert）
- C/D：revert 前端提交单元，互不影响
