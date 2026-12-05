# design.md — MCP 服务

## 1. 架构

```
设置→集成「MCP 服务」 ──get/save──▶ commands/mcp.rs（保存热重启）──▶ mcp::config（app_settings JSON）
外部 AI 客户端 ──POST /mcp (JSON-RPC)──▶ mcp::server（tiny_http 循环，127.0.0.1）
                                            ├─ initialize / initialized / tools/list
                                            └─ tools/call ──▶ mcp::tools ──▶ notes/resources service（短持库锁）+ pdf-extract
```

## 2. 模块

| 文件 | 内容 |
|---|---|
| `mcp/config.rs` | McpConfig（enabled/port，默认 false/23170），`app_settings("mcp_config")` 读写校验（zotero/config.rs 模式） |
| `mcp/rpc.rs` | JSON-RPC 信封类型 + 分发纯函数：解析→method 路由→result/error；`-32700/-32600/-32601/-32602` 映射；数组批量请求 → 单个 -32600 error 对象 |
| `mcp/tools.rs` | TOOLS 静态定义（name/description/inputSchema）+ `call_tool(name, args, deps)`；deps 注入 conn/notes_dir/resources_dir（tempdir 可测） |
| `mcp/server.rs` | `McpServerState`（Managed）+ start/stop/hot-restart（zotero/localserver.rs 模式）；请求体 ≤1MB；非 /mcp 404 |
| `commands/mcp.rs` | get/save_mcp_config（保存校验+热重启+返回生效状态，含 running/port/error） |
| 前端 | types/api/hooks（useMcpConfig，normalize 容错参照 useZoteroConfig）+ IntegrationSection「MCP 服务」区块 |

## 3. 协议要点

- initialize result：`{ protocolVersion: <回显请求值，缺省 "2025-06-18">, capabilities: { tools: {} }, serverInfo: { name: "qynote", version: env!("CARGO_PKG_VERSION") } }`
- tools/call result：`{ content: [{ type: "text", text: <markdown/JSON 文本> }], isError?: true }`；工具内部 Err → isError:true + 中文原因（不破坏协议层）
- search_notes 实现：按 query 在标题/正文 LIKE 匹配（notes 表 + md 文件读正文；v1 LIKE 即可，不建全文索引）；tag 过滤走 note_tags；limit clamp 1..=20
- read_resource_text：mime/分类分流——pdf → extract_pdf_text；text/markdown/code → 直读；image/media/archive → 「该类型不支持文本抽取」说明回执（isError:false）

## 4. 测试策略

- rpc.rs 纯函数直测（tempdir 造库+假笔记/假 PDF）；tools.rs 逐工具；tiny_http 端到端一条（initialize→tools/call 全链路）
- 前端 tsc/build；UI 手动验收（含 MCP Inspector 真连）

## 5. 次序与回滚

- 排 tag-management 完成后（lib.rs/types/api/hooks/IntegrationSection 冲突面）
- 回滚：移除区块与模块即可；mcp_config 孤儿键无碍
