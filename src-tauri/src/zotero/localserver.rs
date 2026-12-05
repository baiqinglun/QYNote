//! Zotero 本地接收服务（PRD D3 / design.md §3.2）：tiny_http 监听生命周期与路由。
//!
//! - 仅绑定 `127.0.0.1:<port>`（外网不可达）；仅 `POST /zotero/import`，
//!   其余一律 404；请求体 ≤2MB；
//! - 与 Tauri 解耦：导入处理以 `ImportHandler` 闭包注入（生产绑定
//!   `zotero::import::handle_import`，测试注入记录型假实现），本模块
//!   只负责监听、路由与响应，可独立单测（含真实端到端收发）；
//! - 绑定失败（端口占用等）→ 记 `last_error` + log::warn，不影响应用其余
//!   功能（设置面板经 `get_zotero_config` 的 serverStatus 展示）；
//! - 停止：工作线程以 `recv_timeout` 轮询停止标志（200ms），保存配置热重启
//!   与应用退出均走 `stop_server`。

use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::json;
use tiny_http::{Header, Response};

use crate::error::AppError;
use crate::zotero::import::{ImportResult, ZoteroImportPayload};

/// 唯一放行路由（PRD D2）。
pub const IMPORT_PATH: &str = "/zotero/import";
/// 请求体上限：2 MiB（PRD D3）。
pub const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
/// `recv_timeout` 轮询周期：停止响应延迟上界。
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(200);

/// 导入处理闭包：payload 校验与落库在调用方注入（锁内执行，见 import.rs）。
pub type ImportHandler =
    Arc<dyn Fn(ZoteroImportPayload) -> crate::error::AppResult<ImportResult> + Send + Sync>;

/// 运行中的服务句柄：保留 `Arc<Server>` 供停止时 unblock，线程退出后 join。
struct ServerHandle {
    /// 实际绑定端口（支持 0 = 系统分配，测试用；生产配置校验已限定 ≥1024）。
    port: u16,
    server: Arc<tiny_http::Server>,
    stop_flag: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

/// managed state：本地接收服务生命周期与最近一次错误。
pub struct LocalServerState {
    handle: Mutex<Option<ServerHandle>>,
    last_error: Mutex<Option<String>>,
}

impl LocalServerState {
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

    /// 实际监听端口（端口 0 由系统分配时以实际值为准）。
    pub fn current_port(&self) -> Option<u16> {
        self.handle
            .lock()
            .ok()
            .and_then(|handle| handle.as_ref().map(|h| h.port))
    }
}

impl Default for LocalServerState {
    fn default() -> Self {
        Self::new()
    }
}

/// 启动（或热重启）监听：已运行则先停旧服务；返回实际绑定端口。
/// 绑定失败 → 设置 `last_error` 并返回 Err（不抛出、不影响应用）。
pub fn start_server(
    state: &LocalServerState,
    port: u16,
    handler: ImportHandler,
) -> Result<u16, String> {
    stop_server(state);

    let addr = format!("127.0.0.1:{port}");
    let server = tiny_http::Server::http(&addr).map_err(|err| {
        let msg = format!("本地接收服务绑定 {addr} 失败: {err}");
        log::warn!("Zotero {msg}");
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
        .name("zotero-localserver".to_string())
        .spawn(move || worker_loop(thread_server, thread_stop, handler))
        .map_err(|err| format!("本地接收服务工作线程启动失败: {err}"))?;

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
    log::info!("Zotero 本地接收服务已启动：127.0.0.1:{bound_port}");
    Ok(bound_port)
}

/// 停止监听并回收工作线程；未运行时为幂等空操作。
pub fn stop_server(state: &LocalServerState) {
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
    log::info!("Zotero 本地接收服务已停止（端口 {}）", handle.port);
}

/// 工作线程主循环：`recv_timeout` 轮询 + 停止标志检查，逐请求路由响应。
fn worker_loop(server: Arc<tiny_http::Server>, stop_flag: Arc<AtomicBool>, handler: ImportHandler) {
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
            error_body(400, "请求体读取失败")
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
            log::debug!("Zotero 接收服务响应写入失败（客户端可能已断开）: {err}");
        }
    }
}

/// 组装错误响应 JSON。
fn error_body(status: u16, message: &str) -> (u16, String) {
    (
        status,
        json!({ "ok": false, "message": message }).to_string(),
    )
}

/// 纯路由处理（可脱离 socket 直测）：
/// 仅 `POST /zotero/import`；body ≤2MB；JSON 解析失败 / `InvalidInput`
/// → 400 带原因；其余业务错误 → 500；成功 → 200 `{ok, noteId, resourceId}`。
fn handle_request(
    method: &str,
    url: &str,
    body: &[u8],
    handler: &dyn Fn(ZoteroImportPayload) -> crate::error::AppResult<ImportResult>,
) -> (u16, String) {
    let path = url.split('?').next().unwrap_or(url);
    if method != "POST" || path != IMPORT_PATH {
        return error_body(404, "仅支持 POST /zotero/import");
    }
    if body.len() > MAX_BODY_BYTES {
        return error_body(
            400,
            &format!(
                "请求体超过上限（最大 {} MB）",
                MAX_BODY_BYTES / (1024 * 1024)
            ),
        );
    }
    let payload: ZoteroImportPayload = match serde_json::from_slice(body) {
        Ok(payload) => payload,
        Err(err) => return error_body(400, &format!("请求体不是合法的导入 JSON: {err}")),
    };
    match handler(payload) {
        Ok(result) => match serde_json::to_string(&result) {
            Ok(text) => (200, text),
            Err(err) => error_body(500, &format!("序列化导入结果失败: {err}")),
        },
        Err(AppError::InvalidInput(message)) => error_body(400, &message),
        Err(err) => error_body(500, &err.to_string()),
    }
}

// ---------------------------------------------------------------------------
// 测试：路由全分支 + 生命周期（真实端口启停、端到端收发、绑定失败降级）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    type Calls = Arc<Mutex<Vec<ZoteroImportPayload>>>;

    /// 记录型假处理器（闭包实现）：记录收到的 payload，按工厂产出结果。
    /// 用工厂而非值：`AppError` 含 `io::Error` 变体不可 Clone。
    fn recording_handler<F>(calls: &Calls, result: F) -> ImportHandler
    where
        F: Fn() -> crate::error::AppResult<ImportResult> + Send + Sync + 'static,
    {
        let calls = Arc::clone(calls);
        Arc::new(move |payload: ZoteroImportPayload| {
            calls.lock().unwrap().push(payload);
            result()
        })
    }

    fn ok_result() -> crate::error::AppResult<ImportResult> {
        Ok(ImportResult {
            ok: true,
            note_id: "note-1".to_string(),
            resource_id: Some("res-1".to_string()),
        })
    }

    fn payload_json(title: &str) -> String {
        format!(
            r#"{{"item":{{"title":"{title}","creators":[],"date":"","abstractNote":"","doi":"","tags":[]}},"pdfPath":null}}"#
        )
    }

    // ---- 纯路由 ----

    #[test]
    fn routes_only_post_import_path() {
        let calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let handler = recording_handler(&calls, ok_result);
        let (status, _) = handle_request(
            "POST",
            IMPORT_PATH,
            payload_json("t").as_bytes(),
            handler.as_ref(),
        );
        assert_eq!(status, 200);

        // 其余路径与方法一律 404
        for (method, url) in [
            ("GET", IMPORT_PATH),
            ("PUT", IMPORT_PATH),
            ("POST", "/other"),
            ("POST", "/zotero/imports"),
        ] {
            let (status, body) =
                handle_request(method, url, payload_json("t").as_bytes(), handler.as_ref());
            assert_eq!(status, 404, "{method} {url}");
            assert!(body.contains("仅支持"), "{body}");
        }
        // 带查询串的导入路径放行
        let (status, _) = handle_request(
            "POST",
            "/zotero/import?from=zotero",
            payload_json("t").as_bytes(),
            handler.as_ref(),
        );
        assert_eq!(status, 200);
    }

    #[test]
    fn rejects_oversize_body() {
        let calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let handler = recording_handler(&calls, ok_result);
        let big = vec![b'x'; MAX_BODY_BYTES + 1];
        let (status, body) = handle_request("POST", IMPORT_PATH, &big, handler.as_ref());
        assert_eq!(status, 400);
        assert!(body.contains("超过上限"), "{body}");
        assert!(calls.lock().unwrap().is_empty(), "超限请求不进处理器");
    }

    #[test]
    fn rejects_bad_json_with_reason() {
        let calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let handler = recording_handler(&calls, ok_result);
        let (status, body) = handle_request("POST", IMPORT_PATH, b"{not-json", handler.as_ref());
        assert_eq!(status, 400);
        assert!(body.contains("不是合法的导入 JSON"), "{body}");
    }

    #[test]
    fn maps_invalid_input_to_400_and_others_to_500() {
        let invalid_calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let invalid = recording_handler(&invalid_calls, || {
            Err(AppError::InvalidInput("条目标题不能为空".to_string()))
        });
        let (status, body) = handle_request(
            "POST",
            IMPORT_PATH,
            payload_json("t").as_bytes(),
            invalid.as_ref(),
        );
        assert_eq!(status, 400, "InvalidInput 落 400 语义");
        assert!(body.contains("标题不能为空"), "{body}");

        let storage_calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let storage = recording_handler(&storage_calls, || {
            Err(AppError::Storage("数据库错误".to_string()))
        });
        let (status, _) = handle_request(
            "POST",
            IMPORT_PATH,
            payload_json("t").as_bytes(),
            storage.as_ref(),
        );
        assert_eq!(status, 500, "非输入类错误落 500");
    }

    #[test]
    fn ok_response_carries_import_result() {
        let calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let handler = recording_handler(&calls, ok_result);
        let (status, body) = handle_request(
            "POST",
            IMPORT_PATH,
            payload_json("论文名").as_bytes(),
            handler.as_ref(),
        );
        assert_eq!(status, 200);
        assert!(body.contains("\"ok\":true"), "{body}");
        assert!(body.contains("\"noteId\":\"note-1\""), "{body}");
        assert!(body.contains("\"resourceId\":\"res-1\""), "{body}");
        let snapshot = calls.lock().unwrap();
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].item.title, "论文名");
    }

    // ---- 生命周期（真实 socket）----

    /// 向本机端口发送一条原始 HTTP 请求并读回状态行与响应体。
    fn raw_post(port: u16, body: &str) -> (u16, String) {
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let request = format!(
            "POST /zotero/import HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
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
        let state = LocalServerState::new();
        let calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let handler = recording_handler(&calls, ok_result);

        // 端口 0 = 系统分配（测试专用；生产配置校验已限定 ≥1024）
        let port = start_server(&state, 0, handler).unwrap();
        assert_eq!(state.status(), "running");

        let (status, _) = raw_post(port, &payload_json("端到端"));
        assert_eq!(status, 200, "端到端请求应成功");
        assert_eq!(calls.lock().unwrap().len(), 1);

        stop_server(&state);
        assert_eq!(state.status(), "stopped", "停止后状态回到 stopped");
        // 幂等：重复停止不 panic
        stop_server(&state);
    }

    #[test]
    fn hot_restart_switches_port_and_stops_old_server() {
        let state = LocalServerState::new();
        let calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let handler = recording_handler(&calls, ok_result);

        let port1 = start_server(&state, 0, handler.clone()).unwrap();
        // 热重启：直接再次 start（内部先 stop 旧服务），新端口生效
        let port2 = start_server(&state, 0, handler).unwrap();
        assert_ne!(port1, port2, "两次应绑定不同临时端口");
        assert_eq!(state.status(), "running");

        // 新端口可服务，且旧端口已不再处理请求（全局仅一份记录）
        let (status, _) = raw_post(port2, &payload_json("重启后"));
        assert_eq!(status, 200);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(calls.lock().unwrap().len(), 1, "旧端口应已停用");

        stop_server(&state);
        assert_eq!(state.status(), "stopped");
    }

    #[test]
    fn bind_failure_sets_error_status_and_next_start_recovers() {
        // 先占住一个端口
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let occupied = listener.local_addr().unwrap().port();

        let state = LocalServerState::new();
        let calls: Calls = Arc::new(Mutex::new(Vec::new()));
        let err = start_server(&state, occupied, recording_handler(&calls, ok_result)).unwrap_err();
        assert!(err.contains("绑定") && err.contains("失败"), "{err}");
        let status = state.status();
        assert_eq!(status, "error", "绑定失败后状态应为 error: {status}");
        assert!(
            state.last_error_message().is_some(),
            "绑定失败原因应可单独透出（前端 serverMessage）"
        );

        // 换一个可用端口可恢复为 running（错误状态被清除）
        let _port = start_server(&state, 0, recording_handler(&calls, ok_result)).unwrap();
        assert_eq!(state.status(), "running");
        stop_server(&state);
        drop(listener);
    }

    #[test]
    fn state_starts_stopped() {
        let state = LocalServerState::new();
        assert_eq!(state.status(), "stopped");
    }
}
