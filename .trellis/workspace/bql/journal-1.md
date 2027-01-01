# Journal - bql (Part 1)

> AI development session journal
> Started: 2026-11-30

---

## 2026-11-30 · 笔记与存储基础（里程碑1）实现完成

**任务**：`.trellis/tasks/11-30-notes-storage-foundation`（trellis-implement 子代理执行）

### 已完成的步骤

1. **前端工程**（手写，无交互脚手架）：`package.json`（React 18 + TS + Vite 5 + TanStack Query 5 + Tailwind 3 + @tauri-apps/api v2）、`index.html`、`vite.config.ts`（127.0.0.1:5173 strictPort，watch 排除 src-tauri）、`tsconfig.json`（strict + noUncheckedIndexedAccess）、tailwind/postcss 配置。`npm install` 成功（138 包）。
2. **src-tauri Rust 工程**：Cargo.toml（tauri 2.13 / rusqlite 0.32 bundled / pulldown-cmark 0.12 / sha2 / uuid / chrono / thiserror 2）、`tauri.conf.json`（identifier `com.qynote.app`、devUrl、frontendDist `../dist`、bundle.icon `icons/icon.ico`）、capabilities/core:default、模块划分 `commands / notes / storage / knowledge(占位) / jobs(占位)`。
3. **存储层**：`storage/db.rs` 迁移框架（schema_version + 脚本自带事务）、`schema.rs` v1 全部 8 表（design.md §3 逐字对应）、`files.rs`（tmp 写入 fsync、Windows 安全替换 remove+rename、sha256）、`links.rs`（pulldown-cmark 提取 `./<uuid>.md`，大小写归一 + 去重 + 格式校验）。
4. **保存协议与恢复**（`notes/service.rs`）：六步协议（冲突检测→tmp→pending 独立提交→替换→`commit_metadata_tx` 单事务→清理）；**保存与恢复补提交共用 `commit_metadata_tx`**；恢复三分支（补提交/回滚/冲突保留）；步骤 4 之后失败有意保留 pending 记录以便重启收敛（比 design「失败即删 pending」更安全的解读，理由：文件已替换后删 pending 会造成不可恢复的落差）。
5. **命令层**：6 个 Tauri 命令（create/list/get/save/delete_note、get_recovery_report），全部 async（线程池执行），单连接 Mutex 串行写；`AppError` 序列化为 `{code, message, currentVersion?}`。
6. **前端界面**：`lib/types.ts` 与 Rust serde camelCase 一一对照；`lib/api.ts` 唯一 IPC 出口；6 个 query/mutation hooks；NoteList（过滤 tab/新建）、NoteEditor（标题/kind 切换=卡片转长笔记/标签/正文/两段式删除确认）、StatusBar（「已保存 v<n>」/版本冲突提示）、RecoveryBanner（补提交/回滚计数 + 恢复冲突警示）。编辑器以 `key={updatedAt}` 重挂载保证冲突时刷新为库中最新内容，状态消息提升到容器避免重挂载丢失。
7. **图标**：tauri-build 2.8 在 Windows 硬性要求 `icons/icon.ico`（生成资源文件，与 bundle.icon 配置无关）。用 `scripts/generate_app_icon.py`（纯标准库 zlib 生成 1024x1024 PNG）+ `npx tauri icon` 产出全套图标。

### 验证结论（全部通过）

- `cargo check`：通过。
- `cargo test`：**27 通过 / 0 失败**，覆盖 prd AC3 全部用例：保存正常路径（文件/版本/links/tags）、版本冲突（文件与 DB 均未变）、恢复三分支（补提交版本=expected+1 / 回滚删 tmp / 哈希不符保留+报告）、文件缺失冲突、链接增删同步（含去重、外部链接过滤、不存在目标过滤）、保存路径与恢复路径产出一致断言、kind 转换路径不变、标签按名 upsert 跨笔记复用。
- `cargo clippy --all-targets -- -D warnings`：通过。
- `npm run build`（tsc + vite build）：通过，产物写入 `dist/`。
- **真实启动冒烟**：`npm run tauri dev` 启动成功——vite 就绪、`qynote.exe` 窗口进程运行、`%APPDATA%/com.qynote.app/QYNote/` 下自动创建 `notes/` 与 `qynote.db`（Python 只读验证：8 业务表 + schema_version=1，空 pending 表上启动恢复正常执行）。验证后进程已清理。
- 途中修复：① 测试中 `b"中文"` 字节字面量非法 → `.as_bytes()`；② rusqlite 变体名为 `ErrorCode::ConstraintViolation`；③ clippy `needless_question_mark` ×5；④ **vite 监视 src-tauri/target 下被 cargo 锁定的 DLL 触发 EBUSY 崩溃** → `server.watch.ignored: ["**/src-tauri/**"]`（经验：Tauri 工程根的 vite 必须排除 Rust target 目录）。

### 未尽事项 / 后续

- **UI 未人工点击验证**（AC1 的「新建→保存→重启恢复」人工链路、AC6 冲突提示的视觉呈现）：环境无法操作桌面窗口，已用 `cargo test` + `npm run build` + 真实启动进程/库文件存在性验证代替。用户首次 `npm run tauri dev` 时建议按 AC1 流程点一遍。
- AC4 的端到端「真实杀进程再重启」场景由测试内构造等价中间态覆盖（pending 行 + 文件状态），未做真实 kill -9 实验。
- esbuild postinstall 被 npm allow-scripts 策略跳过（本次未影响 build）；如后续构建异常可 `npm approve-scripts esbuild`。
- 里程碑 2 遗留接口已就位：`note_links.target` 无 FK（保留失效链接）、`properties`/`saved_views` 表已建未接 UI。



## Session 1: 日记与待办功能：规划、并行实施、检查与提交
<!-- trellis-session: v=2 fp=cd7e1f20a342eff0 -->

**Date**: 2026-12-07
**Task**: 日记与待办功能：规划、并行实施、检查与提交
**Branch**: `main`

### Summary

两个功能全程并行交付：日记域（diary/YYYY-MM-DD.md 一天一篇 + templates 子存储 + 占位符模板 + 左下角日历）与待办域（todos/todos.json 单文件 + 四象限彩色类型 + 日期关联）。双 trellis-implement 并行（前后端文件集不相交），隔离 CARGO_TARGET_DIR 解决并行 cargo LNK1104 争锁，定位 mcp live-URL 测试离线挂起根因。双 trellis-check PASS（AC 全过）。功能提交 3507a5a（26 文件 +4339），spec 更新 5f2dd3c（单文件集合域场景 + 并行 cargo/离线测试警告）。web-resource 任务脏文件保持未动；全量套件 2 失败属其既有代码，待其自身流程修复。

### Git Commits

| Hash | Message |
|------|---------|
| `3507a5a` | feat: 日记与待办——独立文件域、四象限待办、左下角日历 |
| `5f2dd3c` | docs(trellis): 后端 spec 新增单文件集合域场景与并行 cargo/离线测试注意事项 |

### Status

[OK] **Completed**


## Session 2: 思维导图淡色层级样式（soft）
<!-- trellis-session: v=2 fp=758ff8d70c38411b -->

**Date**: 2026-12-07
**Task**: 思维导图淡色层级样式（soft）
**Branch**: `main`

### Summary

新增思维导图第 9 种样式「清新层级」并设为默认：按节点层级淡色着色（根淡紫/一级淡蓝/深层薄荷绿，tokens.css 深浅两套 CSS 变量）、无边框圆角填充、1.8px 统一淡蓝贝塞尔连线、圆形雪佛龙折叠钮（LR/TB 四向朝向+隐藏后代 tooltip）；沉淀 spec：SVG 主题色 CSS 变量约定与 paletteForBranch hex-alpha 陷阱；build 与 35/35 前端测试通过，检查代理修复编辑框配色一致性 1 处 P2。

### Git Commits

| Hash | Message |
|------|---------|
| `7d23a7a` | feat: 思维导图新增清新层级样式——层级淡色填充与雪佛龙折叠钮，默认启用 |
| `fdf4007` | docs(trellis): 前端 spec 新增 SVG 主题色 CSS 变量约定与 paletteForBranch 陷阱 |

### Status

[OK] **Completed**


## Session 3: 管道定时任务 + 卡片回顾视图 + 退出保存改造
<!-- trellis-session: v=2 fp=68e0664e77980def -->

**Date**: 2026-12-08
**Task**: 管道定时任务 + 卡片回顾视图 + 退出保存改造
**Branch**: `main`

### Summary

三线交付：①管道定时任务（12-07，子任务挂 12-01-flow-pipeline）：jobs/ 调度域（v16 两表、槽位纯函数单测、30s 轮询、槽位事务化消费、互斥 skip）、collect-period/write-diary 步骤、todos completed_at、四命令 + 前端定时管理与两预设，检查代理修复补跑开关 P0 并事务化槽位，需人工冒烟 6 项（补跑开关必测）；②卡片回顾视图（12-08）：独立导航视图、四档时间预设+自定义+标签多选、随机翻卡、localStorage 持久化，检查 7/7 验收全过；③退出保存改造（无任务）：5s 定时改退出时机保存、移除导航保存弹窗（App requestAction 退化为去重+直执行）。注意：12-06 在途工作有 2 个失败测试（resources::service）+ mcp 测试联网挂起为已知环境限制（spec 已记录）；notes/service.rs 与 App.tsx 跨任务改动已按计划归组提交。

### Git Commits

| Hash | Message |
|------|---------|
| `1915286` | refactor: 自动保存改为退出时机保存，导航不再弹保存确认 |
| `c0e61c0` | docs(trellis): 后端 spec 新增无人值守调度场景与迁移断言提醒 |
| `a71357a` | feat: 卡片回顾视图——按范围翻看旧笔记卡片（App 挂载随下一提交） |
| `7504418` | feat: 管道定时任务——调度引擎、时段收集/写日记步骤与定时管理 UI |

### Status

[OK] **Completed**


## Session 4: 手绘导入 excalidraw 与 drawio 域
<!-- trellis-session: v=2 fp=7085bc35ccdc94d9 -->

**Date**: 2026-12-08
**Task**: 手绘导入 excalidraw 与 drawio 域
**Branch**: `main`

### Summary

手绘视图新增导入 .excalidraw（场景校验后经既有链新建，透传同构字段）；新增 drawio 独立域（导航在手绘下）：后端五命令文件域（XML 良构轻校验/原子写/17 单测，全量 482 绿），前端 scripts/fetch_drawio.py 拉 v32.8.2 官方 webapp 裁剪至 45.2MB 本地离线编辑（产物 gitignored，npm run setup:drawio），iframe embed 协议 postMessage + 防抖回写 + 退出保存集成，.drawio 导入双闸校验。检查 P0/P1 零，2 P2 已修（vite dev SPA fallback 探测误报→响应体标记校验），沉淀 spec 两条；强制跟进：12-06 合入后补 drawio 域 sync 三处接线。人工冒烟 7 项见任务归档。

### Git Commits

| Hash | Message |
|------|---------|
| `c44f0f6` | feat: 手绘支持导入 excalidraw；新增 drawio 域（本地离线编辑） |
| `3ade500` | docs(trellis): spec 新增 vite SPA fallback 探测坑与 drawio 文件域变体 |

### Status

[OK] **Completed**


## Session 5: drawio 卡片预览与元数据
<!-- trellis-session: v=2 fp=9399f3614342d135 -->

**Date**: 2026-12-08
**Task**: drawio 卡片预览与元数据
**Branch**: `main`

### Summary

drawio 列表卡片对齐手绘：保存时经 embed export 协议（实机验证）生成 PNG 缩略图写伴随元数据 <stem>.drawio.meta.json（tags/status/thumb，None 沿用/空串清 thumb/损坏容错），list 扩展字段（thumb 超 64KB 置 None），rename/delete 级联，新命令 drawio_meta_save；卡片 UI 对齐 SketchGridCard（预览/标签胶囊行内编辑/状态徽标 draft-archived 切换），缓存同步即时反映。全量 488 cargo + 39/39 前端 + build 四连绿；6 个新 Rust 单测 + export 协议前端断言。已知局限：多页 mxfile 编辑器页签原生可用但预览仅首页；导入未编辑文件无预览（占位）。

### Git Commits

| Hash | Message |
|------|---------|
| `b73459f` | feat: drawio 卡片预览与元数据（标签/状态/命名对齐手绘） |

### Status

[OK] **Completed**


## Session 6: 数据安全 P0 与 v0.7.0 正式发布
<!-- trellis-session: v=2 fp=b2f0d3c9f7c14f2a -->

**Date**: 2027-01-01
**Task**: 数据安全 P0 与 v0.7.0 正式发布
**Branch**: `main`

### Summary

实现 P0 数据安全：笔记/表格停输 2 秒自动保存、连续编辑每 30 秒写本地草稿，异常退出后顶部草稿提示可恢复/导出/丢弃；保存失败或内容修订冲突时阻止退出/导航并支持导出草稿。新增 30 天回收站（保留版本历史与画布引用，设置「数据保护」可恢复）、整库备份（每日自动保留 7 份、手动备份/导出、恢复到独立副本）、版本说明载入历史版本内容。draw.io 纳入 S3 同步与冲突副本，同步下载/删除前校验本地编辑并补全同步后缓存刷新；修复 og:title 空标题回退、网址换行校验与 MCP 网页资源测试死锁。数据库 schema v17（note_trash、note_snapshots）。质量门禁：tsc/build、42/42 前端测试文件、497 项 Rust 测试全绿；构建 Windows x64 NSIS 安装包与 Android arm64-v8a APK（新生成正式 keystore 存于 C:\Users\bql\.qynote\qynote-release.jks，v2/v3 签名校验通过）；创建并公开 GitHub Release v0.7.0（Latest，正式版），附件 SHA-256 与本地一致。

### Git Commits

| Hash | Message |
|------|---------|
| `76953b6` | feat: 自动保存草稿、回收站、整库备份与同步一致性 |

### Status

[OK] **Completed**
