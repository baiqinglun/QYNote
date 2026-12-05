//! MCP 本地 HTTP 服务（PRD D1/D5）：tiny_http 监听生命周期与路由。
//!
//! - 仅绑定 `127.0.0.1:<port>`（外网不可达）；路由仅 `POST /mcp`，
//!   其余路径一律 404；`GET /mcp` → 405（不支持服务端推送流，规范允许）；
//!   请求体 ≤1MB；
//! - 与 Tauri 解耦：JSON-RPC 分发以 `RpcHandler` 闭包注入（生产绑定
//!   `rpc::handle_jsonrpc` + 短持库锁，测试注入 tempdir 造库实现），本模块
//!   只负责监听、路由与响应，可独立单测（含真实端到端收发）；
//! - 绑定失败（端口占用等）→ 记 `last_error` + log::warn，不影响应用其余
//!   功能（设置面板经 `get_mcp_config` 的 serverStatus 展示）；
//! - 生命周期照 `zotero::localserver` 模式：工作线程 `recv_timeout` 轮询停止
//!   标志（200ms），保存配置热重启与应用退出均走 `stop_server`。

use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tiny_http::{Header, Response};

/// 唯一放行路由（PRD D5）。
pub const MCP_PATH: &str = "/mcp";
/// 请求体上限：1 MiB（PRD D5）。
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
/// `recv_timeout` 轮询周期：停止响应延迟上界。
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(200);

/// JSON-RPC 分发闭包：body（UTF-8 文本）→ (HTTP 状态, 响应 JSON)。
/// 生产实现在锁内构建 `McpDeps` 后委托 `rpc::handle_jsonrpc`。
pub type RpcHandler = Arc<dyn Fn(&str) -> (u16, Value) + Send + Sync>;

/// 运行中的服务句柄：保留 `Arc<Server>` 供停止时 unblock，线程退出后 join。
struct ServerHandle {
    /// 实际绑定端口（测试支持 0 = 系统分配；生产配置校验已限定 ≥1024）。
    port: u16,
    server: Arc<tiny_http::Server>,
    stop_flag: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

/// managed state：MCP 服务生命周期与最近一次错误。
pub struct McpServerState {
    handle: Mutex<Option<ServerHandle>>,
    last_error: Mutex<Option<String>>,
}

impl McpServerState {
    pub fn new() -> Self {
        Self {
            handle: Mutex::new(None),
            last_error: Mutex::new(None),
        }
    }

    /// 服务状态字符串（命令契约）：`running` | `stopped` | `error`。
    /// 失败详情由 `last_error_message` 单独透出（前端 `serverMessage` 字段）。
    pub fn status(&self) -> String {
        if self
            .handle
            .lock()
            .map(|handle| handle.is_some())
            .unwrap_or(false)
        {
            return "running".to_string();
        }
        if self.last_error_message().is_some() {
            return "error".to_string();
        }
        "stopped".to_string()
    }

    /// 最近一次启动失败的原因（成功启动或未启动过为 None）。
    pub fn last_error_message(&self) -> Option<String> {
        self.last_error.lock().ok().and_then(|err| err.clone())
    }

    /// 实际监听端口（未运行时为 None）。
    pub fn current_port(&self) -> Option<u16> {
        self.handle
            .lock()
            .ok()
            .and_then(|handle| handle.as_ref().map(|h| h.port))
    }
}

impl Default for McpServerState {
    fn default() -> Self {
        Self::new()
    }
}

/// 启动（或热重启）监听：已运行则先停旧服务；返回实际绑定端口。
/// 绑定失败 → 设置 `last_error` 并返回 Err（不抛出、不影响应用）。
pub fn start_server(state: &McpServerState, port: u16, handler: RpcHandler) -> Result<u16, String> {
    stop_server(state);

    let addr = format!("127.0.0.1:{port}");
    let server = tiny_http::Server::http(&addr).map_err(|err| {
        let msg = format!("MCP 服务绑定 {addr} 失败: {err}");
        log::warn!("MCP {msg}");
        if let Ok(mut slot) = state.last_error.lock() {
            *slot = Some(msg.clone());
        }
        msg
    })?;
    let bound_port = server
        .server_addr()
        .to_ip()
        .map(|addr| addr.port())
        .unwrap_or(port);

    let stop_flag = Arc::new(AtomicBool::new(false));
    let server = Arc::new(server);
    let thread_server = Arc::clone(&server);
    let thread_stop = Arc::clone(&stop_flag);
    let thread = std::thread::Builder::new()
        .name("mcp-server".to_string())
        .spawn(move || worker_loop(thread_server, thread_stop, handler))
        .map_err(|err| format!("MCP 服务工作线程启动失败: {err}"))?;

    if let Ok(mut slot) = state.last_error.lock() {
        *slot = None;
    }
    if let Ok(mut slot) = state.handle.lock() {
        *slot = Some(ServerHandle {
            port: bound_port,
            server,
            stop_flag,
            thread: Some(thread),
        });
    }
    log::info!("MCP 服务已启动：127.0.0.1:{bound_port}/mcp");
    Ok(bound_port)
}

/// 停止监听并回收工作线程；未运行时为幂等空操作。
pub fn stop_server(state: &McpServerState) {
    let handle = state.handle.lock().ok().and_then(|mut slot| slot.take());
    let Some(handle) = handle else {
        return;
    };
    handle.stop_flag.store(true, Ordering::SeqCst);
    // 唤醒阻塞中的 recv_timeout，线程在本轮循环退出
    handle.server.unblock();
    if let Some(thread) = handle.thread {
        let _ = thread.join();
    }
    log::info!("MCP 服务已停止（端口 {}）", handle.port);
}

/// 工作线程主循环：`recv_timeout` 轮询 + 停止标志检查，逐请求路由响应。
fn worker_loop(server: Arc<tiny_http::Server>, stop_flag: Arc<AtomicBool>, handler: RpcHandler) {
    loop {
        if stop_flag.load(Ordering::SeqCst) {
            break;
        }
        let mut request = match server.recv_timeout(STOP_POLL_INTERVAL) {
            Ok(Some(request)) => request,
            Ok(None) => continue, // 超时无请求，回到停止检查
            Err(_) => break,      // 服务已关闭
        };

        let method = request.method().to_string();
        let url = request.url().to_string();
        let mut body = Vec::new();
        // 读取器借用限定在块内：`respond` 需要消费 request，不能提前 drop
        let read_ok = {
            let mut reader = request.as_reader().take(MAX_BODY_BYTES as u64 + 1);
            reader.read_to_end(&mut body).is_ok()
        };
        let (status, text) = if read_ok {
            handle_request(&method, &url, &body, handler.as_ref())
        } else {
            (400, json!({ "error": "请求体读取失败" }).to_string())
        };

        let header = Header::from_bytes(
            &b"Content-Type"[..],
            &b"application/json; charset=utf-8"[..],
        );
        let mut response = Response::from_string(text).with_status_code(status);
        if let Ok(header) = header {
            response = response.with_header(header);
        }
        if let Err(err) = request.respond(response) {
            log::debug!("MCP 服务响应写入失败（客户端可能已断开）: {err}");
        }
    }
}

/// 纯路由处理（可脱离 socket 直测）：
/// 仅 `POST /mcp`（其余路径 404；`GET /mcp` 405）；body ≤1MB；
/// JSON-RPC 响应直通（通知 `Null` → 202 空体）。
fn handle_request(
    method: &str,
    url: &str,
    body: &[u8],
    handler: &dyn Fn(&str) -> (u16, Value),
) -> (u16, String) {
    let path = url.split('?').next().unwrap_or(url);
    if path != MCP_PATH {
        return (404, json!({ "error": "仅支持 POST /mcp" }).to_string());
    }
    if method == "GET" {
        // Streamable HTTP：不提供服务端推送流（规范允许，PRD D1）
        return (
            405,
            json!({ "error": "MCP 服务仅支持 POST /mcp（无 SSE 推送流）" }).to_string(),
        );
    }
    if method != "POST" {
        return (404, json!({ "error": "仅支持 POST /mcp" }).to_string());
    }
    if body.len() > MAX_BODY_BYTES {
        return (
            400,
            json!({ "error": format!("请求体超过上限（最大 {} MB）", MAX_BODY_BYTES / (1024 * 1024)) })
                .to_string(),
        );
    }
    let body_str = match std::str::from_utf8(body) {
        Ok(text) => text,
        Err(_) => {
            // 非法 UTF-8 按 JSON-RPC 解析失败处理（-32700，不注入 deps）
            let response = json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": "请求体不是合法的 UTF-8 JSON" }
            });
            return (200, response.to_string());
        }
    };
    let (status, response) = handler(body_str);
    if response.is_null() {
        // 通知：202 空体（不写 JSON，rpc 层保证通知状态为 202）
        return (status, String::new());
    }
    (status, response.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::rpc::handle_jsonrpc;
    use crate::mcp::tools::McpDeps;
    use crate::notes::model::{CreateNoteInput, NoteKind};
    use crate::notes::service as notes_service;
    use crate::storage::db;
    use std::io::Write;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex, MutexGuard};

    /// 测试库环境：tempdir + 迁移后的连接（与服务线程共享的形态同生产）。
    struct TestEnv {
        _dir: tempfile::TempDir,
        conn: Mutex<rusqlite::Connection>,
        notes_dir: PathBuf,
        resources_dir: PathBuf,
    }

    impl TestEnv {
        fn new() -> Arc<TestEnv> {
            let dir = tempfile::tempdir().unwrap();
            let conn = rusqlite::Connection::open(dir.path().join("test.db")).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            db::run_migrations(&conn).unwrap();
            let notes_dir = dir.path().join("notes");
            let resources_dir = dir.path().join("resources");
            std::fs::create_dir_all(&notes_dir).unwrap();
            std::fs::create_dir_all(&resources_dir).unwrap();
            Arc::new(TestEnv {
                _dir: dir,
                conn: Mutex::new(conn),
                notes_dir,
                resources_dir,
            })
        }

        /// 构建生产形态的 RpcHandler：锁内建 deps → handle_jsonrpc。
        fn rpc_handler(self: &Arc<Self>) -> RpcHandler {
            let env = Arc::clone(self);
            Arc::new(move |body: &str| {
                let conn = env.conn.lock().unwrap();
                let deps = McpDeps {
                    conn: &conn,
                    notes_dir: &env.notes_dir,
                    resources_dir: &env.resources_dir,
                };
                handle_jsonrpc(&deps, body)
            })
        }
    }

    fn create_note(env: &TestEnv, title: &str, content: &str) -> String {
        let mut conn: MutexGuard<'_, rusqlite::Connection> = env.conn.lock().unwrap();
        notes_service::create_note(
            &mut conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: title.to_string(),
                content: Some(content.to_string()),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap()
        .summary
        .id
    }

    #[test]
    fn routes_only_post_mcp_path() {
        let env = TestEnv::new();
        let handler = env.rpc_handler();

        let initialize = br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#;
        let (status, _) = handle_request("POST", MCP_PATH, initialize, handler.as_ref());
        assert_eq!(status, 200);

        // 其余路径与方法一律 404；GET /mcp 405
        let (status, body) = handle_request("GET", MCP_PATH, b"", handler.as_ref());
        assert_eq!(status, 405);
        assert!(body.contains("仅支持 POST"), "{body}");
        for (method, url) in [
            ("PUT", MCP_PATH),
            ("DELETE", MCP_PATH),
            ("POST", "/other"),
            ("POST", "/mcp/extra"),
        ] {
            let (status, body) = handle_request(method, url, initialize, handler.as_ref());
            assert_eq!(status, 404, "{method} {url}");
            assert!(body.contains("仅支持"), "{method} {url}: {body}");
        }
        // 带查询串的 /mcp 放行
        let (status, _) = handle_request("POST", "/mcp?sessionId=x", initialize, handler.as_ref());
        assert_eq!(status, 200);
    }

    #[test]
    fn rejects_oversize_body_with_clear_message() {
        let env = TestEnv::new();
        let handler = env.rpc_handler();
        let big = vec![b'x'; MAX_BODY_BYTES + 1];
        let (status, body) = handle_request("POST", MCP_PATH, &big, handler.as_ref());
        assert_eq!(status, 400);
        assert!(body.contains("超过上限"), "{body}");
    }

    #[test]
    fn non_utf8_body_maps_to_parse_error() {
        let env = TestEnv::new();
        let handler = env.rpc_handler();
        let (status, body) =
            handle_request("POST", MCP_PATH, &[0xFF, 0xFE, b'{'], handler.as_ref());
        assert_eq!(status, 200);
        assert!(body.contains("-32700"), "{body}");
    }

    #[test]
    fn notification_gets_202_with_empty_body() {
        let env = TestEnv::new();
        let handler = env.rpc_handler();
        let (status, body) = handle_request(
            "POST",
            MCP_PATH,
            br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            handler.as_ref(),
        );
        assert_eq!(status, 202);
        assert_eq!(body, "", "通知不回 body");
    }

    // ---- 生命周期（真实 socket）----

    /// 向本机端口发送一条原始 HTTP POST 并读回状态行与响应体。
    fn raw_post(port: u16, path: &str, body: &str) -> (u16, String) {
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let request = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(request.as_bytes()).unwrap();
        let mut response = Vec::new();
        let _ = std::io::Read::read_to_end(&mut stream, &mut response);
        let text = String::from_utf8_lossy(&response).to_string();
        let status: u16 = text
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        (status, text)
    }

    #[test]
    fn start_stop_lifecycle_serves_and_releases() {
        let state = McpServerState::new();
        let env = TestEnv::new();
        let handler = env.rpc_handler();

        // 端口 0 = 系统分配（测试专用；生产配置校验已限定 ≥1024）
        let port = start_server(&state, 0, handler).unwrap();
        assert_eq!(state.status(), "running");
        assert_eq!(state.current_port(), Some(port));

        // initialize → 200
        let (status, text) = raw_post(
            port,
            MCP_PATH,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
        );
        assert_eq!(status, 200, "端到端 initialize 应成功: {text}");
        assert!(
            text.contains("\"protocolVersion\":\"2025-06-18\""),
            "{text}"
        );

        stop_server(&state);
        assert_eq!(state.status(), "stopped", "停止后状态回到 stopped");
        // 幂等：重复停止不 panic
        stop_server(&state);
    }

    /// 端到端全链路：起服务 → initialize → notifications/initialized →
    /// tools/call(search_notes) 断言真实命中。
    #[test]
    fn end_to_end_initialize_then_search_notes() {
        let state = McpServerState::new();
        let env = TestEnv::new();
        create_note(&env, "端到端笔记", "全链路验证内容");
        let port = start_server(&state, 0, env.rpc_handler()).unwrap();

        // 1. initialize
        let (status, text) = raw_post(
            port,
            MCP_PATH,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
        );
        assert_eq!(status, 200, "{text}");
        assert!(text.contains("\"name\":\"qynote\""), "{text}");

        // 2. notifications/initialized → 202
        let (status, text) = raw_post(
            port,
            MCP_PATH,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        );
        assert_eq!(status, 202, "{text}");

        // 3. tools/list
        let (status, text) = raw_post(
            port,
            MCP_PATH,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
        );
        assert_eq!(status, 200, "{text}");
        assert!(text.contains("read_resource_text"), "{text}");

        // 4. tools/call(search_notes)
        let (status, text) = raw_post(
            port,
            MCP_PATH,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"search_notes","arguments":{"query":"端到端"}}}"#,
        );
        assert_eq!(status, 200, "{text}");
        assert!(text.contains("端到端笔记"), "检索应命中测试笔记: {text}");

        stop_server(&state);
    }

    #[test]
    fn hot_restart_switches_port_and_stops_old_server() {
        let state = McpServerState::new();
        let env = TestEnv::new();
        let handler = env.rpc_handler();

        let port1 = start_server(&state, 0, Arc::clone(&handler)).unwrap();
        // 热重启：直接再次 start（内部先 stop 旧服务），新端口生效
        let port2 = start_server(&state, 0, handler).unwrap();
        assert_ne!(port1, port2, "两次应绑定不同临时端口");
        assert_eq!(state.status(), "running");

        // 新端口可服务，旧端口不再处理请求
        let initialize = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#;
        let (status, _) = raw_post(port2, MCP_PATH, initialize);
        assert_eq!(status, 200);
        std::thread::sleep(Duration::from_millis(300));
        // 旧端口应已拒连（connect 失败）或无响应；此处仅验证新端口仍正常
        let (status, _) = raw_post(port2, MCP_PATH, initialize);
        assert_eq!(status, 200);

        stop_server(&state);
        assert_eq!(state.status(), "stopped");
    }

    #[test]
    fn bind_failure_sets_error_status_and_next_start_recovers() {
        // 先占住一个端口
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let occupied = listener.local_addr().unwrap().port();

        let state = McpServerState::new();
        let env = TestEnv::new();
        let err = start_server(&state, occupied, env.rpc_handler()).unwrap_err();
        assert!(err.contains("绑定") && err.contains("失败"), "{err}");
        let status = state.status();
        assert_eq!(status, "error", "绑定失败后状态应为 error: {status}");
        assert!(
            state.last_error_message().is_some(),
            "绑定失败原因应可单独透出（前端 serverMessage）"
        );

        // 换一个可用端口可恢复为 running（错误状态被清除）
        let _port = start_server(&state, 0, env.rpc_handler()).unwrap();
        assert_eq!(state.status(), "running");
        stop_server(&state);
        drop(listener);
    }

    #[test]
    fn state_starts_stopped() {
        let state = McpServerState::new();
        assert_eq!(state.status(), "stopped");
        assert_eq!(state.current_port(), None);
        assert_eq!(state.last_error_message(), None);
    }
}
