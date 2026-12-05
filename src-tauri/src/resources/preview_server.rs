//! 本地资料库流式 HTTP 预览服务（支持 PDF 原生预览与 HTTP Range 分片读取）。
//!
//! - 仅绑定 `127.0.0.1:0`（仅本机回环可达，系统自动分配空闲端口）；
//! - 携带进程级随机 `token` 校验，仅开放 `GET` / `HEAD /resources/<uuid>?token=<token>`；
//! - 文件流式读取，不将整文件载入内存，支持任意大小 PDF、图片等大文件预览；
//! - 实现 `Drop` 自动停机并回收后台线程。

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tiny_http::{Header, Method, Response, StatusCode};

use crate::error::{AppError, AppResult};

const STOP_POLL_INTERVAL: Duration = Duration::from_millis(200);
const RESOURCE_PATH_PREFIX: &str = "/resources/";

/// 根据资料 UUID 查找磁盘真实路径与 MIME 类型（调用方通常做一次短锁 DB 查询）。
pub type ResourceLookup = Arc<dyn Fn(&str) -> AppResult<(PathBuf, String)> + Send + Sync>;

struct ServerHandle {
    port: u16,
    token: String,
    server: Arc<tiny_http::Server>,
    stop_flag: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

/// 托管状态：本地流式预览 HTTP 服务。
pub struct ResourcePreviewServerState {
    handle: Mutex<Option<ServerHandle>>,
}

impl ResourcePreviewServerState {
    pub fn new() -> Self {
        Self {
            handle: Mutex::new(None),
        }
    }

    /// 启动本地流式预览服务；已运行时幂等返回现有端口。
    pub fn start(&self, lookup: ResourceLookup) -> Result<u16, String> {
        if let Ok(guard) = self.handle.lock() {
            if let Some(existing) = guard.as_ref() {
                return Ok(existing.port);
            }
        }

        let server = tiny_http::Server::http("127.0.0.1:0")
            .map_err(|err| format!("资料预览服务启动失败: {err}"))?;
        let port = server
            .server_addr()
            .to_ip()
            .map(|addr| addr.port())
            .ok_or_else(|| "资料预览服务无法获取绑定端口".to_string())?;
        let token = uuid::Uuid::new_v4().to_string();

        let stop_flag = Arc::new(AtomicBool::new(false));
        let server = Arc::new(server);
        let thread_server = Arc::clone(&server);
        let thread_stop = Arc::clone(&stop_flag);
        let thread_token = token.clone();

        let thread = std::thread::Builder::new()
            .name("qynote-resource-preview".to_string())
            .spawn(move || worker_loop(thread_server, thread_stop, thread_token, lookup))
            .map_err(|err| format!("资料预览服务线程启动失败: {err}"))?;

        if let Ok(mut guard) = self.handle.lock() {
            *guard = Some(ServerHandle {
                port,
                token,
                server,
                stop_flag,
                thread: Some(thread),
            });
        }
        log::info!("资料流式预览服务已启动：127.0.0.1:{port}");
        Ok(port)
    }

    /// 停止服务并等待后台线程退出（幂等）。
    pub fn stop(&self) {
        let handle = self.handle.lock().ok().and_then(|mut slot| slot.take());
        let Some(handle) = handle else {
            return;
        };
        handle.stop_flag.store(true, Ordering::SeqCst);
        handle.server.unblock();
        if let Some(thread) = handle.thread {
            let _ = thread.join();
        }
    }

    /// 返回指定资料的可访问本机预览 URL；服务未启动或 id 非法时返回 `None`。
    pub fn url_for_resource(&self, id: &str) -> Option<String> {
        if uuid::Uuid::parse_str(id).is_err() {
            return None;
        }
        let guard = self.handle.lock().ok()?;
        let handle = guard.as_ref()?;
        Some(format!(
            "http://127.0.0.1:{}/resources/{}?token={}",
            handle.port, id, handle.token
        ))
    }
}

impl Default for ResourcePreviewServerState {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for ResourcePreviewServerState {
    fn drop(&mut self) {
        self.stop();
    }
}

fn worker_loop(
    server: Arc<tiny_http::Server>,
    stop_flag: Arc<AtomicBool>,
    expected_token: String,
    lookup: ResourceLookup,
) {
    loop {
        if stop_flag.load(Ordering::SeqCst) {
            break;
        }
        let request = match server.recv_timeout(STOP_POLL_INTERVAL) {
            Ok(Some(req)) => req,
            Ok(None) => continue,
            Err(_) => break,
        };
        serve_request(request, &expected_token, lookup.as_ref());
    }
}

fn push_header(headers: &mut Vec<Header>, name: &str, value: &str) {
    if let Ok(header) = Header::from_bytes(name.as_bytes(), value.as_bytes()) {
        headers.push(header);
    }
}

fn respond_status(request: tiny_http::Request, status: u16, body: &str) {
    let mut response = Response::from_string(body.to_string()).with_status_code(StatusCode(status));
    if let Ok(header) = Header::from_bytes(&b"Content-Type"[..], &b"text/plain; charset=utf-8"[..])
    {
        response = response.with_header(header);
    }
    let _ = request.respond(response);
}

fn serve_request(
    request: tiny_http::Request,
    expected_token: &str,
    lookup: &dyn Fn(&str) -> AppResult<(PathBuf, String)>,
) {
    let method = request.method().clone();
    if method != Method::Get && method != Method::Head {
        respond_status(request, 405, "Method Not Allowed");
        return;
    }

    let id = match parse_request_target(request.url(), expected_token) {
        Ok(id) => id,
        Err(status) => {
            respond_status(
                request,
                status,
                if status == 403 {
                    "Forbidden"
                } else {
                    "Not Found"
                },
            );
            return;
        }
    };

    let (file_path, mime_type) = match lookup(&id) {
        Ok(info) => info,
        Err(AppError::ResourceNotFound(_)) | Err(AppError::InvalidInput(_)) => {
            respond_status(request, 404, "Resource Not Found");
            return;
        }
        Err(_) => {
            respond_status(request, 500, "Internal Server Error");
            return;
        }
    };

    let mut file = match File::open(&file_path) {
        Ok(file) => file,
        Err(_) => {
            respond_status(request, 404, "File Not Found");
            return;
        }
    };
    let Ok(meta) = file.metadata() else {
        respond_status(request, 500, "Metadata Error");
        return;
    };
    let file_size = meta.len();

    let range_header = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Range"))
        .map(|h| h.value.as_str().to_string());

    let mut headers = Vec::new();
    push_header(&mut headers, "Content-Type", &mime_type);
    push_header(&mut headers, "Content-Disposition", "inline");
    push_header(&mut headers, "Accept-Ranges", "bytes");
    push_header(&mut headers, "X-Content-Type-Options", "nosniff");
    push_header(&mut headers, "Cache-Control", "private, max-age=60");

    if method == Method::Head {
        push_header(&mut headers, "Content-Length", &file_size.to_string());
        let response = Response::new(StatusCode(200), headers, std::io::empty(), Some(0), None);
        let _ = request.respond(response);
        return;
    }

    if let Some(raw_range) = range_header {
        if file_size == 0 {
            let mut err_headers = Vec::new();
            push_header(&mut err_headers, "Content-Range", "bytes */0");
            let response = Response::new(
                StatusCode(416),
                err_headers,
                std::io::empty(),
                Some(0),
                None,
            );
            let _ = request.respond(response);
            return;
        }
        let Some((start, end)) = parse_range_header(&raw_range, file_size) else {
            let mut err_headers = Vec::new();
            push_header(
                &mut err_headers,
                "Content-Range",
                &format!("bytes */{file_size}"),
            );
            let response = Response::new(
                StatusCode(416),
                err_headers,
                std::io::empty(),
                Some(0),
                None,
            );
            let _ = request.respond(response);
            return;
        };
        if file.seek(SeekFrom::Start(start)).is_err() {
            respond_status(request, 500, "Seek Failed");
            return;
        }
        let len = end - start + 1;
        push_header(
            &mut headers,
            "Content-Range",
            &format!("bytes {start}-{end}/{file_size}"),
        );
        let reader = file.take(len);
        let response = Response::new(
            StatusCode(206),
            headers,
            reader,
            usize::try_from(len).ok(),
            None,
        );
        let _ = request.respond(response);
        return;
    }

    let response = Response::new(
        StatusCode(200),
        headers,
        file,
        usize::try_from(file_size).ok(),
        None,
    );
    let _ = request.respond(response);
}

/// 校验请求路径 `/resources/<uuid>?token=<token>`：
/// - 路径非法或 id 非 UUID → `Err(404)`；
/// - token 缺失或不匹配 → `Err(403)`；
/// - 通过 → `Ok(lowercase_uuid)`。
pub(crate) fn parse_request_target(url: &str, expected_token: &str) -> Result<String, u16> {
    let (path, query) = match url.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (url, None),
    };
    let Some(raw_id) = path.strip_prefix(RESOURCE_PATH_PREFIX) else {
        return Err(404);
    };
    if raw_id.is_empty() || raw_id.contains('/') {
        return Err(404);
    }
    let Ok(parsed_uuid) = uuid::Uuid::parse_str(raw_id) else {
        return Err(404);
    };

    let provided_token = query.and_then(|q| {
        q.split('&')
            .filter_map(|pair| pair.split_once('='))
            .find(|(k, _)| *k == "token")
            .map(|(_, v)| v)
    });
    if provided_token != Some(expected_token) {
        return Err(403);
    }

    Ok(parsed_uuid.to_string())
}

/// 解析单个 HTTP `Range: bytes=...` 请求头，返回闭区间 `(start, end)`。
pub(crate) fn parse_range_header(header: &str, file_size: u64) -> Option<(u64, u64)> {
    if file_size == 0 {
        return None;
    }
    let trimmed = header.trim();
    let bytes_spec = trimmed.strip_prefix("bytes=")?;
    if bytes_spec.contains(',') {
        return None;
    }
    let (start_raw, end_raw) = bytes_spec.split_once('-')?;
    let start_raw = start_raw.trim();
    let end_raw = end_raw.trim();

    if start_raw.is_empty() {
        let suffix_len: u64 = end_raw.parse().ok()?;
        if suffix_len == 0 {
            return None;
        }
        let start = file_size.saturating_sub(suffix_len);
        return Some((start, file_size - 1));
    }

    let start: u64 = start_raw.parse().ok()?;
    if start >= file_size {
        return None;
    }
    let end = if end_raw.is_empty() {
        file_size - 1
    } else {
        let parsed_end: u64 = end_raw.parse().ok()?;
        if parsed_end < start {
            return None;
        }
        parsed_end.min(file_size - 1)
    };
    Some((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpStream;

    #[test]
    fn parse_request_target_validates_path_uuid_and_token() {
        let valid_id = "0f0e0d0c-0b0a-4938-8273-6f6e65000001";
        assert_eq!(
            parse_request_target(&format!("/resources/{valid_id}?token=secret"), "secret"),
            Ok(valid_id.to_string())
        );
        assert_eq!(
            parse_request_target(&format!("/resources/{valid_id}?token=wrong"), "secret"),
            Err(403)
        );
        assert_eq!(
            parse_request_target(&format!("/resources/{valid_id}"), "secret"),
            Err(403)
        );
        assert_eq!(
            parse_request_target("/other/x?token=secret", "secret"),
            Err(404)
        );
        assert_eq!(
            parse_request_target("/resources/not-uuid?token=secret", "secret"),
            Err(404)
        );
    }

    #[test]
    fn parse_range_header_supports_open_closed_and_suffix_ranges() {
        assert_eq!(parse_range_header("bytes=0-9", 100), Some((0, 9)));
        assert_eq!(parse_range_header("bytes=10-", 100), Some((10, 99)));
        assert_eq!(parse_range_header("bytes=50-999", 100), Some((50, 99)));
        assert_eq!(parse_range_header("bytes=-15", 100), Some((85, 99)));
        assert_eq!(parse_range_header("bytes=-200", 100), Some((0, 99)));
        assert_eq!(parse_range_header("bytes=100-105", 100), None);
        assert_eq!(parse_range_header("bytes=20-10", 100), None);
        assert_eq!(parse_range_header("bytes=-0", 100), None);
        assert_eq!(parse_range_header("bytes=0-1", 0), None);
    }

    #[test]
    fn serves_full_and_range_pdf_and_rejects_bad_token() {
        let dir = tempfile::tempdir().unwrap();
        let pdf_path = dir.path().join("sample.pdf");
        let pdf_bytes = b"%PDF-1.4\n0123456789ABCDEF".to_vec();
        std::fs::write(&pdf_path, &pdf_bytes).unwrap();

        let target_id = uuid::Uuid::new_v4().to_string();
        let expected_id = target_id.clone();
        let lookup_path = pdf_path.clone();

        let state = ResourcePreviewServerState::new();
        let port = state
            .start(Arc::new(move |id| {
                if id == expected_id {
                    Ok((lookup_path.clone(), "application/pdf".to_string()))
                } else {
                    Err(AppError::ResourceNotFound(id.to_string()))
                }
            }))
            .unwrap();

        let url = state.url_for_resource(&target_id).unwrap();
        let path_with_query = url
            .strip_prefix(&format!("http://127.0.0.1:{port}"))
            .unwrap()
            .to_string();

        // 1. 全量 GET 200
        let mut stream = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        write!(
            stream,
            "GET {path_with_query} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).unwrap();
        let raw_text = String::from_utf8_lossy(&raw);
        assert!(raw_text.starts_with("HTTP/1.1 200"));
        assert!(raw_text.contains("application/pdf"));
        assert!(raw_text.contains("Accept-Ranges: bytes"));
        assert!(raw_text.ends_with("%PDF-1.4\n0123456789ABCDEF"));

        // 2. Range GET 206
        let mut stream_range = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        write!(
            stream_range,
            "GET {path_with_query} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-7\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut raw_range = Vec::new();
        stream_range.read_to_end(&mut raw_range).unwrap();
        let range_text = String::from_utf8_lossy(&raw_range);
        assert!(range_text.starts_with("HTTP/1.1 206"));
        assert!(range_text.contains("Content-Range: bytes 0-7/25"));
        assert!(range_text.ends_with("%PDF-1.4"));

        // 3. 错误 token → 403
        let mut stream_forbidden = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        write!(
            stream_forbidden,
            "GET /resources/{target_id}?token=bad HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut raw_forbidden = String::new();
        stream_forbidden.read_to_string(&mut raw_forbidden).unwrap();
        assert!(raw_forbidden.starts_with("HTTP/1.1 403"));

        // 4. HEAD → 200 + Content-Length
        let mut stream_head = TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
        write!(
            stream_head,
            "HEAD {path_with_query} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut raw_head = String::new();
        stream_head.read_to_string(&mut raw_head).unwrap();
        assert!(raw_head.starts_with("HTTP/1.1 200"));
        assert!(raw_head.contains("Content-Length: 25") || raw_head.contains("content-length: 25"));

        state.stop();
    }
}
