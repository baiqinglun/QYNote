# 执行计划：笔记与存储基础（里程碑1）

> 按序执行；每步完成即可独立验证。Rust 工具链在 `/c/Users/bql/.cargo/bin`（本 shell 会话 PATH 未刷新，cargo/rustc 前先 `export PATH="/c/Users/bql/.cargo/bin:$PATH"`）。

## 前置事实

- 本机：win32 + Git Bash；Node v24 / npm 11 可用；**无 pnpm，用 npm**。
- Rust stable 1.100 MSVC 已装（2026-11-30）；VS2022 Build Tools、WebView2 运行时已就绪。
- 工程从零创建：根目录目前只有 `.trellis`、`AGENTS.md`、`ARCHITECTURE.md` 等，不要动它们。
- 不使用交互式脚手架命令（`npm create tauri-app` 等会卡交互），**直接手写全部工程文件**。

## Step 1 前端工程文件

手写：`package.json`（react 18、typescript、vite、@vitejs/plugin-react、@tauri-apps/api、@tauri-apps/cli、@tanstack/react-query、tailwindcss、scripts: `dev`/`build`/`tauri`）、`index.html`、`vite.config.ts`（devUrl 端口 5173、host 127.0.0.1）、`tsconfig.json`、`src/main.tsx`、占位 `src/App.tsx`。`npm install` 验证依赖可装。

## Step 2 src-tauri Rust 工程

手写：`Cargo.toml`（依赖见 design.md §2；`tauri-build` build-dependency）、`build.rs`、`tauri.conf.json`（identifier `com.qynote.app`、`frontendDist: "../dist"`、`devUrl: "http://127.0.0.1:5173"`、窗口 1280x800 标题 QYNote）、`capabilities/default.json`（core 默认权限即可）、`src/main.rs`（薄入口）、`src/lib.rs`（Builder + managed state + setup）、`error.rs`、`storage/`（db.rs 迁移框架 + schema v1、files.rs、links.rs）、`notes/`（model.rs、service.rs）、`commands/notes.rs`、`knowledge/mod.rs`、`jobs/mod.rs` 空占位。

图标：`tauri.conf.json` 的 bundle.icon 指到 `icons/`，用 `cargo tauri icon` 或先放占位（可暂时在 bundle 配置里省略 icon 字段避免阻塞 dev）。

验证：`export PATH="/c/Users/bql/.cargo/bin:$PATH" && cd src-tauri && cargo check` 通过（此时可先不含命令注册，避免与前端耦合卡死）。

## Step 3 存储层单测先行核心逻辑

- `files.rs`：read/write、tmp 写入（fsync）、sha256 hex。
- `links.rs`：pulldown-cmark 遍历 inline 链接，正则匹配 `^\./([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.md$`，返回去重 Vec<uuid>。
- `db.rs`：`run_migrations`（schema_version + v1 全部建表，见 design.md §3）。
- 对应 `#[cfg(test)]` 单测（tempfile 目录）。

## Step 4 笔记服务与保存协议

`notes/service.rs`：

- `create_note` / `get_note` / `list_notes` / `delete_note`。
- `save_note`：design.md §5 六步协议；`commit_metadata_tx(conn, &pending_meta, new_version)` 单事务函数。
- `recover_pending_operations`：design.md §6 三分支，复用 `commit_metadata_tx`。
- tags：按名称 upsert（INSERT OR IGNORE 后 SELECT id）。
- 集成单测（design.md §9 的 5 组用例），放在同文件 `#[cfg(test)]` 或 `tests/`。

验证：`cargo test` 全绿；`cargo clippy -- -D warnings` 通过。

## Step 5 命令层接线

`commands/notes.rs` 六个命令（design.md §7），`lib.rs` 注册 + setup（建库目录、迁移、恢复、state 注入）。`cargo check` 通过。

## Step 6 前端界面

- `lib/types.ts` + `lib/api.ts`（invoke 封装、AppError code 分支）。
- hooks：`useNotes` / `useNote` / `useSaveNote` / `useCreateNote` / `useDeleteNote` / `useRecoveryReport`（TanStack Query，写操作用 mutation + invalidate）。
- 组件：`NoteList`（过滤 tab、新建、选中态）、`NoteEditor`（标题/kind/标签/正文 textarea/保存）、`StatusBar`（保存版本、冲突与恢复提示）。
- `App.tsx` 组装双栏布局（Tailwind）。

验证：`npm run build`（tsc + vite build）通过。

## Step 7 端到端冒烟

`npm run tauri dev`（PATH 同上）启动应用：新建卡片→编辑→保存（显示已保存 v1）→再保存 v2→新建长笔记→退出重启→列表与内容恢复。若 dev 环境无法人工点击验证，以 `cargo test` + `npm run build` + 编译产物存在为准，并在任务 journal 记录未人工验证项。

## 完成定义

prd.md AC1–AC6 全部满足；lint/type-check/test 全绿；改动文件全部位于工程根（`src/`、`src-tauri/`、`package.json` 等），不触碰 `.trellis/`、`AGENTS.md`、`ARCHITECTURE.md`。
