//! 资料库服务：文件导入（base64 解码 + fsync 原子写）、列表、更新、删除、预览与系统打开。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::str::FromStr;
use std::time::Duration;

use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

use super::model::{
    AddResourceFromPathInput, AddResourceInput, AddWebResourceInput, ResourceCategory,
    ResourceItem, ResourcePreview, ResourcePreviewKind, UpdateResourceInput,
    UpdateWebResourceInput,
};
use crate::error::{AppError, AppResult};
use crate::notes::model::{NoteKind, NoteStatus, NoteSummary};
use crate::notes::service::now_rfc3339;
use crate::storage::files;

/// 图片内置 Base64 预览上限：10 MiB（超大图片回退到流式 previewUrl）
const MAX_IMAGE_PREVIEW_BYTES: usize = 10 * 1024 * 1024;
/// 文本/代码内置预览上限：2 MiB
const MAX_TEXT_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
/// 本地流式预览服务未就绪时，PDF 内嵌 Base64 兜底上限：30 MiB
const MAX_PDF_BASE64_FALLBACK_BYTES: i64 = 30 * 1024 * 1024;

const BASE64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// 校验资料 id 为合法 UUID，防止路径穿越。
fn require_valid_resource_id(id: &str) -> AppResult<()> {
    if uuid::Uuid::parse_str(id).is_ok() {
        Ok(())
    } else {
        Err(AppError::InvalidInput(format!(
            "资料 id 不是合法 UUID: {id}"
        )))
    }
}

/// 网页资源 URL 上限长度（与主流浏览器地址栏上限一致）。
const MAX_WEB_URL_BYTES: usize = 2048;

/// 校验网页资源地址：trim 后必须为 `http://` 或 `https://` 前缀、无空白字符、长度 ≤ 2048，
/// 返回 trim 后的 URL。
fn require_valid_http_url(raw: &str) -> AppResult<String> {
    // 仅允许首尾普通空格；换行/制表符等控制空白一律拒绝。
    let url = raw.trim_matches(' ');
    if url.is_empty() {
        return Err(AppError::InvalidInput("网址不能为空".to_string()));
    }
    if !url.to_ascii_lowercase().starts_with("http://")
        && !url.to_ascii_lowercase().starts_with("https://")
    {
        return Err(AppError::InvalidInput(
            "网址必须以 http:// 或 https:// 开头".to_string(),
        ));
    }
    if url.chars().any(char::is_whitespace) {
        return Err(AppError::InvalidInput("网址不能包含空白字符".to_string()));
    }
    if url.len() > MAX_WEB_URL_BYTES {
        return Err(AppError::InvalidInput(format!(
            "网址长度不能超过 {MAX_WEB_URL_BYTES} 字符"
        )));
    }
    Ok(url.to_string())
}

/// 抓取网页 HTML 的字节上限：512 KiB（`<title>` 在 `<head>` 内，足够）。
const MAX_WEB_PAGE_FETCH_BYTES: usize = 512 * 1024;
/// 自动识别标题的字符上限。
const MAX_WEB_TITLE_CHARS: usize = 200;

/// 从网页 HTML 中提取标题（纯函数）：`<title>` 优先，回退 `og:title` meta；
/// 基础实体解码、连续空白折叠、trim 后截断 200 字符；无标题返回 `None`。
pub fn extract_html_title(html: &str) -> Option<String> {
    let clean = |raw: &str| -> Option<String> {
        let decoded = decode_html_entities(raw);
        let collapsed = collapse_whitespace(&decoded);
        let trimmed = collapsed.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(MAX_WEB_TITLE_CHARS).collect())
        }
    };
    let title_re = Regex::new(r"(?is)<title[^>]*>(.*?)</title>").ok()?;
    let from_title = title_re
        .captures(html)
        .and_then(|caps| caps.get(1).map(|m| m.as_str().to_string()))
        .and_then(|raw| clean(&raw));
    if from_title.is_some() {
        return from_title;
    }
    // 无 title 或 title 为空白时回退 og:title；content 与 property 顺序都兼容。
    let og_property_first = Regex::new(
        r#"(?is)<meta\s[^>]*property\s*=\s*["']og:title["'][^>]*content\s*=\s*["']([^"']*)["']"#,
    )
    .ok()?;
    let og_content_first = Regex::new(
        r#"(?is)<meta\s[^>]*content\s*=\s*["']([^"']*)["'][^>]*property\s*=\s*["']og:title["']"#,
    )
    .ok()?;
    let og = og_property_first
        .captures(html)
        .and_then(|caps| caps.get(1).map(|m| m.as_str().to_string()))
        .or_else(|| {
            og_content_first
                .captures(html)
                .and_then(|caps| caps.get(1).map(|m| m.as_str().to_string()))
        })?;
    clean(&og)
}

/// 基础 HTML 实体解码：`&#NNN;` 数字实体与 `&amp; &lt; &gt; &quot; &#39; &nbsp;`；
/// `&amp;` 最后替换以保证 `&amp;lt;` 解码为字面 `&lt;` 而非 `<`。非法码点保留原文。
fn decode_html_entities(raw: &str) -> String {
    let mut out = raw.to_string();

    if let Ok(numeric) = Regex::new(r"&#(\d{1,7});") {
        out = numeric
            .replace_all(&out, |caps: &regex::Captures<'_>| {
                caps[1]
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32)
                    .map(String::from)
                    .unwrap_or_else(|| caps[0].to_string())
            })
            .into_owned();
    }

    out = out
        .replace("&nbsp;", "\u{00a0}")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'");
    out.replace("&amp;", "&")
}

/// 连续空白字符折叠为单个半角空格。
fn collapse_whitespace(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !in_space {
                out.push(' ');
                in_space = true;
            }
        } else {
            out.push(ch);
            in_space = false;
        }
    }
    out
}

/// 自动识别网页标题：GET 页面、截断前 512 KiB 后从 HTML 提取 `<title>`/`og:title`。
/// 仅 URL 非法返回 `InvalidInput`；网络/客户端/非 2xx/解析任何失败一律 `Ok(None)`（静默降级）。
pub async fn fetch_web_page_title(url: String) -> AppResult<Option<String>> {
    let url = require_valid_http_url(&url)?;

    // 每次新建客户端：10s 总超时 + 5s 连接超时，默认跟随重定向
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .user_agent("QYNote/0.1")
        .build()
    {
        Ok(client) => client,
        Err(_) => return Ok(None),
    };

    let response = match client.get(&url).send().await {
        Ok(response) => response,
        Err(_) => return Ok(None),
    };
    if !response.status().is_success() {
        return Ok(None);
    }
    let bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };

    let end = bytes.len().min(MAX_WEB_PAGE_FETCH_BYTES);
    let html = String::from_utf8_lossy(&bytes[..end]);
    Ok(extract_html_title(&html))
}

/// 清洗文件扩展名：仅保留最后一段的 ASCII 字母数字、转小写、限制 16 位。
fn sanitize_extension(file_name: &str) -> String {
    let base = file_name.rsplit(['/', '\\']).next().unwrap_or(file_name);
    let Some((_, raw_ext)) = base.rsplit_once('.') else {
        return String::new();
    };
    let cleaned: String = raw_ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .take(16)
        .collect();
    cleaned
}

fn build_stored_name(id: &str, ext: &str) -> String {
    if ext.is_empty() {
        id.to_string()
    } else {
        format!("{id}.{ext}")
    }
}

fn infer_mime_type(ext: &str, provided: Option<&str>) -> String {
    if let Some(mime) = provided {
        let trimmed = mime.trim();
        if !trimmed.is_empty() && trimmed != "application/octet-stream" {
            return trimmed.to_string();
        }
    }
    match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "md" | "markdown" => "text/markdown",
        "txt" | "log" | "csv" | "tsv" => "text/plain",
        "json" => "application/json",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" => "text/javascript",
        "ts" | "tsx" | "jsx" | "rs" | "py" | "go" | "java" | "c" | "cpp" | "h" | "sh" | "ps1"
        | "sql" | "toml" | "yaml" | "yml" | "xml" | "ini" | "conf" => "text/plain",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
    .to_string()
}

fn classify_category(ext: &str, mime: &str) -> ResourceCategory {
    if mime.starts_with("image/")
        || matches!(
            ext,
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "ico" | "avif"
        )
    {
        return ResourceCategory::Image;
    }
    if mime.starts_with("audio/")
        || matches!(
            ext,
            "mp3" | "wav" | "flac" | "ogg" | "m4a" | "aac" | "wma" | "opus"
        )
    {
        return ResourceCategory::Audio;
    }
    if mime.starts_with("video/")
        || matches!(
            ext,
            "mp4" | "mkv" | "avi" | "mov" | "webm" | "wmv" | "flv" | "m4v"
        )
    {
        return ResourceCategory::Video;
    }
    if matches!(
        ext,
        "zip" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "7z" | "rar"
    ) {
        return ResourceCategory::Archive;
    }
    // 代码类归入「其他」（SCHEMA_V15 起不再有独立 code 分类；置于文档分支前，
    // 使 yaml/json/xml 等带 text/* MIME 的代码扩展不被误判为文档）
    if matches!(
        ext,
        "rs" | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "py"
            | "go"
            | "java"
            | "c"
            | "cc"
            | "cpp"
            | "h"
            | "hpp"
            | "cs"
            | "rb"
            | "php"
            | "sh"
            | "ps1"
            | "sql"
            | "json"
            | "yaml"
            | "yml"
            | "toml"
            | "xml"
            | "html"
            | "css"
            | "scss"
    ) {
        return ResourceCategory::Other;
    }
    if matches!(
        ext,
        "pdf"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
            | "txt"
            | "md"
            | "markdown"
            | "rtf"
            | "csv"
            | "tsv"
            | "epub"
            | "log"
    ) || mime.starts_with("text/")
    {
        return ResourceCategory::Document;
    }
    ResourceCategory::Other
}

fn is_text_previewable(ext: &str, mime: &str) -> bool {
    if ext == "svg" {
        return false;
    }
    mime.starts_with("text/")
        || mime == "application/json"
        || mime == "application/xml"
        || matches!(
            ext,
            "txt"
                | "md"
                | "markdown"
                | "json"
                | "yaml"
                | "yml"
                | "toml"
                | "xml"
                | "csv"
                | "tsv"
                | "log"
                | "ini"
                | "conf"
                | "rs"
                | "ts"
                | "tsx"
                | "js"
                | "jsx"
                | "py"
                | "go"
                | "java"
                | "c"
                | "cpp"
                | "h"
                | "css"
                | "html"
                | "sql"
                | "sh"
                | "ps1"
        )
}

/// 零依赖标准 Base64 编码。
pub(crate) fn encode_base64(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        let triple = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);

        out.push(BASE64_TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(BASE64_TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_b64_byte(ch: u8) -> Option<u8> {
    match ch {
        b'A'..=b'Z' => Some(ch - b'A'),
        b'a'..=b'z' => Some(ch - b'a' + 26),
        b'0'..=b'9' => Some(ch - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// 零依赖标准 Base64 解码（忽略空白字符）。
pub(crate) fn decode_base64(raw: &str) -> AppResult<Vec<u8>> {
    let filtered: Vec<u8> = raw.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if filtered.is_empty() {
        return Ok(Vec::new());
    }
    if filtered.len() % 4 != 0 {
        return Err(AppError::InvalidInput(
            "文件内容 Base64 长度无效".to_string(),
        ));
    }

    let mut out = Vec::with_capacity((filtered.len() / 4) * 3);
    let total_chunks = filtered.len() / 4;
    for (idx, chunk) in filtered.chunks_exact(4).enumerate() {
        let is_last = idx + 1 == total_chunks;
        let c0 = decode_b64_byte(chunk[0])
            .ok_or_else(|| AppError::InvalidInput("文件内容包含无效 Base64 字符".to_string()))?;
        let c1 = decode_b64_byte(chunk[1])
            .ok_or_else(|| AppError::InvalidInput("文件内容包含无效 Base64 字符".to_string()))?;

        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if (!is_last && (pad2 || pad3)) || (pad2 && !pad3) {
            return Err(AppError::InvalidInput(
                "文件内容 Base64 填充格式错误".to_string(),
            ));
        }

        let c2 = if pad2 {
            0
        } else {
            decode_b64_byte(chunk[2])
                .ok_or_else(|| AppError::InvalidInput("文件内容包含无效 Base64 字符".to_string()))?
        };
        let c3 = if pad3 {
            0
        } else {
            decode_b64_byte(chunk[3])
                .ok_or_else(|| AppError::InvalidInput("文件内容包含无效 Base64 字符".to_string()))?
        };

        let triple = ((c0 as u32) << 18) | ((c1 as u32) << 12) | ((c2 as u32) << 6) | (c3 as u32);
        out.push(((triple >> 16) & 0xFF) as u8);
        if !pad2 {
            out.push(((triple >> 8) & 0xFF) as u8);
        }
        if !pad3 {
            out.push((triple & 0xFF) as u8);
        }
    }
    Ok(out)
}

/// 规范化资料标签：去首尾空白、去前导 `#`、忽略空串并保序去重。
pub(crate) fn normalize_resource_tags(raw: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        let trimmed = item.trim().trim_start_matches('#').trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// 解析数据库中的 `tags_json` 列；异常 JSON 降级为空列表以免阻断读取。
pub(crate) fn parse_tags_json(raw: &str) -> Vec<String> {
    let parsed = serde_json::from_str::<Vec<String>>(raw).unwrap_or_default();
    normalize_resource_tags(&parsed)
}

/// 将资料标签同步登记到全局共享 `tags` 词表。
pub(crate) fn register_shared_tags(tx: &Transaction<'_>, tags: &[String]) -> AppResult<()> {
    for tag in tags {
        tx.execute(
            "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
            params![tag],
        )?;
    }
    Ok(())
}

type ResourceTuple = (
    String,
    String,
    String,
    String,
    String,
    i64,
    String,
    String,
    String,
    String,
    String,
    String,
    Option<String>,
    String,
);

fn map_resource_tuple(row: &rusqlite::Row<'_>) -> rusqlite::Result<ResourceTuple> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
        row.get(8)?,
        row.get(9)?,
        row.get(10)?,
        row.get(11)?,
        row.get(12)?,
        row.get(13)?,
    ))
}

fn resource_from_tuple(tuple: ResourceTuple) -> AppResult<(ResourceItem, String)> {
    let (
        id,
        name,
        stored_name,
        extension,
        mime_type,
        size_bytes,
        sha256,
        category_raw,
        description,
        tags_raw,
        created_at,
        updated_at,
        source_path,
        url,
    ) = tuple;
    let category = ResourceCategory::from_str(&category_raw)
        .map_err(|err| AppError::Storage(format!("数据库中的资料分类非法: {err}")))?;
    Ok((
        ResourceItem {
            id,
            name,
            extension,
            mime_type,
            size_bytes,
            sha256,
            category,
            description,
            tags: parse_tags_json(&tags_raw),
            created_at,
            updated_at,
            source_path,
            url,
        },
        stored_name,
    ))
}

fn query_resource_with_path(
    conn: &Connection,
    resources_dir: &Path,
    id: &str,
) -> AppResult<(ResourceItem, PathBuf)> {
    require_valid_resource_id(id)?;
    let mut stmt = conn.prepare(
        "SELECT id, name, stored_name, extension, mime_type, size_bytes, sha256, \
         category, description, tags_json, created_at, updated_at, source_path, url \
         FROM resources WHERE id = ?1 LIMIT 1",
    )?;
    let mut rows = stmt.query_map(params![id], map_resource_tuple)?;
    let Some(row) = rows.next() else {
        return Err(AppError::ResourceNotFound(id.to_string()));
    };
    let (mut item, stored_name) = resource_from_tuple(row?)?;
    // 网页资源没有盘上文件：上游入口（open/preview）已各自拦截，此处为兜底
    if item.category == ResourceCategory::Web {
        return Err(AppError::InvalidInput(
            "网页资源没有本地文件，无法执行文件操作".to_string(),
        ));
    }
    let path = item
        .source_path
        .as_ref()
        .map(PathBuf::from)
        .unwrap_or_else(|| resources_dir.join(stored_name));
    if item.source_path.is_some() {
        let meta = fs::metadata(&path).map_err(|_| {
            AppError::Storage(format!(
                "链接的本地文件不存在或无法访问：{}",
                path.display()
            ))
        })?;
        if !meta.is_file() {
            return Err(AppError::Storage(format!(
                "链接的路径不是文件：{}",
                path.display()
            )));
        }
        item.size_bytes = i64::try_from(meta.len()).unwrap_or(i64::MAX);
    }
    Ok((item, path))
}

// ---------------------------------------------------------------------------
// CRUD + 预览 + 系统打开
// ---------------------------------------------------------------------------

/// 导入文件到本地资料库：解码 Base64 → 写 `.tmp` fsync → 落盘替换 → 写 SQLite。
pub fn add_resource(
    conn: &mut Connection,
    resources_dir: &Path,
    input: AddResourceInput,
) -> AppResult<ResourceItem> {
    let raw_name = input.name.trim();
    let display_name = raw_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw_name)
        .trim();
    if display_name.is_empty() {
        return Err(AppError::InvalidInput("文件名不能为空".to_string()));
    }

    let bytes = decode_base64(&input.data_base64)?;
    insert_resource_bytes(
        conn,
        resources_dir,
        display_name,
        &bytes,
        input.mime_type.as_deref(),
        None,
        input.description.as_deref(),
        &input.tags,
    )
}

/// 已无锁流式落盘、待写入 SQLite 元数据的中间结果。
pub struct PreparedResourceFile {
    id: String,
    display_name: String,
    stored_name: String,
    extension: String,
    mime_type: String,
    category: ResourceCategory,
    size_bytes: i64,
    sha256: String,
    description: String,
    tags: Vec<String>,
    tags_json: String,
    now: String,
    target_path: PathBuf,
}

/// 无锁准备阶段：校验源文件、分块流式复制到 `resources_dir/.tmp` 并原子落盘，
/// 全程不加载整文件进内存，也不持有 `LibraryState` 锁。
pub fn prepare_resource_file_from_path(
    resources_dir: &Path,
    source_path: &Path,
    display_name_override: Option<&str>,
    category_override: Option<ResourceCategory>,
    description: Option<&str>,
    raw_tags: &[String],
) -> AppResult<PreparedResourceFile> {
    let meta = fs::metadata(source_path).map_err(|err| {
        AppError::Io(std::io::Error::new(
            err.kind(),
            format!("读取待导入文件失败: {}", source_path.display()),
        ))
    })?;
    if meta.is_dir() {
        return Err(AppError::InvalidInput(
            "暂不支持直接导入文件夹，请选择文件".to_string(),
        ));
    }

    let raw_name = match display_name_override {
        Some(name) if !name.trim().is_empty() => name.trim().to_string(),
        _ => source_path
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default(),
    };
    let display_name = raw_name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&raw_name)
        .trim()
        .to_string();
    if display_name.is_empty() {
        return Err(AppError::InvalidInput("文件名不能为空".to_string()));
    }

    let id = uuid::Uuid::new_v4().to_string();
    let extension = sanitize_extension(&display_name);
    let stored_name = build_stored_name(&id, &extension);
    let mime_type = infer_mime_type(&extension, None);
    let category = category_override.unwrap_or_else(|| classify_category(&extension, &mime_type));
    let description = description.unwrap_or_default().trim().to_string();
    let tags = normalize_resource_tags(raw_tags);
    let tags_json = serde_json::to_string(&tags)
        .map_err(|err| AppError::Storage(format!("序列化资料标签失败: {err}")))?;
    let now = now_rfc3339();

    fs::create_dir_all(resources_dir)?;
    let target_path = resources_dir.join(&stored_name);
    let tmp = resources_dir.join(format!("{stored_name}.tmp"));

    let (copied_bytes, sha256) = match files::copy_file_to_tmp_fsync_and_sha256(source_path, &tmp) {
        Ok(res) => res,
        Err(err) => {
            let _ = fs::remove_file(&tmp);
            return Err(AppError::Io(err));
        }
    };
    if let Err(err) = files::replace_file(&tmp, &target_path) {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::Io(err));
    }
    let size_bytes = i64::try_from(copied_bytes)
        .map_err(|_| AppError::InvalidInput("文件大小超出范围".to_string()))?;

    Ok(PreparedResourceFile {
        id,
        display_name,
        stored_name,
        extension,
        mime_type,
        category,
        size_bytes,
        sha256,
        description,
        tags,
        tags_json,
        now,
        target_path,
    })
}

/// 将已落盘的 `PreparedResourceFile` 写入 SQLite；写库失败时清理磁盘文件。
pub fn commit_prepared_resource(
    conn: &mut Connection,
    prepared: PreparedResourceFile,
) -> AppResult<ResourceItem> {
    let db_res = (|| -> AppResult<()> {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO resources \
             (id, name, stored_name, extension, mime_type, size_bytes, sha256, category, description, tags_json, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
            params![
                prepared.id,
                prepared.display_name,
                prepared.stored_name,
                prepared.extension,
                prepared.mime_type,
                prepared.size_bytes,
                prepared.sha256,
                prepared.category.as_str(),
                prepared.description,
                prepared.tags_json,
                prepared.now
            ],
        )?;
        register_shared_tags(&tx, &prepared.tags)?;
        tx.commit()?;
        Ok(())
    })();

    if let Err(err) = db_res {
        let _ = fs::remove_file(&prepared.target_path);
        return Err(err);
    }

    Ok(ResourceItem {
        id: prepared.id,
        name: prepared.display_name,
        extension: prepared.extension,
        mime_type: prepared.mime_type,
        size_bytes: prepared.size_bytes,
        sha256: prepared.sha256,
        category: prepared.category,
        description: prepared.description,
        tags: prepared.tags,
        created_at: prepared.now.clone(),
        updated_at: prepared.now,
        source_path: None,
        url: String::new(),
    })
}

/// 注册本机文件路径，不复制文件；源文件由用户独立管理。
pub fn add_linked_resource(
    conn: &mut Connection,
    source_path: &Path,
    input: &AddResourceFromPathInput,
) -> AppResult<ResourceItem> {
    let source = if source_path.is_absolute() {
        source_path.to_path_buf()
    } else {
        fs::canonicalize(source_path)?
    };
    let metadata = fs::metadata(&source)?;
    if !metadata.is_file() {
        return Err(AppError::InvalidInput(
            "请选择文件，暂不支持文件夹".to_string(),
        ));
    }
    let name = input
        .name
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| source.file_name().and_then(|s| s.to_str()))
        .ok_or_else(|| AppError::InvalidInput("文件名不能为空".to_string()))?;
    let name = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput("文件名不能为空".to_string()));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let extension = sanitize_extension(name);
    let mime = infer_mime_type(&extension, None);
    let category = classify_category(&extension, &mime);
    let tags = normalize_resource_tags(&input.tags);
    let tags_json = serde_json::to_string(&tags).map_err(|e| AppError::Storage(e.to_string()))?;
    let now = now_rfc3339();
    let path = source.to_string_lossy().to_string();
    let size = i64::try_from(metadata.len())
        .map_err(|_| AppError::InvalidInput("文件大小超出范围".to_string()))?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute("INSERT INTO resources (id,name,stored_name,extension,mime_type,size_bytes,sha256,category,description,tags_json,created_at,updated_at,source_path) VALUES (?1,?2,?3,?4,?5,?6,'',?7,?8,?9,?10,?10,?11)", params![id, name, build_stored_name(&id, &extension), extension, mime, size, category.as_str(), input.description.as_deref().unwrap_or("").trim(), tags_json, now, path])?;
    register_shared_tags(&tx, &tags)?;
    tx.commit()?;
    Ok(ResourceItem {
        id,
        name: name.to_string(),
        extension,
        mime_type: mime,
        size_bytes: size,
        sha256: String::new(),
        category,
        description: input
            .description
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string(),
        tags,
        created_at: now.clone(),
        updated_at: now,
        source_path: Some(path),
        url: String::new(),
    })
}

/// 从本地路径导入文件到资料库（流程管道 save-resource 与 Zotero 复用入口）：
/// 流式分块复制落盘，无文件大小限制。
pub fn add_resource_from_path(
    conn: &mut Connection,
    resources_dir: &Path,
    source_path: &Path,
    display_name: &str,
    category: Option<ResourceCategory>,
) -> AppResult<ResourceItem> {
    let display_name = display_name.trim();
    if display_name.is_empty() {
        return Err(AppError::InvalidInput("文件名不能为空".to_string()));
    }
    let prepared = prepare_resource_file_from_path(
        resources_dir,
        source_path,
        Some(display_name),
        category,
        None,
        &[],
    )?;
    commit_prepared_resource(conn, prepared)
}

// ---------------------------------------------------------------------------
// 网页资源（URL 收藏）：`<id>.web` 载体文件 + DB 行
// （design §9 D12：载体文件仅作同步载体与人工诊断，行数据以 manifest meta 为准）
// ---------------------------------------------------------------------------

/// 网页资源载体文件内容版本号。
const WEB_CARRIER_VERSION: u32 = 1;

/// 生成网页资源载体文件内容（JSON，几百字节级）。
fn build_web_carrier_content(url: &str) -> Vec<u8> {
    serde_json::json!({ "url": url, "version": WEB_CARRIER_VERSION })
        .to_string()
        .into_bytes()
}

/// tmp + fsync + replace 原子写载体文件；失败清理 `.tmp` 残留。
fn write_web_carrier_file(
    resources_dir: &Path,
    stored_name: &str,
    bytes: &[u8],
) -> AppResult<()> {
    fs::create_dir_all(resources_dir)?;
    let target = resources_dir.join(stored_name);
    let tmp = resources_dir.join(format!("{stored_name}.tmp"));
    files::write_tmp_bytes_fsync(&tmp, bytes)?;
    if let Err(err) = files::replace_file(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::Io(err));
    }
    Ok(())
}

/// 读取资料条目元数据（不校验盘上文件存在），供 MCP / web 分支等读取场景使用。
pub fn read_resource_item(conn: &Connection, id: &str) -> AppResult<ResourceItem> {
    require_valid_resource_id(id)?;
    let mut stmt = conn.prepare(
        "SELECT id, name, stored_name, extension, mime_type, size_bytes, sha256, \
         category, description, tags_json, created_at, updated_at, source_path, url \
         FROM resources WHERE id = ?1 LIMIT 1",
    )?;
    let mut rows = stmt.query_map(params![id], map_resource_tuple)?;
    let Some(row) = rows.next() else {
        return Err(AppError::ResourceNotFound(id.to_string()));
    };
    let (item, _) = resource_from_tuple(row?)?;
    Ok(item)
}

/// 旧格式 web 行自愈：`stored_name = web-<uuid>` 且无载体文件的行（V1 过渡期产物），
/// 幂等地补写 `<id>.web` 载体文件并修正 stored_name/sha256/size_bytes。
/// 返回自愈的行数；setup 时调用一次。
pub fn heal_legacy_web_resources(
    conn: &mut Connection,
    resources_dir: &Path,
) -> AppResult<usize> {
    let legacy: Vec<(String, String)> = {
        let mut stmt = conn
            .prepare("SELECT id, url FROM resources WHERE category = 'web' AND stored_name LIKE 'web-%'")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    if legacy.is_empty() {
        return Ok(0);
    }

    let mut healed = 0;
    for (id, url) in legacy {
        let stored_name = format!("{id}.web");
        let carrier = build_web_carrier_content(&url);
        write_web_carrier_file(resources_dir, &stored_name, &carrier)?;
        let sha256 = files::sha256_hex(&carrier);
        let size_bytes = i64::try_from(carrier.len()).unwrap_or(i64::MAX);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE resources SET stored_name = ?1, sha256 = ?2, size_bytes = ?3 \
             WHERE id = ?4 AND category = 'web'",
            params![stored_name, sha256, size_bytes, id],
        )?;
        tx.commit()?;
        healed += 1;
    }
    Ok(healed)
}

/// 新增网页收藏：写 `<id>.web` 载体文件（tmp+fsync+replace）→ INSERT 行
/// （category='web'、stored_name=`<id>.web`、sha256/size 取载体文件真实值）；
/// DB 写失败时清盘删除载体文件。
pub fn add_web_resource(
    conn: &mut Connection,
    resources_dir: &Path,
    input: AddWebResourceInput,
) -> AppResult<ResourceItem> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::InvalidInput("标题不能为空".to_string()));
    }
    let url = require_valid_http_url(&input.url)?;
    let id = uuid::Uuid::new_v4().to_string();
    let tags = normalize_resource_tags(&input.tags);
    let tags_json = serde_json::to_string(&tags)
        .map_err(|err| AppError::Storage(format!("序列化资料标签失败: {err}")))?;
    let description = input
        .description
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_string();
    let now = now_rfc3339();

    let stored_name = format!("{id}.web");
    let carrier = build_web_carrier_content(&url);
    let sha256 = files::sha256_hex(&carrier);
    let size_bytes = i64::try_from(carrier.len()).unwrap_or(i64::MAX);

    write_web_carrier_file(resources_dir, &stored_name, &carrier)?;

    let db_res = (|| -> AppResult<()> {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO resources \
             (id, name, stored_name, extension, mime_type, size_bytes, sha256, category, description, tags_json, created_at, updated_at, url) \
             VALUES (?1, ?2, ?3, 'web', '', ?4, ?5, 'web', ?6, ?7, ?8, ?8, ?9)",
            params![
                id,
                title,
                stored_name,
                size_bytes,
                sha256,
                description,
                tags_json,
                now,
                url
            ],
        )?;
        register_shared_tags(&tx, &tags)?;
        tx.commit()?;
        Ok(())
    })();
    if let Err(err) = db_res {
        let _ = fs::remove_file(resources_dir.join(&stored_name));
        return Err(err);
    }

    Ok(ResourceItem {
        id,
        name: title,
        extension: "web".to_string(),
        mime_type: String::new(),
        size_bytes,
        sha256,
        category: ResourceCategory::Web,
        description,
        tags,
        created_at: now.clone(),
        updated_at: now,
        source_path: None,
        url,
    })
}

/// 更新网页收藏的标题、网址、备注与标签（`tags` 为 `None` 时保留现有标签）。
/// 仅允许作用于 web 行；文件型资料走既有 `update_resource` 通道。
/// 更新时原子重写载体文件（hash 变化 → 同步自动拾取），DB 行 sha256/size 同步刷新。
pub fn update_web_resource(
    conn: &mut Connection,
    resources_dir: &Path,
    input: UpdateWebResourceInput,
) -> AppResult<ResourceItem> {
    require_valid_resource_id(&input.id)?;
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::InvalidInput("标题不能为空".to_string()));
    }
    let url = require_valid_http_url(&input.url)?;
    let description = input.description.trim().to_string();
    let updated_at = now_rfc3339();
    let normalized_tags = input.tags.as_deref().map(normalize_resource_tags);

    // 先确认条目存在且为 web 行，并取其 stored_name（自愈后应为 `<id>.web`）
    let row_meta: Option<(String, String)> = {
        let mut stmt =
            conn.prepare("SELECT category, stored_name FROM resources WHERE id = ?1 LIMIT 1")?;
        stmt.query_row(params![input.id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .optional()?
    };
    let Some((category_raw, stored_name)) = row_meta else {
        return Err(AppError::ResourceNotFound(input.id));
    };
    let category = ResourceCategory::from_str(&category_raw)
        .map_err(|err| AppError::Storage(format!("数据库中的资料分类非法: {err}")))?;
    if category != ResourceCategory::Web {
        return Err(AppError::InvalidInput(
            "该条目是文件型资料，请使用普通资料编辑入口".to_string(),
        ));
    }

    // 原子重写载体文件（tmp + fsync + replace），DB 行同步刷新 hash/大小
    let carrier = build_web_carrier_content(&url);
    let sha256 = files::sha256_hex(&carrier);
    let size_bytes = i64::try_from(carrier.len()).unwrap_or(i64::MAX);
    write_web_carrier_file(resources_dir, &stored_name, &carrier)?;

    let changed = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = if let Some(ref tags) = normalized_tags {
            let tags_json = serde_json::to_string(tags)
                .map_err(|err| AppError::Storage(format!("序列化资料标签失败: {err}")))?;
            let count = tx.execute(
                "UPDATE resources SET name = ?1, url = ?2, description = ?3, tags_json = ?4, \
                 sha256 = ?5, size_bytes = ?6, updated_at = ?7 WHERE id = ?8",
                params![title, url, description, tags_json, sha256, size_bytes, updated_at, input.id],
            )?;
            if count > 0 {
                register_shared_tags(&tx, tags)?;
            }
            count
        } else {
            tx.execute(
                "UPDATE resources SET name = ?1, url = ?2, description = ?3, \
                 sha256 = ?4, size_bytes = ?5, updated_at = ?6 WHERE id = ?7",
                params![title, url, description, sha256, size_bytes, updated_at, input.id],
            )?
        };
        tx.commit()?;
        changed
    };
    if changed == 0 {
        return Err(AppError::ResourceNotFound(input.id));
    }

    let mut stmt = conn.prepare(
        "SELECT id, name, stored_name, extension, mime_type, size_bytes, sha256, \
         category, description, tags_json, created_at, updated_at, source_path, url \
         FROM resources WHERE id = ?1 LIMIT 1",
    )?;
    let mut rows = stmt.query_map(params![input.id], map_resource_tuple)?;
    let Some(row) = rows.next() else {
        return Err(AppError::ResourceNotFound(input.id));
    };
    let (item, _) = resource_from_tuple(row?)?;
    Ok(item)
}

/// 落盘 + 落库共用主体（供 `add_resource` Base64 写入入口复用）：
/// uuid/扩展名/stored_name 推断 → tmp fsync 原子替换 → 单事务写 SQLite。
/// DB 写失败时清理已落盘文件。
#[allow(clippy::too_many_arguments)]
fn insert_resource_bytes(
    conn: &mut Connection,
    resources_dir: &Path,
    display_name: &str,
    bytes: &[u8],
    mime_override: Option<&str>,
    category_override: Option<ResourceCategory>,
    description: Option<&str>,
    raw_tags: &[String],
) -> AppResult<ResourceItem> {
    let id = uuid::Uuid::new_v4().to_string();
    let extension = sanitize_extension(display_name);
    let stored_name = build_stored_name(&id, &extension);
    let mime_type = infer_mime_type(&extension, mime_override);
    let category = category_override.unwrap_or_else(|| classify_category(&extension, &mime_type));
    let size_bytes = bytes.len() as i64;
    let sha256 = files::sha256_hex(bytes);
    let description = description.unwrap_or_default().trim().to_string();
    let tags = normalize_resource_tags(raw_tags);
    let tags_json = serde_json::to_string(&tags)
        .map_err(|err| AppError::Storage(format!("序列化资料标签失败: {err}")))?;
    let now = now_rfc3339();

    fs::create_dir_all(resources_dir)?;
    let target = resources_dir.join(&stored_name);
    let tmp = resources_dir.join(format!("{stored_name}.tmp"));

    files::write_tmp_bytes_fsync(&tmp, bytes)?;
    if let Err(err) = files::replace_file(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(AppError::Io(err));
    }

    commit_prepared_resource(
        conn,
        PreparedResourceFile {
            id,
            display_name: display_name.to_string(),
            stored_name,
            extension,
            mime_type,
            category,
            size_bytes,
            sha256,
            description,
            tags,
            tags_json,
            now,
            target_path: target,
        },
    )
}

/// 列出资料库文件，按 `updated_at` 倒序；可选按分类过滤。
pub fn list_resources(
    conn: &Connection,
    category: Option<ResourceCategory>,
) -> AppResult<Vec<ResourceItem>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, stored_name, extension, mime_type, size_bytes, sha256, \
         category, description, tags_json, created_at, updated_at, source_path, url \
         FROM resources WHERE (?1 IS NULL OR category = ?1) ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map(params![category.map(|c| c.as_str())], map_resource_tuple)?;
    let mut out = Vec::new();
    for row in rows {
        let (item, _) = resource_from_tuple(row?)?;
        out.push(item);
    }
    Ok(out)
}

/// 更新资料条目的显示名称、备注及标签（`tags` 为 `None` 时保留现有标签）。
pub fn update_resource(
    conn: &mut Connection,
    input: UpdateResourceInput,
) -> AppResult<ResourceItem> {
    require_valid_resource_id(&input.id)?;
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err(AppError::InvalidInput("文件名称不能为空".to_string()));
    }
    let description = input.description.trim().to_string();
    let updated_at = now_rfc3339();
    let normalized_tags = input.tags.as_deref().map(normalize_resource_tags);

    let changed = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = if let Some(ref tags) = normalized_tags {
            let tags_json = serde_json::to_string(tags)
                .map_err(|err| AppError::Storage(format!("序列化资料标签失败: {err}")))?;
            let count = tx.execute(
                "UPDATE resources SET name = ?1, description = ?2, tags_json = ?3, updated_at = ?4 WHERE id = ?5",
                params![name, description, tags_json, updated_at, input.id],
            )?;
            if count > 0 {
                register_shared_tags(&tx, tags)?;
            }
            count
        } else {
            tx.execute(
                "UPDATE resources SET name = ?1, description = ?2, updated_at = ?3 WHERE id = ?4",
                params![name, description, updated_at, input.id],
            )?
        };
        tx.commit()?;
        changed
    };
    if changed == 0 {
        return Err(AppError::ResourceNotFound(input.id));
    }

    let mut stmt = conn.prepare(
        "SELECT id, name, stored_name, extension, mime_type, size_bytes, sha256, \
         category, description, tags_json, created_at, updated_at, source_path, url \
         FROM resources WHERE id = ?1 LIMIT 1",
    )?;
    let mut rows = stmt.query_map(params![input.id], map_resource_tuple)?;
    let Some(row) = rows.next() else {
        return Err(AppError::ResourceNotFound(input.id));
    };
    let (item, _) = resource_from_tuple(row?)?;
    Ok(item)
}

/// 查询引用了指定资料库文件的笔记摘要列表（按 `updated_at` 倒序）。
pub fn resource_reference_counts(
    conn: &Connection,
) -> AppResult<std::collections::HashMap<String, i64>> {
    let mut stmt = conn.prepare("SELECT resource_id, COUNT(DISTINCT source_id) FROM note_resource_links GROUP BY resource_id")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
    })?;
    let mut counts = std::collections::HashMap::new();
    for row in rows {
        let (id, count) = row?;
        counts.insert(id, count);
    }
    Ok(counts)
}

/// Delete only after checking the live reference index under the library lock.
pub fn delete_unreferenced_resource(
    conn: &mut Connection,
    resources_dir: &Path,
    id: &str,
) -> AppResult<()> {
    require_valid_resource_id(id)?;
    let referenced: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM note_resource_links WHERE resource_id = ?1)",
        params![id],
        |row| row.get(0),
    )?;
    if referenced {
        return Err(AppError::InvalidInput(
            "资料已被笔记或表格引用，不能批量删除".into(),
        ));
    }
    delete_resource(conn, resources_dir, id)
}

pub fn list_resource_backlinks(conn: &Connection, id: &str) -> AppResult<Vec<NoteSummary>> {
    require_valid_resource_id(id)?;
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM resources WHERE id = ?1)",
        params![id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(AppError::ResourceNotFound(id.to_string()));
    }

    let mut stmt = conn.prepare(
        "SELECT n.id, n.kind, n.title, n.status, n.save_version, n.created_at, n.updated_at \
         FROM note_resource_links nrl \
         JOIN notes n ON n.id = nrl.source_id \
         WHERE nrl.resource_id = ?1 \
         ORDER BY n.updated_at DESC",
    )?;
    let rows = stmt.query_map(params![id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
        ))
    })?;
    let mut list = Vec::new();
    for row in rows {
        let (nid, kind_raw, title, status_raw, save_version, created_at, updated_at) = row?;
        let kind = NoteKind::from_str(&kind_raw)
            .map_err(|err| AppError::Storage(format!("数据库中的笔记类型非法: {err}")))?;
        let status = NoteStatus::from_str(&status_raw)
            .map_err(|err| AppError::Storage(format!("数据库中的笔记状态非法: {err}")))?;
        list.push(NoteSummary {
            id: nid,
            kind,
            title,
            status,
            save_version,
            created_at,
            updated_at,
        });
    }
    Ok(list)
}

/// 删除资料：先删库行，再清理磁盘文件及可能残留的 `.tmp`。
/// 网页资源的 `<id>.web` 载体文件随行一并删除；本机链接（source_path）不删原文件。
pub fn delete_resource(conn: &mut Connection, resources_dir: &Path, id: &str) -> AppResult<()> {
    require_valid_resource_id(id)?;
    let stored_name: Option<(String, Option<String>)> = {
        let mut stmt =
            conn.prepare("SELECT stored_name, source_path FROM resources WHERE id = ?1")?;
        let mut rows = stmt.query_map(params![id], |row| Ok((row.get(0)?, row.get(1)?)))?;
        match rows.next() {
            Some(row) => Some(row?),
            None => None,
        }
    };
    let Some((stored_name, source_path)) = stored_name else {
        return Err(AppError::ResourceNotFound(id.to_string()));
    };

    {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM resources WHERE id = ?1", params![id])?;
        tx.commit()?;
    }

    if source_path.is_some() {
        return Ok(());
    }
    let target = resources_dir.join(&stored_name);
    if target.exists() {
        fs::remove_file(&target)?;
    }
    let tmp = resources_dir.join(format!("{stored_name}.tmp"));
    if tmp.exists() {
        fs::remove_file(&tmp)?;
    }
    Ok(())
}

/// 查找资料库文件真实磁盘路径与 MIME 类型（供本地流式预览服务使用）。
pub fn resolve_resource_file_info(
    conn: &Connection,
    resources_dir: &Path,
    id: &str,
) -> AppResult<(PathBuf, String)> {
    let (item, path) = query_resource_with_path(conn, resources_dir, id)?;
    if !path.exists() {
        return Err(AppError::ResourceNotFound(item.id));
    }
    let mime = if item.extension.eq_ignore_ascii_case("pdf") {
        "application/pdf".to_string()
    } else {
        item.mime_type
    };
    Ok((path, mime))
}

/// 读取资源条目与文件真实路径（跨域只读复用入口，如 PicGo 图床上传）：
/// 校验 id 为 UUID 且条目存在、文件在盘，返回完整元数据与路径。
pub fn read_resource_with_path(
    conn: &Connection,
    resources_dir: &Path,
    id: &str,
) -> AppResult<(ResourceItem, PathBuf)> {
    let (item, path) = query_resource_with_path(conn, resources_dir, id)?;
    if !path.exists() {
        return Err(AppError::ResourceNotFound(item.id.clone()));
    }
    Ok((item, path))
}

/// 唤起系统原生多文件选择框；用户取消时返回空列表。
pub fn pick_resource_files_dialog() -> AppResult<Vec<String>> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = '选择导入资料库的文件'
$dialog.Multiselect = $true
$dialog.CheckFileExists = $true
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    foreach ($p in $dialog.FileNames) {
        [Console]::Out.WriteLine($p)
    }
}
"#;
        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(AppError::Io(std::io::Error::new(
                std::io::ErrorKind::Other,
                if err.is_empty() {
                    "打开文件选择框失败".to_string()
                } else {
                    err
                },
            )));
        }
        let paths = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToString::to_string)
            .collect();
        return Ok(paths);
    }

    #[cfg(target_os = "macos")]
    {
        let output = Command::new("osascript")
            .args([
                "-e",
                "set chosen to choose file with prompt \"选择导入资料库的文件\" with multiple selections allowed\nset outText to \"\"\nrepeat with f in chosen\nset outText to outText & POSIX path of f & linefeed\nend repeat\nreturn outText",
            ])
            .output()?;
        if !output.status.success() {
            return Ok(Vec::new());
        }
        let paths = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToString::to_string)
            .collect();
        return Ok(paths);
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let output = Command::new("zenity")
            .args([
                "--file-selection",
                "--multiple",
                "--separator=\n",
                "--title=选择导入资料库的文件",
            ])
            .output()?;
        if !output.status.success() {
            return Ok(Vec::new());
        }
        let paths = String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(ToString::to_string)
            .collect();
        return Ok(paths);
    }
}

/// 读取内置预览（兼容无本地预览服务直调：图片返回 Base64，小体积 PDF 返回 Base64，文本返回字符串）。
#[allow(dead_code)]
pub fn read_resource_preview(
    conn: &Connection,
    resources_dir: &Path,
    id: &str,
) -> AppResult<ResourcePreview> {
    read_resource_preview_with_url(conn, resources_dir, id, None)
}

/// 读取内置预览：支持传入本地流式 HTTP 预览 URL（任意大小 PDF 与超大图片直接走流式预览）。
pub fn read_resource_preview_with_url(
    conn: &Connection,
    resources_dir: &Path,
    id: &str,
    preview_url: Option<String>,
) -> AppResult<ResourcePreview> {
    // 网页资源没有本地文件可预览（正常流程前端不会对 web 行调用，防御性拦截）
    let item = read_resource_item(conn, id)?;
    if item.category == ResourceCategory::Web {
        return Err(AppError::InvalidInput(
            "网页资源没有本地文件可预览，请通过打开网址操作".to_string(),
        ));
    }
    let (item, path) = query_resource_with_path(conn, resources_dir, id)?;
    if !path.exists() {
        return Err(AppError::ResourceNotFound(item.id));
    }

    let is_pdf = item.extension.eq_ignore_ascii_case("pdf")
        || item.mime_type.eq_ignore_ascii_case("application/pdf");
    if is_pdf {
        if let Some(url) = preview_url {
            return Ok(ResourcePreview {
                id: item.id,
                mime_type: "application/pdf".to_string(),
                kind: ResourcePreviewKind::Pdf,
                data_base64: None,
                text_content: None,
                preview_url: Some(url),
            });
        }
        if item.size_bytes <= MAX_PDF_BASE64_FALLBACK_BYTES {
            let bytes = fs::read(&path)?;
            return Ok(ResourcePreview {
                id: item.id,
                mime_type: "application/pdf".to_string(),
                kind: ResourcePreviewKind::Pdf,
                data_base64: Some(encode_base64(&bytes)),
                text_content: None,
                preview_url: None,
            });
        }
        return Ok(ResourcePreview {
            id: item.id,
            mime_type: "application/pdf".to_string(),
            kind: ResourcePreviewKind::Unsupported,
            data_base64: None,
            text_content: None,
            preview_url: None,
        });
    }

    if item.category == ResourceCategory::Image {
        if item.size_bytes <= MAX_IMAGE_PREVIEW_BYTES as i64 {
            let bytes = fs::read(&path)?;
            return Ok(ResourcePreview {
                id: item.id,
                mime_type: item.mime_type,
                kind: ResourcePreviewKind::Image,
                data_base64: Some(encode_base64(&bytes)),
                text_content: None,
                preview_url: None,
            });
        }
        if let Some(url) = preview_url {
            return Ok(ResourcePreview {
                id: item.id,
                mime_type: item.mime_type,
                kind: ResourcePreviewKind::Image,
                data_base64: None,
                text_content: None,
                preview_url: Some(url),
            });
        }
    }

    if is_text_previewable(&item.extension, &item.mime_type)
        && item.size_bytes <= MAX_TEXT_PREVIEW_BYTES as i64
    {
        let bytes = fs::read(&path)?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        return Ok(ResourcePreview {
            id: item.id,
            mime_type: item.mime_type,
            kind: ResourcePreviewKind::Text,
            data_base64: None,
            text_content: Some(text),
            preview_url: None,
        });
    }

    Ok(ResourcePreview {
        id: item.id,
        mime_type: item.mime_type,
        kind: ResourcePreviewKind::Unsupported,
        data_base64: None,
        text_content: None,
        preview_url,
    })
}

/// 用系统默认程序打开资料文件。网页资源走前端 `openExternalLink` 通道，此处防御性拒绝。
pub fn open_resource(conn: &Connection, resources_dir: &Path, id: &str) -> AppResult<()> {
    let item = read_resource_item(conn, id)?;
    if item.category == ResourceCategory::Web {
        return Err(AppError::InvalidInput(
            "网页资源请通过打开网址操作".to_string(),
        ));
    }
    let (item, path) = query_resource_with_path(conn, resources_dir, id)?;
    if !path.exists() {
        return Err(AppError::ResourceNotFound(item.id));
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer").arg(&path).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(&path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(&path).spawn()?;
    }
    Ok(())
}

/// 在系统文件管理器中定位并选中资料文件。
pub fn reveal_resource(conn: &Connection, resources_dir: &Path, id: &str) -> AppResult<()> {
    let (item, path) = query_resource_with_path(conn, resources_dir, id)?;
    if !path.exists() {
        return Err(AppError::ResourceNotFound(item.id));
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(format!("/select,{}", path.display()))
            .spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg("-R").arg(&path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = path.parent().unwrap_or(resources_dir);
        Command::new("xdg-open").arg(parent).spawn()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;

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
        fs::create_dir_all(&resources_dir).unwrap();
        TestEnv {
            _dir: dir,
            conn,
            resources_dir,
        }
    }

    #[test]
    fn linked_resource_reads_original_and_never_deletes_it() {
        let mut env = setup();
        let source = env._dir.path().join("original.txt");
        fs::write(&source, "first").unwrap();
        let input = AddResourceFromPathInput {
            path: source.to_string_lossy().into_owned(),
            link: true,
            name: None,
            description: None,
            tags: vec![],
        };
        let item = add_linked_resource(&mut env.conn, &source, &input).unwrap();
        assert!(item.source_path.is_some());
        assert_eq!(fs::read_dir(&env.resources_dir).unwrap().count(), 0);
        fs::write(&source, "changed original content").unwrap();
        let preview = read_resource_preview(&env.conn, &env.resources_dir, &item.id).unwrap();
        assert_eq!(
            preview.text_content.as_deref(),
            Some("changed original content")
        );
        assert_eq!(
            read_resource_with_path(&env.conn, &env.resources_dir, &item.id)
                .unwrap()
                .0
                .size_bytes,
            24
        );
        delete_resource(&mut env.conn, &env.resources_dir, &item.id).unwrap();
        assert_eq!(
            fs::read_to_string(&source).unwrap(),
            "changed original content"
        );
        let another = add_linked_resource(&mut env.conn, &source, &input).unwrap();
        fs::remove_file(&source).unwrap();
        assert!(read_resource_preview(&env.conn, &env.resources_dir, &another.id).is_err());
        delete_resource(&mut env.conn, &env.resources_dir, &another.id).unwrap();
        assert!(add_linked_resource(&mut env.conn, env._dir.path(), &input).is_err());
    }

    #[test]
    fn base64_roundtrip_and_validation() {
        for raw in [
            b"".as_slice(),
            b"a",
            b"ab",
            b"abc",
            b"hello QYNote!\x00\xff",
        ] {
            let encoded = encode_base64(raw);
            let decoded = decode_base64(&encoded).unwrap();
            assert_eq!(decoded, raw);
        }
        assert!(matches!(
            decode_base64("abc"),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            decode_base64("ab$d"),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn sanitize_extension_and_category_classification() {
        assert_eq!(sanitize_extension("report.PDF"), "pdf");
        assert_eq!(sanitize_extension("../dir/sketch.png"), "png");
        assert_eq!(sanitize_extension("noext"), "");
        assert_eq!(
            classify_category("png", "image/png"),
            ResourceCategory::Image
        );
        // 代码扩展 → Other（不再有独立 code 分类）
        assert_eq!(
            classify_category("rs", "text/plain"),
            ResourceCategory::Other
        );
        assert_eq!(
            classify_category("json", "application/json"),
            ResourceCategory::Other
        );
        // 音频/视频拆分（扩展名与 MIME 双通道）
        assert_eq!(
            classify_category("mp3", "audio/mpeg"),
            ResourceCategory::Audio
        );
        assert_eq!(classify_category("opus", ""), ResourceCategory::Audio);
        assert_eq!(classify_category("", "audio/flac"), ResourceCategory::Audio);
        assert_eq!(
            classify_category("mkv", "video/x-matroska"),
            ResourceCategory::Video
        );
        assert_eq!(classify_category("wmv", ""), ResourceCategory::Video);
        assert_eq!(classify_category("", "video/mp4"), ResourceCategory::Video);
        assert_eq!(
            classify_category("pdf", "application/pdf"),
            ResourceCategory::Document
        );
        assert_eq!(
            classify_category("zip", "application/zip"),
            ResourceCategory::Archive
        );
        assert_eq!(
            classify_category("bin", "application/octet-stream"),
            ResourceCategory::Other
        );
    }

    #[test]
    fn add_list_update_delete_and_preview_roundtrip() {
        let mut env = setup();
        let txt_item = add_resource(
            &mut env.conn,
            &env.resources_dir,
            AddResourceInput {
                name: "readme.md".to_string(),
                mime_type: None,
                description: Some("说明文档".to_string()),
                tags: vec![
                    "#文档".to_string(),
                    " 文档 ".to_string(),
                    "项目".to_string(),
                ],
                data_base64: encode_base64(b"# Hello\nContent"),
            },
        )
        .unwrap();

        assert_eq!(txt_item.extension, "md");
        assert_eq!(txt_item.category, ResourceCategory::Document);
        assert_eq!(txt_item.size_bytes, 15);
        assert_eq!(txt_item.tags, vec!["文档".to_string(), "项目".to_string()]);
        assert!(env
            .resources_dir
            .join(format!("{}.md", txt_item.id))
            .exists());

        let img_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A];
        let img_item = add_resource(
            &mut env.conn,
            &env.resources_dir,
            AddResourceInput {
                name: "cover.png".to_string(),
                mime_type: Some("image/png".to_string()),
                description: None,
                tags: vec![],
                data_base64: encode_base64(&img_bytes),
            },
        )
        .unwrap();
        assert_eq!(img_item.category, ResourceCategory::Image);

        let all = list_resources(&env.conn, None).unwrap();
        assert_eq!(all.len(), 2);
        let images_only = list_resources(&env.conn, Some(ResourceCategory::Image)).unwrap();
        assert_eq!(images_only.len(), 1);
        assert_eq!(images_only[0].id, img_item.id);

        // tags 为 None 时应保留原有标签
        let updated_meta_only = update_resource(
            &mut env.conn,
            UpdateResourceInput {
                id: txt_item.id.clone(),
                name: "项目说明.md".to_string(),
                description: "已更新备注".to_string(),
                tags: None,
            },
        )
        .unwrap();
        assert_eq!(
            updated_meta_only.tags,
            vec!["文档".to_string(), "项目".to_string()]
        );

        let updated = update_resource(
            &mut env.conn,
            UpdateResourceInput {
                id: txt_item.id.clone(),
                name: "项目说明.md".to_string(),
                description: "已更新备注".to_string(),
                tags: Some(vec!["#资料".to_string(), "文档".to_string()]),
            },
        )
        .unwrap();
        assert_eq!(updated.name, "项目说明.md");
        assert_eq!(updated.description, "已更新备注");
        assert_eq!(updated.tags, vec!["资料".to_string(), "文档".to_string()]);

        // 标签应同步写入全局共享 tags 词表
        let shared_tags = crate::notes::service::list_tags(&env.conn).unwrap();
        assert!(shared_tags.contains(&"资料".to_string()));
        assert!(shared_tags.contains(&"文档".to_string()));

        let txt_preview =
            read_resource_preview(&env.conn, &env.resources_dir, &txt_item.id).unwrap();
        assert_eq!(txt_preview.kind, ResourcePreviewKind::Text);
        assert_eq!(
            txt_preview.text_content.as_deref(),
            Some("# Hello\nContent")
        );

        let img_preview =
            read_resource_preview(&env.conn, &env.resources_dir, &img_item.id).unwrap();
        assert_eq!(img_preview.kind, ResourcePreviewKind::Image);
        assert_eq!(
            img_preview.data_base64.as_deref(),
            Some(encode_base64(&img_bytes).as_str())
        );

        delete_resource(&mut env.conn, &env.resources_dir, &txt_item.id).unwrap();
        assert!(!env
            .resources_dir
            .join(format!("{}.md", txt_item.id))
            .exists());
        assert_eq!(list_resources(&env.conn, None).unwrap().len(), 1);
    }

    #[test]
    fn add_from_path_imports_and_respects_category_override() {
        let mut env = setup();
        let src_dir = env._dir.path().join("inbox");
        fs::create_dir_all(&src_dir).unwrap();
        let src = src_dir.join("论文.pdf");
        fs::write(&src, b"%PDF-1.4 fake").unwrap();

        let item =
            add_resource_from_path(&mut env.conn, &env.resources_dir, &src, "论文.pdf", None)
                .unwrap();
        assert_eq!(
            item.category,
            ResourceCategory::Document,
            "pdf 自动归为文档"
        );
        assert_eq!(item.size_bytes, 13);
        assert!(env.resources_dir.join(format!("{}.pdf", item.id)).exists());
        assert_eq!(item.description, "");

        // 显式分类覆盖自动归纳
        let src2 = src_dir.join("任意.txt");
        fs::write(&src2, b"text").unwrap();
        let overridden = add_resource_from_path(
            &mut env.conn,
            &env.resources_dir,
            &src2,
            "任意.txt",
            Some(ResourceCategory::Image),
        )
        .unwrap();
        assert_eq!(overridden.category, ResourceCategory::Image);

        // 源文件缺失 → IO 错误且不落库
        assert!(add_resource_from_path(
            &mut env.conn,
            &env.resources_dir,
            &src_dir.join("缺.pdf"),
            "缺.pdf",
            None
        )
        .is_err());
        assert_eq!(list_resources(&env.conn, None).unwrap().len(), 2);
    }

    #[test]
    fn large_text_preview_exposes_stream_url_without_loading_content() {
        let mut env = setup();
        let source = env._dir.path().join("large.txt");
        fs::write(&source, vec![b'a'; MAX_TEXT_PREVIEW_BYTES + 1]).unwrap();
        let prepared =
            prepare_resource_file_from_path(&env.resources_dir, &source, None, None, None, &[])
                .unwrap();
        let item = commit_prepared_resource(&mut env.conn, prepared).unwrap();
        let url = "http://127.0.0.1:9999/resources/test?token=t";
        let preview = read_resource_preview_with_url(
            &env.conn,
            &env.resources_dir,
            &item.id,
            Some(url.to_string()),
        )
        .unwrap();
        assert_eq!(preview.kind, ResourcePreviewKind::Unsupported);
        assert_eq!(preview.preview_url.as_deref(), Some(url));
        assert!(preview.text_content.is_none());
    }

    #[test]
    fn non_uuid_resource_id_is_rejected() {
        let mut env = setup();
        let evil = "../escape";
        assert!(matches!(
            read_resource_preview(&env.conn, &env.resources_dir, evil),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            delete_resource(&mut env.conn, &env.resources_dir, evil),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            update_resource(
                &mut env.conn,
                UpdateResourceInput {
                    id: evil.to_string(),
                    name: "x".to_string(),
                    description: String::new(),
                    tags: None,
                }
            ),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            list_resource_backlinks(&env.conn, evil),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn list_resource_backlinks_returns_referencing_notes() {
        let mut env = setup();
        let res = add_resource(
            &mut env.conn,
            &env.resources_dir,
            AddResourceInput {
                name: "diagram.png".to_string(),
                mime_type: Some("image/png".to_string()),
                description: None,
                tags: vec!["架构".to_string()],
                data_base64: encode_base64(&[0x89, 0x50, 0x4E, 0x47]),
            },
        )
        .unwrap();

        assert!(list_resource_backlinks(&env.conn, &res.id)
            .unwrap()
            .is_empty());

        env.conn
            .execute(
                "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
                 VALUES ('00000000-0000-4000-8000-000000000010', 'long', '架构总览', 'draft', 1, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')",
                [],
            )
            .unwrap();
        env.conn
            .execute(
                "INSERT INTO note_resource_links (source_id, resource_id) VALUES ('00000000-0000-4000-8000-000000000010', ?1)",
                params![res.id],
            )
            .unwrap();

        let backlinks = list_resource_backlinks(&env.conn, &res.id).unwrap();
        assert_eq!(backlinks.len(), 1);
        assert_eq!(backlinks[0].title, "架构总览");
        assert_eq!(backlinks[0].kind, NoteKind::Long);
        assert_eq!(
            resource_reference_counts(&env.conn).unwrap().get(&res.id),
            Some(&1)
        );
        assert!(delete_unreferenced_resource(&mut env.conn, &env.resources_dir, &res.id).is_err());
        assert_eq!(
            list_resource_backlinks(&env.conn, &res.id).unwrap().len(),
            1
        );
    }

    #[test]
    fn pdf_preview_and_streaming_prepare_commit_work() {
        let mut env = setup();
        let src_dir = env._dir.path().join("src");
        fs::create_dir_all(&src_dir).unwrap();

        // 目录导入拒绝
        assert!(matches!(
            prepare_resource_file_from_path(&env.resources_dir, &src_dir, None, None, None, &[]),
            Err(AppError::InvalidInput(_))
        ));

        let pdf_src = src_dir.join("paper.pdf");
        let pdf_bytes = b"%PDF-1.4\n%fake-pdf".to_vec();
        fs::write(&pdf_src, &pdf_bytes).unwrap();

        let prepared = prepare_resource_file_from_path(
            &env.resources_dir,
            &pdf_src,
            None,
            None,
            Some("论文原文"),
            &["文献".to_string()],
        )
        .unwrap();
        let saved = commit_prepared_resource(&mut env.conn, prepared).unwrap();
        assert_eq!(saved.name, "paper.pdf");
        assert_eq!(saved.extension, "pdf");
        assert_eq!(saved.size_bytes, pdf_bytes.len() as i64);

        // 带 preview_url 时优先返回流式 URL
        let with_url = read_resource_preview_with_url(
            &env.conn,
            &env.resources_dir,
            &saved.id,
            Some("http://127.0.0.1:9999/resources/id?token=t".to_string()),
        )
        .unwrap();
        assert_eq!(with_url.kind, ResourcePreviewKind::Pdf);
        assert_eq!(
            with_url.preview_url.as_deref(),
            Some("http://127.0.0.1:9999/resources/id?token=t")
        );
        assert!(with_url.data_base64.is_none());

        // 无 preview_url 时小 PDF 自动回退到 Base64
        let fallback = read_resource_preview(&env.conn, &env.resources_dir, &saved.id).unwrap();
        assert_eq!(fallback.kind, ResourcePreviewKind::Pdf);
        assert_eq!(
            fallback.data_base64.as_deref(),
            Some(encode_base64(&pdf_bytes).as_str())
        );
        assert!(fallback.preview_url.is_none());
    }

    // -------------------------------------------------------------------------
    // 网页资源（URL 收藏）
    // -------------------------------------------------------------------------

    fn web_input(title: &str, url: &str) -> AddWebResourceInput {
        AddWebResourceInput {
            title: title.to_string(),
            url: url.to_string(),
            description: None,
            tags: vec![],
        }
    }

    #[test]
    fn require_valid_http_url_matrix() {
        assert_eq!(
            require_valid_http_url("  https://example.com/a?q=1  ").unwrap(),
            "https://example.com/a?q=1"
        );
        assert_eq!(
            require_valid_http_url("HTTP://EXAMPLE.COM").unwrap(),
            "HTTP://EXAMPLE.COM"
        );
        assert!(require_valid_http_url("").is_err());
        assert!(require_valid_http_url("   ").is_err());
        assert!(require_valid_http_url("ftp://example.com").is_err());
        assert!(require_valid_http_url("example.com").is_err());
        assert!(require_valid_http_url("https://exa mple.com").is_err());
        assert!(require_valid_http_url("https://a.com/x\n").is_err());
        let long = format!("https://example.com/{}", "a".repeat(3000));
        assert!(require_valid_http_url(&long).is_err());
    }

    #[test]
    fn add_web_resource_persists_metadata_with_carrier_file() {
        let mut env = setup();
        let item = add_web_resource(
            &mut env.conn,
            &env.resources_dir,
            AddWebResourceInput {
                title: " Rust 官方文档 ".to_string(),
                url: " https://doc.rust-lang.org/book/ ".to_string(),
                description: Some(" 入门必读 ".to_string()),
                tags: vec!["#rust".to_string(), "rust ".to_string(), "教程".to_string()],
            },
        )
        .unwrap();

        // 行字段：category/extension/mime/stored_name/url/source_path + 载体文件真实 hash/size
        assert_eq!(item.category, ResourceCategory::Web);
        assert_eq!(item.extension, "web");
        assert_eq!(item.mime_type, "");
        assert_eq!(item.source_path, None);
        assert_eq!(item.url, "https://doc.rust-lang.org/book/");
        assert_eq!(item.name, "Rust 官方文档");
        assert_eq!(item.description, "入门必读");
        assert_eq!(item.tags, vec!["rust".to_string(), "教程".to_string()]);

        // 载体文件存在且内容为 JSON（url + version）
        let carrier_path = env.resources_dir.join(format!("{}.web", item.id));
        assert!(carrier_path.exists(), "应落盘载体文件");
        let raw = fs::read_to_string(&carrier_path).unwrap();
        assert!(raw.contains(r#""url":"https://doc.rust-lang.org/book/""#), "{raw}");
        assert!(raw.contains(r#""version":1"#), "{raw}");
        // sha256/size 与载体文件真实值一致
        assert_eq!(item.sha256, files::sha256_hex(raw.as_bytes()));
        assert_eq!(item.size_bytes, raw.len() as i64);
        assert_eq!(
            fs::read_dir(&env.resources_dir).unwrap().count(),
            1,
            "只应有一个载体文件、无 .tmp 残留"
        );

        // 落库值与返回值一致（stored_name / sha256 / size / tags_json / url）
        let (stored, url, tags_json, sha, size): (String, String, String, String, i64) = env
            .conn
            .query_row(
                "SELECT stored_name, url, tags_json, sha256, size_bytes FROM resources WHERE id = ?1",
                params![item.id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(stored, format!("{}.web", item.id));
        assert_eq!(url, "https://doc.rust-lang.org/book/");
        assert_eq!(tags_json, r#"["rust","教程"]"#);
        assert_eq!(sha, item.sha256);
        assert_eq!(size, item.size_bytes);

        // 标签写入全局共享词表
        let shared = crate::notes::service::list_tags(&env.conn).unwrap();
        assert!(shared.contains(&"rust".to_string()));
        assert!(shared.contains(&"教程".to_string()));

        // 标题/网址校验
        assert!(matches!(
            add_web_resource(&mut env.conn, &env.resources_dir, web_input("  ", "https://a.com")),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            add_web_resource(&mut env.conn, &env.resources_dir, web_input("标题", "  ")),
            Err(AppError::InvalidInput(_))
        ));

        // web 行也进列表与反链查询（list/backlinks 复用）
        assert_eq!(list_resources(&env.conn, None).unwrap().len(), 1);
        assert!(list_resource_backlinks(&env.conn, &item.id)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn add_web_resource_rejects_invalid_url_without_writing_rows() {
        let mut env = setup();
        let overlong = format!("https://a.com/{}", "x".repeat(3000));
        for bad in [
            "",
            "   ",
            "ftp://example.com/file",
            "javascript:alert(1)",
            "https://exa mple.com",
            overlong.as_str(),
        ] {
            let result = add_web_resource(&mut env.conn, &env.resources_dir, web_input("标题", bad));
            assert!(
                matches!(result, Err(AppError::InvalidInput(_))),
                "非法网址应被拒绝: {bad:?}"
            );
        }
        let count: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM resources", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0, "校验失败不应写入任何行");
        assert_eq!(
            fs::read_dir(&env.resources_dir).unwrap().count(),
            0,
            "校验失败不应产生任何载体文件"
        );
    }

    #[test]
    fn update_web_resource_changes_fields_and_keeps_tags_when_none() {
        let mut env = setup();
        let item = add_web_resource(
            &mut env.conn,
            &env.resources_dir,
            AddWebResourceInput {
                title: "旧标题".to_string(),
                url: "https://old.example.com".to_string(),
                description: Some("旧备注".to_string()),
                tags: vec!["资料".to_string()],
            },
        )
        .unwrap();
        let carrier_path = env.resources_dir.join(format!("{}.web", item.id));
        let old_sha = item.sha256.clone();

        // tags = None：保留旧标签，标题/网址/备注照常更新
        let kept = update_web_resource(
            &mut env.conn,
            &env.resources_dir,
            UpdateWebResourceInput {
                id: item.id.clone(),
                title: "新标题".to_string(),
                url: "https://new.example.com/page".to_string(),
                description: "新备注".to_string(),
                tags: None,
            },
        )
        .unwrap();
        assert_eq!(kept.name, "新标题");
        assert_eq!(kept.url, "https://new.example.com/page");
        assert_eq!(kept.description, "新备注");
        assert_eq!(kept.tags, vec!["资料".to_string()]);
        assert_ne!(
            kept.updated_at, item.created_at,
            "update 应刷新 updated_at"
        );
        // url 变化 → 载体文件原子重写、hash 变化（同步拾取依据）
        let raw = fs::read_to_string(&carrier_path).unwrap();
        assert!(raw.contains("https://new.example.com/page"), "{raw}");
        assert_ne!(kept.sha256, old_sha, "载体文件 hash 应随 url 更新");
        assert_eq!(kept.sha256, files::sha256_hex(raw.as_bytes()));
        assert_eq!(kept.size_bytes, raw.len() as i64);

        // tags 显式给出：全量替换并写共享词表
        let replaced = update_web_resource(
            &mut env.conn,
            &env.resources_dir,
            UpdateWebResourceInput {
                id: item.id.clone(),
                title: "新标题".to_string(),
                url: "https://new.example.com/page".to_string(),
                description: "新备注".to_string(),
                tags: Some(vec!["#收藏".to_string(), " 收藏 ".to_string()]),
            },
        )
        .unwrap();
        assert_eq!(replaced.tags, vec!["收藏".to_string()]);
        let shared = crate::notes::service::list_tags(&env.conn).unwrap();
        assert!(shared.contains(&"收藏".to_string()));

        // 空标题 / 非法网址拒绝
        assert!(matches!(
            update_web_resource(
                &mut env.conn,
                &env.resources_dir,
                UpdateWebResourceInput {
                    id: item.id.clone(),
                    title: String::new(),
                    url: "https://new.example.com/page".to_string(),
                    description: String::new(),
                    tags: None,
                }
            ),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            update_web_resource(
                &mut env.conn,
                &env.resources_dir,
                UpdateWebResourceInput {
                    id: item.id.clone(),
                    title: "标题".to_string(),
                    url: "ftp://nope.example.com".to_string(),
                    description: String::new(),
                    tags: None,
                }
            ),
            Err(AppError::InvalidInput(_))
        ));

        // 目标不存在 → ResourceNotFound
        assert!(matches!(
            update_web_resource(
                &mut env.conn,
                &env.resources_dir,
                UpdateWebResourceInput {
                    id: "00000000-0000-4000-8000-000000000099".to_string(),
                    title: "标题".to_string(),
                    url: "https://a.com".to_string(),
                    description: String::new(),
                    tags: None,
                }
            ),
            Err(AppError::ResourceNotFound(_))
        ));

        // 文件型资料不允许走 web 更新通道
        let file_item = add_resource(
            &mut env.conn,
            &env.resources_dir,
            AddResourceInput {
                name: "readme.md".to_string(),
                mime_type: None,
                description: None,
                tags: vec![],
                data_base64: encode_base64(b"hello"),
            },
        )
        .unwrap();
        assert!(matches!(
            update_web_resource(
                &mut env.conn,
                &env.resources_dir,
                UpdateWebResourceInput {
                    id: file_item.id.clone(),
                    title: "标题".to_string(),
                    url: "https://a.com".to_string(),
                    description: String::new(),
                    tags: None,
                }
            ),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn web_resource_delete_and_file_guards() {
        let mut env = setup();
        let item =
            add_web_resource(&mut env.conn, &env.resources_dir, web_input("网页", "https://a.com"))
                .unwrap();
        let carrier_path = env.resources_dir.join(format!("{}.web", item.id));
        assert!(carrier_path.exists());

        // web 行调用 open / preview → InvalidInput，且不 panic（载体文件不作为内容打开）
        assert!(matches!(
            open_resource(&env.conn, &env.resources_dir, &item.id),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            read_resource_preview(&env.conn, &env.resources_dir, &item.id),
            Err(AppError::InvalidInput(_))
        ));
        // reveal / resolve / read_resource_with_path 走 query_resource_with_path 兜底
        assert!(matches!(
            read_resource_with_path(&env.conn, &env.resources_dir, &item.id),
            Err(AppError::InvalidInput(_))
        ));

        // 被笔记引用时 delete_unreferenced_resource 拒绝
        env.conn
            .execute(
                "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
                 VALUES ('00000000-0000-4000-8000-000000000011', 'card', '引用笔记', 'draft', 1, 'x', 'x')",
                [],
            )
            .unwrap();
        env.conn
            .execute(
                "INSERT INTO note_resource_links (source_id, resource_id) VALUES ('00000000-0000-4000-8000-000000000011', ?1)",
                params![item.id],
            )
            .unwrap();
        assert!(delete_unreferenced_resource(&mut env.conn, &env.resources_dir, &item.id).is_err());
        assert_eq!(list_resources(&env.conn, None).unwrap().len(), 1);
        assert!(carrier_path.exists());

        // 删除未被引用条目：删行 + 删载体文件，无残留
        env.conn
            .execute(
                "DELETE FROM note_resource_links WHERE resource_id = ?1",
                params![item.id],
            )
            .unwrap();
        delete_resource(&mut env.conn, &env.resources_dir, &item.id).unwrap();
        assert_eq!(list_resources(&env.conn, None).unwrap().len(), 0);
        assert!(!carrier_path.exists(), "载体文件应随行删除");
        assert_eq!(
            fs::read_dir(&env.resources_dir).unwrap().count(),
            0,
            "不应有 .tmp 残留"
        );
    }

    #[test]
    fn heal_legacy_web_resources_writes_carrier_and_fixes_row() {
        let mut env = setup();
        // 造旧格式 web 行：stored_name = web-<uuid>、sha256/size 为空、无载体文件
        env.conn
            .execute(
                "INSERT INTO resources \
                 (id, name, stored_name, extension, mime_type, size_bytes, sha256, category, description, tags_json, created_at, updated_at, url) \
                 VALUES ('00000000-0000-4000-8000-00000000abcd', '旧网页', 'web-00000000-0000-4000-8000-00000000abcd', \
                 'web', '', 0, '', 'web', '', '[]', 'x', 'x', 'https://legacy.example.com')",
                [],
            )
            .unwrap();

        let healed = heal_legacy_web_resources(&mut env.conn, &env.resources_dir).unwrap();
        assert_eq!(healed, 1);

        // 载体文件按行数据生成
        let carrier_path = env
            .resources_dir
            .join("00000000-0000-4000-8000-00000000abcd.web");
        assert!(carrier_path.exists(), "自愈应补写载体文件");
        let raw = fs::read_to_string(&carrier_path).unwrap();
        assert!(raw.contains("https://legacy.example.com"), "{raw}");

        // 行修正：stored_name/sha256/size 与载体文件一致
        let (stored, sha, size): (String, String, i64) = env
            .conn
            .query_row(
                "SELECT stored_name, sha256, size_bytes FROM resources WHERE id = '00000000-0000-4000-8000-00000000abcd'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(stored, "00000000-0000-4000-8000-00000000abcd.web");
        assert_eq!(sha, files::sha256_hex(raw.as_bytes()));
        assert_eq!(size, raw.len() as i64);

        // 幂等：再次运行无新增
        let healed_again =
            heal_legacy_web_resources(&mut env.conn, &env.resources_dir).unwrap();
        assert_eq!(healed_again, 0);
    }

    #[test]
    fn list_resources_filters_web_category() {
        let mut env = setup();
        let web =
            add_web_resource(&mut env.conn, &env.resources_dir, web_input("网页", "https://a.com"))
                .unwrap();
        let file_item = add_resource(
            &mut env.conn,
            &env.resources_dir,
            AddResourceInput {
                name: "readme.md".to_string(),
                mime_type: None,
                description: None,
                tags: vec![],
                data_base64: encode_base64(b"# doc"),
            },
        )
        .unwrap();

        let web_only = list_resources(&env.conn, Some(ResourceCategory::Web)).unwrap();
        assert_eq!(web_only.len(), 1);
        assert_eq!(web_only[0].id, web.id);
        assert_eq!(web_only[0].category, ResourceCategory::Web);
        assert_eq!(web_only[0].url, "https://a.com");

        // 文件型资料 url 恒为空串
        let all = list_resources(&env.conn, None).unwrap();
        assert_eq!(all.len(), 2);
        for entry in &all {
            if entry.id == file_item.id {
                assert_eq!(entry.url, "", "文件型资料 url 应为空串");
            }
        }
    }

    #[test]
    fn extract_html_title_matrix() {
        // 基本 title：首尾空白去除
        assert_eq!(
            extract_html_title("<html><head><title>  Rust 官方文档  </title></head></html>"),
            Some("Rust 官方文档".to_string())
        );
        // 大小写混合标签 + 多行内容 + 连续空白折叠
        assert_eq!(
            extract_html_title("<HEAD><TITLE>\n注意力\n  机制\t综述</TITLE></HEAD>"),
            Some("注意力 机制 综述".to_string())
        );
        // 实体解码 + 数字实体
        assert_eq!(
            extract_html_title(
                "<title>A &amp; B &lt;C&gt; &quot;D&quot; &#39;E&#39;&nbsp;F &#20013;</title>"
            ),
            Some("A & B <C> \"D\" 'E' F 中".to_string())
        );
        // 非法数字实体（超 Unicode 码点）保留原文
        assert_eq!(
            extract_html_title("<title>x &#999999999999; y</title>"),
            Some("x &#999999999999; y".to_string())
        );
        // 无 title → og:title 回退（property 在前）
        assert_eq!(
            extract_html_title(
                "<html><head><meta property=\"og:title\" content=\"开源指南\"><title/></head></html>"
            ),
            Some("开源指南".to_string())
        );
        // og:title：content 在前、单引号属性
        assert_eq!(
            extract_html_title("<meta content='内容优先' property='og:title'><title>  </title>"),
            Some("内容优先".to_string())
        );
        // 无 title 且无 og:title → None
        assert_eq!(
            extract_html_title("<html><body>没有标题</body></html>"),
            None
        );
        // title 为空/纯空白 → None
        assert_eq!(extract_html_title("<title></title>"), None);
        assert_eq!(extract_html_title("<title>   </title>"), None);
        // 超长截断到 200 字符
        let long_title = "字".repeat(300);
        let extracted = extract_html_title(&format!("<title>{long_title}</title>"));
        assert_eq!(extracted.as_ref().map(|s| s.chars().count()), Some(200));
    }

    #[test]
    fn fetch_web_page_title_rejects_invalid_url() {
        // 网络路径不写自动化测试；仅断言 URL 校验先行（违规 → InvalidInput，
        // 校验分支第一次 poll 即 Ready，用 noop waker 直接驱动）
        let mut pinned = Box::pin(fetch_web_page_title("ftp://example.com".to_string()));
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        let result = std::future::Future::poll(pinned.as_mut(), &mut cx);
        match result {
            std::task::Poll::Ready(Err(AppError::InvalidInput(_))) => {}
            other => panic!("非法网址应立即返回 InvalidInput，实际: {other:?}"),
        }
    }
}
