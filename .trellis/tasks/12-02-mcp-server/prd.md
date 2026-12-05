# MCP 服务：外部 AI 只读查询本地资料

## Goal

QYNote 内置 **MCP（Model Context Protocol）服务**：外部 AI 客户端（Cherry Studio / ChatWise / MCP Inspector / Claude 系等支持 HTTP MCP 者）配置 `http://127.0.0.1:<port>/mcp` 后，可**只读查询**本地资料——笔记检索与全文、标签、资料库条目与 PDF 抽取文本。设置→集成可开关（默认关）、改端口（热重启）、看状态、复制连接 URL。

## Background

- QYNote 已有两套 tiny_http 本地服务先例：Zotero 接收服务（`zotero/localserver.rs`，启用开关+热重启+状态徽标全套模式）与资料流式预览服务（`resources/preview_server.rs`）——MCP 服务照此生命周期模式实现。
- MCP 走 **Streamable HTTP**（JSON-RPC 2.0 over POST），GUI 应用无法做 stdio 传输（stdio 需客户端拉起子进程）；不引 SDK，手写最小 JSON-RPC 分发（serde_json 已有依赖）。
- PDF 文本抽取已有 `pipeline/pdf.rs::extract_pdf_text`；笔记/资源/标签查询全部复用 notes/resources service 既有函数。
- **实现排 `12-02-tag-management` 完成之后**（同改 lib.rs/types.ts/api.ts/hooks/设置区）。

## Decisions

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 传输 | Streamable HTTP：`POST /mcp` 收单条 JSON-RPC 请求回 `application/json`；`GET /mcp` → 405（不支持服务端推送流，规范允许）；仅绑定 `127.0.0.1`；默认端口 **23170**（1024–65535 可改，保存热重启）；默认**关闭** |
| D2 | 协议面 | `initialize`（回显客户端 protocolVersion，capabilities 只声明 `tools`，serverInfo=name/version）→ `notifications/initialized`（202 空体）→ `tools/list` → `tools/call`；`resources/*`、`prompts/*` 不暴露；未知方法 `-32601`；解析失败 `-32700`；无效请求 `-32600`；参数错 `-32602`；工具执行失败 → result `isError:true` + message（MCP 语义）；无会话状态（无状态模式，不签发 Session-Id） |
| D3 | 工具集（全只读） | ① `search_notes(query, tag?, limit≤20)`：标题/内容关键词命中 → `{id, title, tags, updatedAt, preview(≤200字)}` ② `read_note(note_id)`：完整 markdown（上限 200KB，超出截断说明）③ `list_resources(keyword?, category?, limit≤50)`：`{id, name, category, sizeBytes, tags}` ④ `read_resource_text(resource_id)`：PDF → extract_pdf_text（上限 100KB 截断），文本类直读，图片/其他 → 说明性回执 ⑤ `list_tags()`：标签+计数 |
| D4 | 设置 | 集成分区新增「MCP 服务」区块：启用开关（默认关）+ 端口输入 + 状态徽标（running/stopped/error，复用 Zotero 状态元数据模式）+ 连接 URL 展示与一键复制；配置存 `app_settings(mcp_config)` JSON camelCase `{enabled, port}`（参照 zotero_config 先例） |
| D5 | 安全 | 仅回环绑定；body ≤1MB；v1 无鉴权（工具全只读 + 回环可达；设置区文案提醒勿将端口暴露公网）；路径仅 `/mcp`，其余 404 |
| D6 | 不做 | stdio 传输、resources/prompts 能力、任何写操作、鉴权 token、多会话、SSE 推送流 |

## Requirements

### R1 后端 `src-tauri/src/mcp/`
- `config.rs`：`McpConfig { enabled, port }` 读写/默认（enabled=false, port=23170）/校验（复用端口范围规则）
- `server.rs`：tiny_http 生命周期（启动/停止/热重启，参照 `zotero/localserver.rs` 模式，Managed State `McpServerState`；lib.rs setup 启用时随应用启动）+ JSON-RPC 分发（`handle_request(conn, notes_dir, resources_dir, body) -> (status, json)` 纯函数可测）
- `tools.rs`：五个工具的 inputSchema（JSON Schema）与实现（短持 LibraryState 锁 + 既有 service 函数 + `extract_pdf_text`；资源路径解析参照 `commands/picgo.rs` 的 `read_resource_with_path` 用法）
- 工具执行失败不崩协议：捕获 → `isError:true` 文本回执

### R2 设置 UI
- `IntegrationSection.tsx` Zotero 区块后追加「MCP 服务」：开关/端口/状态/URL 复制；保存并入分区保存流（与 Zotero/PicGo 草稿各自 dirty 分流一致）；后端保存命令热重启

### R3 测试
- 协议分发单测：initialize/initialized/tools list/tools call/未知方法/坏 JSON/数组批量请求拒绝
- 工具层 tempdir 测试：search_notes 中文命中、read_note、read_resource_text（假 PDF fixture 抽文本/图片说明回执）、list_tags
- tiny_http 端到端一条（参照 localserver/picgo 测试基建）

## Acceptance Criteria
- [ ] 设置开启后 `curl -X POST http://127.0.0.1:23170/mcp` 走通 initialize → tools/list → tools/call(search_notes)；关闭后拒连
- [ ] 真实外部客户端（MCP Inspector 或 Cherry Studio）配置 URL 能列出并调用五个工具
- [ ] search_notes 中文关键词命中；read_resource_text 对 PDF 返回抽取文本、对图片返回说明回执
- [ ] 端口修改热生效（旧端口拒连、新端口通）；应用重启后开关/端口持久
- [ ] `cargo test` 新增全绿基线全绿；`npx tsc --noEmit`、`npm run build` 全绿
