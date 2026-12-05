//! PicGo Server HTTP 客户端（design.md §3.1）。
//!
//! - 上传：`POST {server_url}/upload`，multipart `files` 文件字段，
//!   响应 `{success, result: [url], message?}`；`success:false` 透传 message，
//!   连接失败/超时/非 JSON 归一为可读错误（含「请确认 PicGo 已运行并在设置中
//!   开启 Server」提示）；
//! - 测试连接：POST /heartbeat，不触发剪贴板上传；
//! - 图片 MIME 根据扩展名确定（未知按 image/png 兜底）。

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::Connection;
use serde::Deserialize;

use crate::error::{AppError, AppResult};
use crate::resources::model::{ResourceCategory, ResourceItem};
use crate::resources::service;

/// 上传/测试超时（PRD D1：30 秒）。
pub const UPLOAD_TIMEOUT: Duration = Duration::from_secs(30);

/// 连接类错误统一携带的自查提示（前端设置页据此引导用户）。
const SERVER_HINT: &str = "请确认 PicGo 已运行并在设置中开启 Server";

/// PicGo `/upload` 响应（宽松反序列化：字段缺失按默认值处理）。
#[derive(Debug, Deserialize)]
struct PicgoResponse {
    #[serde(default)]
    success: bool,
    #[serde(default)]
    result: Option<Vec<String>>,
    #[serde(default)]
    message: Option<String>,
}

/// 扩展名 → data URI MIME；未知扩展按 image/png 兜底由 PicGo 侧识别。
pub fn mime_for_extension(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => "image/png",
    }
}

/// 组装上传端点：去掉地址尾部 `/` 后拼接 `/upload`。
fn upload_url(server_url: &str) -> String {
    format!("{}/upload", server_url.trim().trim_end_matches('/'))
}

/// POST multipart `{server_url}/upload` 并解析为 PicGo 响应。
/// 连接失败/超时 → 可读错误（含自查提示）；响应体非 JSON → 同样归一报错。
async fn post_upload(
    server_url: &str,
    extension: &str,
    bytes: Vec<u8>,
    timeout: Duration,
) -> AppResult<PicgoResponse> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(Duration::from_secs(10))
        .build()
        .map_err(|err| AppError::Picgo(format!("初始化 HTTP 客户端失败: {err}")))?;
    let url = upload_url(server_url);
    let ext = if !extension.is_empty()
        && extension.len() <= 10
        && extension.chars().all(|c| c.is_ascii_alphanumeric())
    {
        extension
    } else {
        "png"
    };
    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name(format!("image.{ext}"))
        .mime_str(mime_for_extension(ext))
        .map_err(|err| AppError::Picgo(format!("构造上传文件失败: {err}")))?;
    let response = client
        .post(&url)
        .multipart(reqwest::multipart::Form::new().part("files", part))
        .send()
        .await
        .map_err(|err| {
            let reason = if err.is_timeout() {
                "请求超时".to_string()
            } else {
                format!("{err}")
            };
            AppError::Picgo(format!("连接 PicGo（{url}）失败：{reason}；{SERVER_HINT}"))
        })?;
    let text = response
        .text()
        .await
        .map_err(|err| AppError::Picgo(format!("读取 PicGo 响应失败: {err}；{SERVER_HINT}")))?;
    serde_json::from_str::<PicgoResponse>(&text)
        .map_err(|err| AppError::Picgo(format!("PicGo 响应不是合法 JSON（{err}）；{SERVER_HINT}")))
}

/// 上传图片文件内容，成功返回云端 URL。
pub async fn upload_image(server_url: &str, extension: &str, bytes: Vec<u8>) -> AppResult<String> {
    upload_image_with_timeout(server_url, extension, bytes, UPLOAD_TIMEOUT).await
}

/// 带显式超时的上传，单测可注入短超时。
pub async fn upload_image_with_timeout(
    server_url: &str,
    extension: &str,
    bytes: Vec<u8>,
    timeout: Duration,
) -> AppResult<String> {
    let response = post_upload(server_url, extension, bytes, timeout).await?;
    if !response.success {
        return Err(AppError::Picgo(format!(
            "PicGo 上传失败: {}；请查看 PicGo 日志获取详细原因",
            response
                .message
                .filter(|m| !m.trim().is_empty())
                .unwrap_or_else(|| "未返回原因".to_string())
        )));
    }
    response
        .result
        .and_then(|urls| urls.into_iter().next())
        .map(|url| url.trim().to_string())
        .filter(|url| !url.is_empty())
        .ok_or_else(|| AppError::Picgo("PicGo 返回成功但结果列表为空".to_string()))
}

/// 使用心跳探测服务，不触发上传。
pub async fn test_connection(server_url: &str) -> AppResult<String> {
    let url = format!("{}/heartbeat", server_url.trim().trim_end_matches('/'));
    let response = reqwest::Client::builder()
        .timeout(UPLOAD_TIMEOUT)
        .build()
        .map_err(|err| AppError::Picgo(format!("初始化 HTTP 客户端失败: {err}")))?
        .post(&url)
        .send()
        .await
        .map_err(|err| AppError::Picgo(format!("连接 PicGo（{url}）失败：{err}；{SERVER_HINT}")))?;
    let heartbeat: serde_json::Value = response
        .json()
        .await
        .map_err(|err| AppError::Picgo(format!("PicGo 心跳响应无效：{err}；{SERVER_HINT}")))?;
    if heartbeat.get("success").and_then(|v| v.as_bool()) == Some(true)
        && heartbeat.get("result").and_then(|v| v.as_str()) == Some("alive")
    {
        Ok("PicGo 服务可达".to_string())
    } else {
        Err(AppError::Picgo(
            "服务未返回有效的 PicGo 心跳响应".to_string(),
        ))
    }
}

/// 校验资源存在且为图片（category=image 或 mime image/*），返回条目与文件路径。
/// `upload_picgo_image` 命令与单测共用的前置校验（缺失 → ResourceNotFound，
/// 非图片 → InvalidInput）。
pub fn resolve_image_resource(
    conn: &Connection,
    resources_dir: &Path,
    resource_id: &str,
) -> AppResult<(ResourceItem, PathBuf)> {
    let (item, path) = service::read_resource_with_path(conn, resources_dir, resource_id)?;
    if item.category != ResourceCategory::Image && !item.mime_type.starts_with("image/") {
        return Err(AppError::InvalidInput(format!(
            "「{}」不是图片资源，仅支持上传图片分类的资源",
            item.name
        )));
    }
    Ok((item, path))
}

// ---------------------------------------------------------------------------
// 测试：tiny_http 假服务断言请求体/响应解析全分支 + 图片资源校验分支
// （async 函数经 `tauri::async_runtime::block_on` 执行，避免为测试新增 tokio 依赖）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resources::model::AddResourceInput;
    use crate::storage::db;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    /// tiny_http 假 PicGo：绑定 127.0.0.1:0 随机端口，服务一个请求后退出，
    /// 记录收到的请求体供断言。`responder` 决定响应状态码与响应体。
    struct FakePicgo {
        server: Arc<tiny_http::Server>,
        port: u16,
        requests: Arc<Mutex<Vec<String>>>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl FakePicgo {
        fn spawn(responder: impl FnOnce() -> (u16, String) + Send + 'static) -> Self {
            let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
            let port = server
                .server_addr()
                .to_ip()
                .map(|addr| addr.port())
                .unwrap_or(0);
            let requests = Arc::new(Mutex::new(Vec::new()));
            let requests_in_thread = Arc::clone(&requests);
            let thread_server = Arc::clone(&server);
            let thread = std::thread::spawn(move || {
                // recv() 返回 Result：unblock/服务关闭后的 Err 与请求路径分离（Drop 回收线程）
                if let Ok(mut request) = thread_server.recv() {
                    let mut body = String::new();
                    let _ = request.as_reader().read_to_string(&mut body);
                    requests_in_thread.lock().unwrap().push(body);
                    let (status, text) = responder();
                    let header = tiny_http::Header::from_bytes(
                        &b"Content-Type"[..],
                        &b"application/json"[..],
                    )
                    .unwrap();
                    let response = tiny_http::Response::from_string(text).with_status_code(status);
                    let _ = request.respond(response.with_header(header));
                }
            });
            Self {
                server,
                port,
                requests,
                thread: Some(thread),
            }
        }

        fn url(&self) -> String {
            format!("http://127.0.0.1:{}", self.port)
        }

        fn first_body(&self) -> String {
            self.requests.lock().unwrap().first().cloned().unwrap()
        }
    }

    impl Drop for FakePicgo {
        fn drop(&mut self) {
            // unblock 唤醒阻塞中的 recv（未收到请求的用例也能退出），再回收线程
            self.server.unblock();
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    /// async 客户端函数的测试执行入口（tauri 惰性全局 tokio 运行时）。
    fn block_on<F: std::future::Future>(fut: F) -> F::Output {
        tauri::async_runtime::block_on(fut)
    }

    fn success_body(url: &str) -> String {
        format!(r#"{{"success":true,"result":["{url}"]}}"#)
    }

    fn sample_image() -> Vec<u8> {
        b"example-image-bytes".to_vec()
    }

    /// 占住一个端口再释放，得到一个必然无人监听的端口（不可达用例）。
    fn closed_local_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        port
    }

    #[test]
    fn upload_parses_success_and_sends_file_form() {
        let fake = FakePicgo::spawn(|| (200, success_body("https://cdn.example.com/a.png")));
        let url = block_on(upload_image(&fake.url(), "png", sample_image())).unwrap();
        assert_eq!(url, "https://cdn.example.com/a.png");
        let body = fake.first_body();
        assert!(body.contains("name=\"files\""), "{body}");
        assert!(body.contains("filename=\"image.png\""), "{body}");
        assert!(body.contains("example-image-bytes"), "{body}");
        assert!(!body.contains("data:image"), "{body}");
    }

    #[test]
    fn upload_passthroughs_failure_message() {
        let fake = FakePicgo::spawn(|| {
            (
                200,
                r#"{"success":false,"message":"没有找到配置的图床"}"#.to_string(),
            )
        });
        let err = block_on(upload_image(&fake.url(), "png", sample_image())).unwrap_err();
        assert!(err.to_string().contains("没有找到配置的图床"), "{err}");
    }

    #[test]
    fn upload_rejects_empty_result_array() {
        let fake = FakePicgo::spawn(|| (200, r#"{"success":true,"result":[]}"#.to_string()));
        let err = block_on(upload_image(&fake.url(), "png", sample_image())).unwrap_err();
        assert!(err.to_string().contains("结果列表为空"), "{err}");
    }

    #[test]
    fn upload_rejects_non_json_response_with_hint() {
        let fake = FakePicgo::spawn(|| (200, "<html>not json</html>".to_string()));
        let err = block_on(upload_image(&fake.url(), "png", sample_image())).unwrap_err();
        let text = err.to_string();
        assert!(text.contains("不是合法 JSON"), "{text}");
        assert!(text.contains(SERVER_HINT), "{text}");
    }

    #[test]
    fn upload_reports_unreachable_with_hint() {
        let port = closed_local_port();
        let err = block_on(upload_image(
            &format!("http://127.0.0.1:{port}"),
            "png",
            sample_image(),
        ))
        .unwrap_err();
        let text = err.to_string();
        assert!(text.contains("连接 PicGo"), "{text}");
        assert!(text.contains(SERVER_HINT), "{text}");
    }

    #[test]
    fn upload_times_out_with_normalized_error() {
        // 服务端延迟应答（1s），客户端 200ms 超时 → 归一超时错误
        let fake = FakePicgo::spawn(|| {
            std::thread::sleep(Duration::from_millis(1000));
            (200, success_body("https://cdn.example.com/late.png"))
        });
        let err = block_on(upload_image_with_timeout(
            &fake.url(),
            "png",
            sample_image(),
            Duration::from_millis(200),
        ))
        .unwrap_err();
        let text = err.to_string();
        assert!(text.contains("超时"), "{text}");
        assert!(text.contains(SERVER_HINT), "{text}");
    }

    #[test]
    fn test_connection_reachable_returns_message() {
        let fake = FakePicgo::spawn(|| (200, r#"{"success":true,"result":"alive"}"#.to_string()));
        let message = block_on(test_connection(&fake.url())).unwrap();
        assert_eq!(message, "PicGo 服务可达");
        assert_eq!(fake.first_body(), "");
    }

    #[test]
    fn test_connection_rejects_unrelated_json() {
        let fake = FakePicgo::spawn(|| (200, r#"{"success":true,"result":[]}"#.to_string()));
        let err = block_on(test_connection(&fake.url())).unwrap_err();
        assert!(err.to_string().contains("心跳响应"), "{err}");
    }

    #[test]
    fn test_connection_unreachable_errors_with_hint() {
        let port = closed_local_port();
        let err = block_on(test_connection(&format!("http://127.0.0.1:{port}"))).unwrap_err();
        assert!(err.to_string().contains(SERVER_HINT), "{err}");
    }

    #[test]
    fn mime_mapping() {
        assert_eq!(mime_for_extension("png"), "image/png");
        assert_eq!(mime_for_extension("jpg"), "image/jpeg");
        assert_eq!(mime_for_extension("JPEG"), "image/jpeg");
        assert_eq!(mime_for_extension("gif"), "image/gif");
        assert_eq!(mime_for_extension("webp"), "image/webp");
        assert_eq!(mime_for_extension("svg"), "image/svg+xml");
        // 未知扩展按 png 兜底
        assert_eq!(mime_for_extension("avif"), "image/png");
        assert_eq!(mime_for_extension(""), "image/png");
    }

    // ---- resolve_image_resource：资源校验分支（tempdir + 真实迁移库）----

    struct TestEnv {
        _dir: tempfile::TempDir,
        conn: Connection,
        resources_dir: PathBuf,
    }

    fn setup() -> TestEnv {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_connection(&dir.path().join("qynote.db")).unwrap();
        db::run_migrations(&conn).unwrap();
        let resources_dir = dir.path().join("resources");
        std::fs::create_dir_all(&resources_dir).unwrap();
        TestEnv {
            _dir: dir,
            conn,
            resources_dir,
        }
    }

    #[test]
    fn resolve_image_resource_validates_existence_and_category() {
        let mut env = setup();
        let img = service::add_resource(
            &mut env.conn,
            &env.resources_dir,
            AddResourceInput {
                name: "cover.png".to_string(),
                mime_type: Some("image/png".to_string()),
                description: None,
                tags: vec![],
                data_base64: service::encode_base64(&[0x89, 0x50, 0x4E, 0x47]),
            },
        )
        .unwrap();
        let txt = service::add_resource(
            &mut env.conn,
            &env.resources_dir,
            AddResourceInput {
                name: "notes.txt".to_string(),
                mime_type: None,
                description: None,
                tags: vec![],
                data_base64: service::encode_base64(b"plain text"),
            },
        )
        .unwrap();

        // 图片资源 → 返回条目与真实路径
        let (item, path) = resolve_image_resource(&env.conn, &env.resources_dir, &img.id).unwrap();
        assert_eq!(item.id, img.id);
        assert_eq!(item.category, ResourceCategory::Image);
        assert_eq!(path, env.resources_dir.join(format!("{}.png", img.id)));

        // 非图片资源 → InvalidInput
        let err = resolve_image_resource(&env.conn, &env.resources_dir, &txt.id).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)), "{err}");

        // 不存在的资源（合法 UUID）→ ResourceNotFound
        let missing = uuid::Uuid::new_v4().to_string();
        let err = resolve_image_resource(&env.conn, &env.resources_dir, &missing).unwrap_err();
        assert!(matches!(err, AppError::ResourceNotFound(_)), "{err}");
    }
}
