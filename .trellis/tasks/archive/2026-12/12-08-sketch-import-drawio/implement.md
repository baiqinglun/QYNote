# Implement：手绘导入 excalidraw + drawio 域

后端（A）与前端（B）文件集不相交，可并行。每阶段末验证命令必须实际运行通过。

## Phase A：后端 drawio 域（src-tauri/）
- [ ] library.rs：drawio_dir 注册 + ensure_dir 接线
- [ ] src-tauri/src/drawio/{mod,store}.rs：五函数 + XML 良构校验 + sanitize/unique/原子写（镜像 sketches）
- [ ] commands/drawio.rs 五命令 + lib.rs 注册
- [ ] Rust 单测：CRUD（tempdir）/ XML 校验矩阵 / sanitize / 原子写
- [ ] 验证：cargo check + cargo test（--skip resources::service 两项与 mcp 联网项）

## Phase B：前端（src/ + scripts/ + public/）
- [ ] scripts/fetch_drawio.py：下载 pin 版 webapp → 裁剪（去 Service Worker/video/demo）→ public/drawio/；.gitignore 加 public/drawio/；package.json 加 setup:drawio；**实际运行脚本**成功
- [ ] constants/NavigationRail/App.tsx：drawio section 接线（镜像 sketches，参照 review 先例）
- [ ] src/components/drawio/：DrawIOView + DrawioGridCard + DrawioEditor（iframe postMessage）
- [ ] src/lib/drawioEmbed.ts（消息协议纯函数 + 类型）+ drawioEmbed.test.ts
- [ ] SketchView「导入 .excalidraw」：校验 → 新建 → 打开（design §3.4）
- [ ] 资源缺失引导态；保存防抖 + registerExitFlush
- [ ] 验证：npm run build + npm run test:frontend

## Phase E：联调验证
- [ ] 四连验证全绿（cargo --skip 三项）
- [ ] 冒烟（人工）：断网新建/编辑/保存 drawio；导入 .drawio；导入 .excalidraw；关闭视图再开内容还在

## 回滚点
- 后端为纯新增（commands/drawio、drawio/）+ 3 处小改（library.rs/lib.rs/commands-mod.rs）单提交可回退
- 前端 review 同理；public/drawio/ 为 gitignore 产物，删目录即回滚
