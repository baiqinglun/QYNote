//! 最小 S3 兼容客户端（PRD D7）：手写 SigV4 签名 + reqwest，
//! 仅实现 ListObjectsV2 / GetObject / PutObject / DeleteObject，不引入 aws-sdk。
//!
//! 签名要点：
//! - payload 一律 `UNSIGNED-PAYLOAD`（x-amz-content-sha256 头传字面量，简化流式 PUT/GET）；
//! - 只签名 `host;x-amz-content-sha256;x-amz-date` 三个头；
//! - OSS 区域地址使用桶名子域名和对应地域签名，通用 S3 地址沿用路径式寻址。
//!
//! 签名构造拆为纯函数（`CanonicalRequest` / `string_to_sign` / `derive_signing_key` /
//! `signature`），单测用 AWS 官方文档「Example: GET Object」测试向量逐段比对。

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use hmac::{Hmac, Mac};
use reqwest::{Client, Method, StatusCode};
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};

/// 单请求总超时。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// 失败重试次数（首次之外再试 2 次，指数退避）。
const MAX_RETRIES: u32 = 2;
/// 退避基数：第 n 次重试等待 300ms × 2^n。
const RETRY_BACKOFF_BASE_MS: u64 = 300;

// ---------------------------------------------------------------------------
// SigV4 纯函数
// ---------------------------------------------------------------------------

type HmacSha256 = Hmac<Sha256>;

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC 接受任意长度 key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// 派生签名密钥：HMAC 链 AWS4<secret> → date → region → service → "aws4_request"。
pub(crate) fn derive_signing_key(
    secret: &str,
    date_stamp: &str,
    region: &str,
    service: &str,
) -> [u8; 32] {
    let mut key = hmac_sha256(format!("AWS4{secret}").as_bytes(), date_stamp.as_bytes());
    key = hmac_sha256(&key, region.as_bytes());
    key = hmac_sha256(&key, service.as_bytes());
    key = hmac_sha256(&key, b"aws4_request");
    let mut out = [0u8; 32];
    out.copy_from_slice(&key);
    out
}

fn sha256_hex_bytes(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    format!("{:x}", hasher.finalize())
}

/// credential scope：`<date>/<region>/<service>/aws4_request`。
pub(crate) fn credential_scope(date_stamp: &str, region: &str, service: &str) -> String {
    format!("{date_stamp}/{region}/{service}/aws4_request")
}

/// string to sign：算法行 + 时间行 + scope 行 + 规范请求哈希行。
pub(crate) fn string_to_sign(amz_date: &str, scope: &str, canonical_hash: &str) -> String {
    format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{canonical_hash}")
}

/// 对 string to sign 求 HMAC-SHA256，返回十六进制签名。
pub(crate) fn signature(derived_key: &[u8; 32], string_to_sign: &str) -> String {
    hmac_sha256(derived_key, string_to_sign.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// AWS URI 编码：保留 `A-Za-z0-9-._~`；`encode_slash=false` 时 `/` 不编码
/// （S3 对象键路径分隔符保留原样）。
pub(crate) fn uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char);
            }
            b'/' if !encode_slash => out.push('/'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// 规范请求：方法行、URI 行、查询行、规范化头、签名头清单、payload 哈希行。
#[derive(Debug, Clone)]
pub(crate) struct CanonicalRequest {
    pub method: String,
    /// 已 URI 编码的路径（以 `/` 开头）。
    pub uri_path: String,
    /// 已排序、编码的规范查询串（无参数时为空串）。
    pub query: String,
    /// 头部（名称小写），输出时按名称排序。
    pub headers: Vec<(String, String)>,
    /// payload 哈希（hex 或字面量 `UNSIGNED-PAYLOAD`）。
    pub payload_hash: String,
}

impl CanonicalRequest {
    pub fn canonical_string(&self) -> String {
        let mut headers = self.headers.clone();
        headers.sort_by(|a, b| a.0.cmp(&b.0));
        let header_lines: String = headers
            .iter()
            .map(|(k, v)| format!("{k}:{}\n", v.trim()))
            .collect();
        let signed = headers
            .iter()
            .map(|(k, _)| k.as_str())
            .collect::<Vec<_>>()
            .join(";");
        format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            self.method, self.uri_path, self.query, header_lines, signed, self.payload_hash
        )
    }

    pub fn signed_headers(&self) -> String {
        let mut names: Vec<&str> = self.headers.iter().map(|(k, _)| k.as_str()).collect();
        names.sort_unstable();
        names.join(";")
    }

    pub fn hashed(&self) -> String {
        sha256_hex_bytes(self.canonical_string().as_bytes())
    }

    /// 组装 Authorization 头。
    pub fn authorization_header(
        &self,
        access_key_id: &str,
        derived_key: &[u8; 32],
        scope: &str,
        amz_date: &str,
    ) -> String {
        let hash = self.hashed();
        let sts = string_to_sign(amz_date, scope, &hash);
        let sig = signature(derived_key, &sts);
        format!(
            "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
            access_key_id,
            scope,
            self.signed_headers(),
            sig
        )
    }
}

/// 构造规范查询串：参数按名称排序（同名按值），键值各自 URI 编码。
pub(crate) fn canonical_query(params: &mut [(String, String)]) -> String {
    params.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    params
        .iter()
        .map(|(k, v)| format!("{}={}", uri_encode(k, true), uri_encode(v, true)))
        .collect::<Vec<_>>()
        .join("&")
}

// ---------------------------------------------------------------------------
// S3Ops trait（engine 可注入假实现跑全流程单测）
// ---------------------------------------------------------------------------

/// 异步操作的 boxed future（保持 trait 对象安全与 Send 边界）。
pub type S3Future<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// S3 操作抽象：`S3Client` 为真实现，单测注入内存 HashMap 假实现。
pub trait S3Ops: Send + Sync {
    /// ListObjectsV2 分页列出全部对象键。
    fn list_objects<'a>(&'a self, prefix: &'a str) -> S3Future<'a, AppResult<Vec<String>>>;
    /// GetObject；对象不存在返回 `Ok(None)`（404 归一化，供远端 manifest 缺省判断）。
    fn get_object<'a>(&'a self, key: &'a str) -> S3Future<'a, AppResult<Option<Vec<u8>>>>;
    /// PutObject（整体字节）。
    fn put_object<'a>(&'a self, key: &'a str, bytes: &'a [u8]) -> S3Future<'a, AppResult<()>>;
    /// DeleteObject；对象本就不存在视为成功（幂等）。
    fn delete_object<'a>(&'a self, key: &'a str) -> S3Future<'a, AppResult<()>>;
}

// ---------------------------------------------------------------------------
// S3Client
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct S3Client {
    http: Client,
    endpoint: String,
    bucket_path: String,
    access_key_id: String,
    access_key_secret: String,
    /// SigV4 credential scope 中的 region 字符串。
    region: String,
    host_header: String,
}

impl S3Client {
    pub fn new(
        endpoint: &str,
        bucket: &str,
        access_key_id: &str,
        access_key_secret: &str,
    ) -> AppResult<Self> {
        let http = Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|err| AppError::Storage(format!("初始化 S3 HTTP 客户端失败: {err}")))?;
        let normalized = super::config::normalize_endpoint(endpoint);
        let endpoint = normalized.trim_end_matches('/');
        let bucket = bucket.trim();
        let authority = endpoint_authority(endpoint)?;
        let regional_host = authority
            .strip_prefix(&format!("{bucket}."))
            .unwrap_or(&authority);
        let (endpoint, host_header, bucket_path, region) =
            if let Some(region) = super::config::oss_region(regional_host) {
                let (scheme, host) = endpoint
                    .split_once("://")
                    .ok_or_else(|| AppError::InvalidInput("OSS 服务地址缺少协议".to_string()))?;
                if host != authority {
                    return Err(AppError::InvalidInput(
                        "OSS 服务地址只需填写域名，桶名和路径前缀请单独填写".to_string(),
                    ));
                }
                let regional_host = regional_host.strip_prefix("s3.").unwrap_or(regional_host);
                let host = format!("{bucket}.s3.{regional_host}");
                (
                    format!("{scheme}://{host}"),
                    host,
                    String::new(),
                    region.to_string(),
                )
            } else {
                (
                    endpoint.to_string(),
                    authority,
                    format!("/{bucket}"),
                    "us-east-1".to_string(),
                )
            };

        Ok(Self {
            http,
            endpoint,
            bucket_path,
            access_key_id: access_key_id.trim().to_string(),
            access_key_secret: access_key_secret.trim().to_string(),
            region,
            host_header,
        })
    }

    fn object_path(&self, key: &str) -> String {
        format!("{}/{}", self.bucket_path, uri_encode(key, false))
    }

    fn list_path(&self) -> &str {
        if self.bucket_path.is_empty() {
            "/"
        } else {
            &self.bucket_path
        }
    }

    /// 组装签名请求（host / x-amz-content-sha256 / x-amz-date 三头签名，
    /// 每次调用取当前时间重签，重试时时间戳自动刷新）。
    fn signed_builder(
        &self,
        method: Method,
        uri_path: &str,
        query: &str,
        url: String,
    ) -> reqwest::RequestBuilder {
        let now = chrono::Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let scope = credential_scope(&date_stamp, &self.region, "s3");
        let canonical = CanonicalRequest {
            method: method.as_str().to_string(),
            uri_path: uri_path.to_string(),
            query: query.to_string(),
            headers: vec![
                ("host".to_string(), self.host_header.clone()),
                (
                    "x-amz-content-sha256".to_string(),
                    "UNSIGNED-PAYLOAD".to_string(),
                ),
                ("x-amz-date".to_string(), amz_date.clone()),
            ],
            payload_hash: "UNSIGNED-PAYLOAD".to_string(),
        };
        let derived = derive_signing_key(&self.access_key_secret, &date_stamp, &self.region, "s3");
        let authorization =
            canonical.authorization_header(&self.access_key_id, &derived, &scope, &amz_date);
        self.http
            .request(method, url)
            .header("x-amz-date", amz_date)
            .header("x-amz-content-sha256", "UNSIGNED-PAYLOAD")
            .header("Authorization", authorization)
    }

    /// 发送请求：网络错误或 5xx/429 时重试至多 2 次（指数退避）。
    async fn send_with_retry(
        &self,
        build: impl Fn() -> reqwest::RequestBuilder,
        op: &str,
    ) -> AppResult<reqwest::Response> {
        let mut last_err: Option<String> = None;
        for attempt in 0..=MAX_RETRIES {
            match build().send().await {
                Ok(response) => {
                    let status = response.status();
                    let retryable =
                        status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error();
                    if !retryable {
                        return Ok(response);
                    }
                    let body = response.text().await.unwrap_or_default();
                    last_err = Some(format_s3_error(op, status.as_u16(), &body));
                }
                Err(err) => {
                    last_err = Some(format!("{op} 网络错误: {err}"));
                }
            }
            if attempt < MAX_RETRIES {
                backoff_sleep(attempt).await;
            }
        }
        Err(AppError::Storage(
            last_err.unwrap_or_else(|| format!("{op} 请求失败")),
        ))
    }

    async fn list_objects_inner(&self, prefix: &str) -> AppResult<Vec<String>> {
        let mut keys = Vec::new();
        let mut continuation: Option<String> = None;
        loop {
            let mut params: Vec<(String, String)> = vec![
                ("list-type".to_string(), "2".to_string()),
                ("prefix".to_string(), prefix.to_string()),
            ];
            if let Some(token) = continuation.as_deref() {
                params.push(("continuation-token".to_string(), token.to_string()));
            }
            let query = canonical_query(&mut params);
            let uri_path = self.list_path();
            let url = format!("{}{uri_path}?{query}", self.endpoint);
            let this = self.clone();
            let url_for_retry = url.clone();
            let response = self
                .send_with_retry(
                    || {
                        let inner = this.clone();
                        inner.signed_builder(Method::GET, uri_path, &query, url_for_retry.clone())
                    },
                    "ListObjectsV2",
                )
                .await?;
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            if !status.is_success() {
                return Err(AppError::Storage(format_s3_error(
                    "ListObjectsV2",
                    status.as_u16(),
                    &body,
                )));
            }
            let (mut page_keys, truncated, next_token) = parse_list_xml(&body);
            keys.append(&mut page_keys);
            if truncated {
                match next_token {
                    Some(token) => continuation = Some(token),
                    None => {
                        return Err(AppError::Storage(
                            "ListObjectsV2 响应标记截断但缺少 NextContinuationToken".to_string(),
                        ))
                    }
                }
            } else {
                return Ok(keys);
            }
        }
    }

    async fn get_object_inner(&self, key: &str) -> AppResult<Option<Vec<u8>>> {
        let uri_path = self.object_path(key);
        let url = format!("{}{uri_path}", self.endpoint);
        let response = self
            .send_with_retry(
                || {
                    let inner = self.clone();
                    let path = uri_path.clone();
                    let target = url.clone();
                    inner.signed_builder(Method::GET, &path, "", target)
                },
                "GetObject",
            )
            .await?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(AppError::Storage(format_s3_error(
                "GetObject",
                status.as_u16(),
                &body,
            )));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|err| AppError::Storage(format!("GetObject 读取响应失败: {err}")))?;
        Ok(Some(bytes.to_vec()))
    }

    fn put_request(&self, path: &str, url: String, body: Vec<u8>) -> reqwest::RequestBuilder {
        self.signed_builder(Method::PUT, path, "", url)
            .header(reqwest::header::CONTENT_LENGTH, body.len().to_string())
            .body(body)
    }

    async fn put_object_inner(&self, key: &str, bytes: &[u8]) -> AppResult<()> {
        let uri_path = self.object_path(key);
        let url = format!("{}{uri_path}", self.endpoint);
        let payload = bytes.to_vec();
        let response = self
            .send_with_retry(
                || self.put_request(&uri_path, url.clone(), payload.clone()),
                "PutObject",
            )
            .await?;
        let status = response.status();
        if !status.is_success() {
            let body = response.text().await.unwrap_or_default();
            return Err(AppError::Storage(format_s3_error(
                "PutObject",
                status.as_u16(),
                &body,
            )));
        }
        Ok(())
    }

    async fn delete_object_inner(&self, key: &str) -> AppResult<()> {
        let uri_path = self.object_path(key);
        let url = format!("{}{uri_path}", self.endpoint);
        let response = self
            .send_with_retry(
                || {
                    let inner = self.clone();
                    let path = uri_path.clone();
                    let target = url.clone();
                    inner.signed_builder(Method::DELETE, &path, "", target)
                },
                "DeleteObject",
            )
            .await?;
        let status = response.status();
        if status == StatusCode::NOT_FOUND || status.is_success() {
            return Ok(());
        }
        let body = response.text().await.unwrap_or_default();
        Err(AppError::Storage(format_s3_error(
            "DeleteObject",
            status.as_u16(),
            &body,
        )))
    }
}

impl S3Ops for S3Client {
    fn list_objects<'a>(&'a self, prefix: &'a str) -> S3Future<'a, AppResult<Vec<String>>> {
        Box::pin(self.list_objects_inner(prefix))
    }

    fn get_object<'a>(&'a self, key: &'a str) -> S3Future<'a, AppResult<Option<Vec<u8>>>> {
        Box::pin(self.get_object_inner(key))
    }

    fn put_object<'a>(&'a self, key: &'a str, bytes: &'a [u8]) -> S3Future<'a, AppResult<()>> {
        Box::pin(self.put_object_inner(key, bytes))
    }

    fn delete_object<'a>(&'a self, key: &'a str) -> S3Future<'a, AppResult<()>> {
        Box::pin(self.delete_object_inner(key))
    }
}

/// 指数退避：300ms × 2^attempt（阻塞线程睡眠，避免为此引入 tokio 直接依赖）。
async fn backoff_sleep(attempt: u32) {
    let ms = RETRY_BACKOFF_BASE_MS * (1u64 << attempt);
    let _ = tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(Duration::from_millis(ms.min(5_000)));
    })
    .await;
}

/// 从 endpoint 提取 Host 头（含可选端口）。
fn endpoint_authority(endpoint: &str) -> AppResult<String> {
    let trimmed = endpoint.trim().trim_end_matches('/');
    let rest = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .ok_or_else(|| {
            AppError::InvalidInput("服务地址必须以 https:// 或 http:// 开头".to_string())
        })?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() {
        return Err(AppError::InvalidInput("服务地址缺少主机名".to_string()));
    }
    Ok(authority.to_string())
}

/// 错误消息：状态码 + 响应片段（截断 300 字符）。
fn format_s3_error(op: &str, status: u16, body: &str) -> String {
    let snippet: String = body.trim().chars().take(300).collect();
    if snippet.is_empty() {
        format!("{op} 失败: HTTP {status}")
    } else {
        format!("{op} 失败: HTTP {status}: {snippet}")
    }
}

// ---------------------------------------------------------------------------
// ListObjectsV2 XML 最小解析（不引入 XML 依赖）
// ---------------------------------------------------------------------------

/// 解析 ListBucketResult XML：返回（本页对象键，是否截断，续传 token）。
fn parse_list_xml(xml: &str) -> (Vec<String>, bool, Option<String>) {
    let mut keys = Vec::new();
    for block in extract_blocks(xml, "Contents") {
        if let Some(key) = extract_first(&block, "Key") {
            keys.push(xml_unescape(&key));
        }
    }
    let truncated = extract_first(xml, "IsTruncated")
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let next = extract_first(xml, "NextContinuationToken").map(|v| xml_unescape(v.trim()));
    (keys, truncated, next)
}

/// 提取所有 `<tag>…</tag>` 块的内文（不处理嵌套同名标签）。
fn extract_blocks(xml: &str, tag: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = xml;
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    while let Some(start) = rest.find(&open) {
        let after = &rest[start + open.len()..];
        match after.find(&close) {
            Some(end) => {
                out.push(after[..end].to_string());
                rest = &after[end + close.len()..];
            }
            None => break,
        }
    }
    out
}

/// 提取第一个 `<tag>…</tag>` 的内文。
fn extract_first(xml: &str, tag: &str) -> Option<String> {
    extract_blocks(xml, tag).into_iter().next()
}

/// 解析单个 XML 实体：五个预定义实体与数字字符引用（十进制/十六进制）。
/// `tail` 以 `&` 开头；返回（替换文本，消费字节数）。
fn parse_entity(tail: &str) -> Option<(String, usize)> {
    const NAMED: [(&str, &str); 5] = [
        ("&amp;", "&"),
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&quot;", "\""),
        ("&apos;", "'"),
    ];
    for (pattern, replacement) in NAMED {
        if tail.starts_with(pattern) {
            return Some((replacement.to_string(), pattern.len()));
        }
    }
    if let Some(hex_part) = tail
        .strip_prefix("&#x")
        .or_else(|| tail.strip_prefix("&#X"))
    {
        let end = hex_part.find(';')?;
        if end == 0 {
            return None;
        }
        let ch = u32::from_str_radix(&hex_part[..end], 16)
            .ok()
            .and_then(char::from_u32)?;
        return Some((ch.to_string(), 3 + end + 1));
    }
    let dec_part = tail.strip_prefix("&#")?;
    let end = dec_part.find(';')?;
    if end == 0 {
        return None;
    }
    let ch = dec_part[..end]
        .parse::<u32>()
        .ok()
        .and_then(char::from_u32)?;
    Some((ch.to_string(), 2 + end + 1))
}

/// XML 实体反转义（ListObjectsV2 键的反向处理；无法识别的实体原样保留）。
fn xml_unescape(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        match parse_entity(&rest[pos..]) {
            Some((replacement, consumed)) => {
                out.push_str(&replacement);
                rest = &rest[pos + consumed..];
            }
            None => {
                out.push('&');
                rest = &rest[pos + 1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const AWS_SECRET: &str = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

    /// AWS 官方文档「Example: GET Object」（bucket=examplebucket，key=test.txt，
    /// 20130524T000000Z，us-east-1）测试向量：逐段比对规范请求、哈希、
    /// string to sign、派生密钥与最终签名。
    #[test]
    fn oss_requests_use_bucket_host_root_path_and_regional_signature() {
        for address in [
            "oss-cn-beijing.aliyuncs.com",
            "https://oss-cn-beijing.aliyuncs.com",
            "https://s3.oss-cn-beijing.aliyuncs.com",
            "https://notes.s3.oss-cn-beijing.aliyuncs.com/",
        ] {
            let client = S3Client::new(address, "notes", "example", "secret").unwrap();
            assert_eq!(
                client.endpoint,
                "https://notes.s3.oss-cn-beijing.aliyuncs.com"
            );
            assert_eq!(client.host_header, "notes.s3.oss-cn-beijing.aliyuncs.com");
            assert_eq!(client.list_path(), "/");
            let object_path = client.object_path("sync/a b.md");
            assert_eq!(object_path, "/sync/a%20b.md");
            let request = client
                .signed_builder(
                    Method::GET,
                    &object_path,
                    "",
                    format!("{}{object_path}", client.endpoint),
                )
                .build()
                .unwrap();
            assert_eq!(request.url().path(), object_path);
            assert!(request.headers()["authorization"]
                .to_str()
                .unwrap()
                .contains("/cn-beijing/s3/aws4_request"));
        }
    }

    #[test]
    fn oss_put_sends_explicit_content_length_for_empty_and_nonempty_objects() {
        let client =
            S3Client::new("oss-cn-beijing.aliyuncs.com", "notes", "example", "secret").unwrap();
        let path = client.object_path("sync/note.md");
        let url = format!("{}{path}", client.endpoint);
        for bytes in [b"".as_slice(), "笔记".as_bytes()] {
            let request = client
                .put_request(&path, url.clone(), bytes.to_vec())
                .build()
                .unwrap();
            assert_eq!(
                request.headers()[reqwest::header::CONTENT_LENGTH]
                    .to_str()
                    .unwrap(),
                bytes.len().to_string()
            );
            assert_eq!(
                request.body().and_then(reqwest::Body::as_bytes),
                Some(bytes)
            );
        }
    }

    #[test]
    fn minio_requests_keep_bucket_in_path() {
        let client = S3Client::new("http://127.0.0.1:9000", "notes", "example", "secret").unwrap();
        assert_eq!(client.host_header, "127.0.0.1:9000");
        assert_eq!(client.list_path(), "/notes");
        assert_eq!(client.object_path("sync/a b.md"), "/notes/sync/a%20b.md");
        assert_eq!(client.region, "us-east-1");
    }

    #[test]
    fn sigv4_matches_aws_get_object_vector() {
        let payload_empty = sha256_hex_bytes(b"");
        assert_eq!(
            payload_empty,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );

        let canonical = CanonicalRequest {
            method: "GET".to_string(),
            uri_path: "/test.txt".to_string(),
            query: String::new(),
            headers: vec![
                (
                    "host".to_string(),
                    "examplebucket.s3.amazonaws.com".to_string(),
                ),
                ("range".to_string(), "bytes=0-9".to_string()),
                ("x-amz-content-sha256".to_string(), payload_empty.clone()),
                ("x-amz-date".to_string(), "20130524T000000Z".to_string()),
            ],
            payload_hash: payload_empty.clone(),
        };

        let expected_canonical = "GET\n\
            /test.txt\n\
            \n\
            host:examplebucket.s3.amazonaws.com\n\
            range:bytes=0-9\n\
            x-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n\
            x-amz-date:20130524T000000Z\n\
            \n\
            host;range;x-amz-content-sha256;x-amz-date\n\
            e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(canonical.canonical_string(), expected_canonical);
        assert_eq!(
            canonical.signed_headers(),
            "host;range;x-amz-content-sha256;x-amz-date"
        );
        // 文档给出的规范请求哈希
        assert_eq!(
            canonical.hashed(),
            "7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972"
        );

        let scope = credential_scope("20130524", "us-east-1", "s3");
        assert_eq!(scope, "20130524/us-east-1/s3/aws4_request");
        let sts = string_to_sign("20130524T000000Z", &scope, &canonical.hashed());
        let expected_sts = "AWS4-HMAC-SHA256\n\
            20130524T000000Z\n\
            20130524/us-east-1/s3/aws4_request\n\
            7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972";
        assert_eq!(sts, expected_sts);

        // 文档给出的派生签名密钥
        let derived = derive_signing_key(AWS_SECRET, "20130524", "us-east-1", "s3");
        assert_eq!(
            derived
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>(),
            "dbb893acc010964918f1fd433add87c70e8b0db6be30c1fbeafefa5ec6ba8378"
        );
        // 文档给出的最终签名
        assert_eq!(
            signature(&derived, &sts),
            "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );

        // Authorization 头整体拼接（与文档示例一致）
        let auth = canonical.authorization_header(
            "AKIAIOSFODNN7EXAMPLE",
            &derived,
            &scope,
            "20130524T000000Z",
        );
        assert_eq!(
            auth,
            "AWS4-HMAC-SHA256 \
             Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, \
             SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, \
             Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    /// AWS 通用 SigV4 测试套件的派生密钥向量（20120215/us-east-1/iam）。
    #[test]
    fn derived_signing_key_matches_aws_test_suite_vector() {
        let key = derive_signing_key(
            "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            "20120215",
            "us-east-1",
            "iam",
        );
        assert_eq!(
            key.iter().map(|b| format!("{b:02x}")).collect::<String>(),
            "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d"
        );
    }

    #[test]
    fn uri_encode_keeps_reserved_and_escapes_others() {
        assert_eq!(uri_encode("a-zA-Z0-9-._~", false), "a-zA-Z0-9-._~");
        assert_eq!(
            uri_encode("notes/中文.md", false),
            "notes/%E4%B8%AD%E6%96%87.md"
        );
        assert_eq!(uri_encode("a/b", true), "a%2Fb");
        assert_eq!(uri_encode("a b+c", false), "a%20b%2Bc");
    }

    #[test]
    fn canonical_query_sorts_by_key() {
        let mut params = vec![
            ("prefix".to_string(), "a b".to_string()),
            ("list-type".to_string(), "2".to_string()),
        ];
        assert_eq!(canonical_query(&mut params), "list-type=2&prefix=a%20b");
    }

    #[test]
    fn parses_list_xml_with_entities_and_pagination() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>bucket</Name>
  <Prefix>notes/</Prefix>
  <KeyCount>2</KeyCount>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>1ueGcxLPRx1Tr-XYExHnhbYLgveDs2Jwm36HyA7</NextContinuationToken>
  <Contents>
    <Key>notes/a&amp;b.md</Key>
    <LastModified>2026-01-01T00:00:00.000Z</LastModified>
    <Size>10</Size>
  </Contents>
  <Contents>
    <Key>notes/第二篇&lt;1&gt;.md</Key>
    <LastModified>2026-01-02T00:00:00.000Z</LastModified>
    <Size>20</Size>
  </Contents>
</ListBucketResult>"#;
        let (keys, truncated, next) = parse_list_xml(xml);
        assert_eq!(
            keys,
            vec!["notes/a&b.md".to_string(), "notes/第二篇<1>.md".to_string()]
        );
        assert!(truncated);
        assert_eq!(
            next.as_deref(),
            Some("1ueGcxLPRx1Tr-XYExHnhbYLgveDs2Jwm36HyA7")
        );

        let (keys2, truncated2, _) =
            parse_list_xml("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
        assert!(keys2.is_empty());
        assert!(!truncated2);
    }

    #[test]
    fn xml_unescape_passes_through_unknown_entities() {
        assert_eq!(xml_unescape("plain"), "plain");
        assert_eq!(xml_unescape("a&amp;b&lt;c"), "a&b<c");
        assert_eq!(xml_unescape("&#x4E2D;&#25991;"), "中文");
        assert_eq!(xml_unescape("bad &unknown; entity"), "bad &unknown; entity");
    }

    #[test]
    fn endpoint_authority_extracts_host_and_port() {
        assert_eq!(
            endpoint_authority("https://oss-cn-hangzhou.aliyuncs.com").unwrap(),
            "oss-cn-hangzhou.aliyuncs.com"
        );
        assert_eq!(
            endpoint_authority("http://127.0.0.1:9000/").unwrap(),
            "127.0.0.1:9000"
        );
        assert!(endpoint_authority("ftp://x").is_err());
        assert!(endpoint_authority("https://").is_err());
    }
}
