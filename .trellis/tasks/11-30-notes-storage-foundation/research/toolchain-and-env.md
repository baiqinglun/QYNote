# 环境与工具链事实（2026-11-30 实测）

- OS：Windows（win32），shell 为 Git Bash；工程根 `D:\Github\QYNote`。
- **Rust**：stable 1.100.1 `x86_64-pc-windows-msvc`，装于 `/c/Users/bql/.cargo/bin`。当前 shell 会话 PATH 未包含它，每次执行 cargo/rustc 前先：
  `export PATH="/c/Users/bql/.cargo/bin:$PATH"`
- MSVC 链接器：VS2022 Community（`C:\Program Files\Microsoft Visual Studio\2022\Community`，MSVC 14.41）已装。
- WebView2 运行时已装（`C:\Program Files (x86)\Microsoft\EdgeWebView`）。
- Node v24.19.0，npm 11.16.0。**pnpm 不存在，一律用 npm。**
- Python 3.13 可用（Trellis 脚本用）。
- 工程根目前没有任何代码文件；`ARCHITECTURE.md` 是最高设计依据，不得修改。
- rustup 安装时未改当前进程 PATH；新开的系统 shell 会自动带上，但本会话内手动 export 最稳妥。
