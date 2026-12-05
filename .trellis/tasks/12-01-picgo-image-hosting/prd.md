# PicGo 图床集成：一键上传与粘贴行为

## Goal

集成 **PicGo**（用户本机运行的图床工具，HTTP API 默认 `http://127.0.0.1:36677`）：笔记里的资源图片可**一键上传图床**并把引用替换为云端 URL；实现编辑器**图片粘贴管线**（当前缺失），设置里可选粘贴行为——**存到资源库（默认）/ 直接上传图床**（失败自动回退存资源库）。

## Background

- 前端**目前没有任何图片粘贴处理**（NoteEditor 为纯 textarea，粘贴图片无行为）——本任务连带补齐粘贴管线。
- PicGo 桌面版开启 Server 后提供 `POST /upload`（body `{list: [dataURI|路径]}`，响应 `{success, result: [url], message?}`）。webview 直连存在 CORS 不确定性，**统一走 Rust 后端 reqwest**（已有依赖）。
- 资料库已有 Image 分类与 `add_resource`（base64）写路径；`sync/config.rs` 与 `zotero/config.rs` 是 app_settings 单键 JSON 配置的既有先例。
- **实现排 `12-01-pdf-figure-screenshot` 实现完成之后**（同改 NoteEditor/App/MarkdownPreview/IntegrationSection，避免冲突）。

## Decisions（推荐默认，2026-12-01 提问未获答复，按推荐执行；可随时推翻）

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 上传通道 | Rust 后端命令：读资源 bytes → `data:image/<ext>;base64,<…>` → `POST {serverUrl}/upload` `{list:[…]}`；30s 超时；解析 `{success, result}`；失败/超时/非 200 → 可读错误（含「PicGo 未运行/未开启 Server」提示） |
| D2 | 一键上传交互 | 双入口：① 编辑器顶部轻量按钮「图片上传图床」——当前笔记正文中所有 `![…](resource://<id>)` **批量顺序上传并替换**，结束给汇总提示（成功 n / 失败清单）；② **预览模式单张图片悬浮「上传」按钮**（ResourceMarkdownImage hover）。失败图保留原引用 |
| D3 | 替换语义 | 上传成功后 markdown `![alt](resource://<id>)` → `![alt](<云端URL>)`；**本地资源保留不删**；仅处理 Image 分类的 resource:// 图片语法（HTML img、外链 URL 不动） |
| D4 | 粘贴行为 | 设置「粘贴图片」下拉：**存到资源库（默认）** / **直接上传图床**。粘贴实现：textarea `onPaste` 捕获剪贴板图片 → library：`addResource`（image 分类，命名 `粘贴-<yyyyMMdd-HHmmss>.png`）+ 插入 resource:// 语法；upload：先 PicGo 上传，成功插云端 URL，**失败/未配置/不可达回退存资源库**并右下角提示。粘贴文本不走此管线（保留浏览器默认文本粘贴） |
| D5 | 设置与存储 | 设置→集成分区追加「图床（PicGo）」区块：服务器地址输入（默认 `http://127.0.0.1:36677`，保存校验 http(s) URL 形态）+ 粘贴行为下拉 + 「测试连接」（POST 空 list；有响应即视为可达，展示 PicGo 返回 message）。配置存 `app_settings(picgo_config)` JSON camelCase：`{serverUrl, pasteImageMode: "library"\|"upload"}`（参照 zotero_config 先例） |
| D6 | 不做 | S3/WebDAV 等直传（不经 PicGo）、上传历史管理、云端删除、非图片资源上传、内嵌 picgo-core、粘贴多图循环之外的剪贴板文件类型 |

## Requirements

### R1 后端 `src-tauri/src/picgo/`（config + client）与命令
- `picgo/config.rs`：`PicgoConfig { server_url, paste_image_mode }` 读写/默认/校验（URL 形态、mode 枚举）。
- 命令：`get_picgo_config` / `save_picgo_config` / `upload_picgo_image(resource_id)` / `test_picgo_connection`。
- `upload_picgo_image`：资源不存在→ResourceNotFound；非图片分类/扩展→InvalidInput；HTTP 失败→带原因错误；`success:false`→透传 PicGo message；成功返回 `{url}`。
- 单测：配置默认/校验/roundtrip；上传响应解析全分支（成功/`success:false`/非 JSON/超时）——用 tiny_http 起本地假服务断言请求体与错误语义（参照 localserver 测试基建）。

### R2 前端设置（集成分区「图床」区块）
- 服务器地址 + 粘贴行为下拉 + 测试连接按钮（结果就地展示）；字段缺失/漂移经 normalize 容错（参照 normalizeZoteroConfig）。

### R3 批量上传（编辑器顶部按钮）
- 扫描当前笔记正文 resourceImage 引用清单（复用 `lib/markdown.ts` 解析）→ 逐张 `upload_picgo_image` → 精确字符串替换该处 src → 走既有内容更新/保存路径；运行中按钮禁用；结束汇总（成功数/失败文件名清单）。

### R4 预览悬浮单张上传
- `ResourceMarkdownImage` hover 出现「上传图床」小按钮：上传成功后仅替换**该处**引用并提示成功；失败提示原因。编辑模式（textarea）不提供悬浮（无渲染层）。

### R5 粘贴管线（NoteEditor onPaste）
- 见 D4；粘贴图片时 `preventDefault`；识别 `clipboardData` 中的 image 类型（png/jpeg/gif/webp）；插入走编辑器既有内容状态更新；保存协议不变。

## Out of Scope
- 见 D6；另：批量上传不做并发（顺序逐张，量级为论文插图个位数到十位数）。

## Acceptance Criteria
- [ ] PicGo 在线：编辑器「图片上传图床」→ 全部 resource:// 图片替换为云端 URL，资料库资源保留；失败图保留原引用且汇总可见
- [ ] 预览模式悬浮单张上传同语义；只动该张
- [ ] 粘贴截图：默认存资源库并插入 `![…](resource://…)`；设置切「直接上传」+ PicGo 在线 → 插入云端 URL；PicGo 离线 → 回退资源库 + 右下角提示
- [ ] 测试连接：在线/离线两种结果反馈正确
- [ ] 后端单测全绿（响应解析/配置校验/错误分支）；`cargo test` 基线全绿；`npx tsc --noEmit`、`npm run build` 全绿
