//! Excalidraw 官方素材市场 catalog 拉取、缓存、过滤与素材库下载（design.md §7）。
//!
//! 数据端点（2026-12-02 实测，Windows / Git Bash curl）：
//! `https://libraries.excalidraw.com/libraries.json` → HTTP 200，顶层为
//! JSON 数组（232 条目），单条样例字段：
//!
//! ```json
//! {
//!   "name": "R Icons",
//!   "description": "R and RStudio icons.",
//!   "authors": [{ "name": "Jumping Rivers", "url": "https://www.jumpingrivers.com" }],
//!   "source": "jumpingrivers/r.excalidrawlib",
//!   "preview": "jumpingrivers/r.png",
//!   "created": "2021-08-22",
//!   "updated": "2021-08-22",
//!   "version": 1,
//!   "id": "6TGNPXCpuVy"
//! }
//! ```
//!
//! `source` 是相对路径（全部以 `.excalidrawlib` 结尾）；站点 `script.js` 在
//! source 前拼 `libraries/` 前缀得到下载地址，即
//! `https://libraries.excalidraw.com/libraries/<source>`（实测 HTTP 200，
//! 内容为旧格式 `{"type":"excalidrawlib","library":[[…]]}` 合法库 JSON）。
//! 约 56 条目缺 `id` 字段（回退用 source 代替）；官方 catalog 无 `tags`
//! 字段（过滤仍按契约保留 tags 维度，缺失按空数组处理）。
//!
//! - 内存 TTL 缓存（10 分钟，`Mutex<Option<(Instant, Vec<CatalogEntry>)>>`）；
//! - 仅 `excallibs_search` / `excallibs_download` 命令执行时联网，应用启动不拉取；
//! - 字段映射防御式：catalog 字段缺失不 panic（source 缺失条目跳过，其余回退）。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::error::{AppError, AppResult};

/// 官方素材市场 catalog 数据端点（实测有效）。
pub const CATALOG_URL: &str = "https://libraries.excalidraw.com/libraries.json";
/// 素材库文件下载地址前缀（catalog `source` 相对路径拼在此之后）。
pub const LIBRARY_DOWNLOAD_BASE: &str = "https://libraries.excalidraw.com/libraries/";

/// 拉取超时（含连接超时）。
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// catalog 内存缓存 TTL（10 分钟）。
const CACHE_TTL: Duration = Duration::from_secs(600);
/// 空查询返回条目上限。
const EMPTY_QUERY_LIMIT: usize = 50;

// ---------------------------------------------------------------------------
// IPC 载荷（camelCase，契约冻结 design.md §7）
// ---------------------------------------------------------------------------

/// 素材市场搜索结果条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    /// catalog `id`（部分条目缺失 → 回退 source 路径，保证前端可用作 key）。
    pub id: String,
    pub name: String,
    /// catalog 无该字段时为空串。
    pub description: String,
    /// 完整下载地址（`LIBRARY_DOWNLOAD_BASE` + source）。
    pub source_url: String,
    /// catalog 实际无 tags 字段；契约保留，缺失按空数组。
    pub tags: Vec<String>,
}

/// `excallibs_search` 返回包裹。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub items: Vec<CatalogEntry>,
}

// ---------------------------------------------------------------------------
// catalog 解析与过滤（纯函数，单测不联网）
// ---------------------------------------------------------------------------

/// 从条目对象提取非空字符串字段。
fn nonempty_str(entry: &serde_json::Value, key: &str) -> Option<String> {
    entry
        .get(key)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// source 相对路径 → 展示名兜底：`a/b.excalidrawlib` → `b`。
fn name_from_source(source: &str) -> String {
    source
        .rsplit('/')
        .next()
        .unwrap_or(source)
        .strip_suffix(".excalidrawlib")
        .filter(|stem| !stem.is_empty())
        .unwrap_or(source)
        .to_string()
}

/// 解析 catalog JSON 文本（防御式字段映射）：
/// - 顶层必须为数组，否则 `InvalidInput`；
/// - `source` 缺失/为空的条目跳过（无下载地址不可用）；
/// - `id` 缺失回退 source；`name` 缺失回退 source stem；
///   `description` 缺失为空串；`tags` 缺失/类型不符为空数组。
pub fn parse_catalog(text: &str) -> AppResult<Vec<CatalogEntry>> {
    let value = serde_json::from_str::<serde_json::Value>(text.trim())
        .map_err(|err| AppError::Excallib(format!("素材市场目录不是合法 JSON（{err}）")))?;
    let list = value
        .as_array()
        .ok_or_else(|| AppError::Excallib("素材市场目录顶层不是 JSON 数组".to_string()))?;
    let mut out = Vec::with_capacity(list.len());
    for entry in list {
        let Some(source) = nonempty_str(entry, "source") else {
            continue;
        };
        let id = nonempty_str(entry, "id").unwrap_or_else(|| source.clone());
        let name = nonempty_str(entry, "name").unwrap_or_else(|| name_from_source(&source));
        let description = entry
            .get("description")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string();
        let tags = entry
            .get("tags")
            .and_then(serde_json::Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::trim).filter(|s| !s.is_empty()))
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        out.push(CatalogEntry {
            id,
            name,
            description,
            source_url: format!("{LIBRARY_DOWNLOAD_BASE}{source}"),
            tags,
        });
    }
    Ok(out)
}

/// 按 query 过滤：name / description / tags 大小写不敏感包含匹配；
/// query 为空（或纯空白）返回前 `EMPTY_QUERY_LIMIT` 条。
pub fn filter_entries(entries: &[CatalogEntry], query: &str) -> Vec<CatalogEntry> {
    let query = query.trim();
    if query.is_empty() {
        return entries.iter().take(EMPTY_QUERY_LIMIT).cloned().collect();
    }
    let needle = query.to_lowercase();
    entries
        .iter()
        .filter(|entry| {
            entry.name.to_lowercase().contains(&needle)
                || entry.description.to_lowercase().contains(&needle)
                || entry
                    .tags
                    .iter()
                    .any(|tag| tag.to_lowercase().contains(&needle))
        })
        .cloned()
        .collect()
}

// ---------------------------------------------------------------------------
// 网络拉取（reqwest，picgo/client.rs Client 构建先例）与 TTL 缓存
// ---------------------------------------------------------------------------

fn build_client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .connect_timeout(CONNECT_TIMEOUT)
        .build()
        .map_err(|err| AppError::Excallib(format!("初始化 HTTP 客户端失败: {err}")))
}

async fn fetch_text(url: &str) -> AppResult<String> {
    let client = build_client()?;
    let response = client.get(url).send().await.map_err(|err| {
        let reason = if err.is_timeout() {
            "请求超时".to_string()
        } else {
            format!("{err}")
        };
        AppError::Excallib(format!("连接素材市场（{url}）失败：{reason}"))
    })?;
    if !response.status().is_success() {
        return Err(AppError::Excallib(format!(
            "拉取素材市场数据（{url}）失败：HTTP {}",
            response.status()
        )));
    }
    response
        .text()
        .await
        .map_err(|err| AppError::Excallib(format!("读取素材市场响应失败: {err}")))
}

/// catalog 内存 TTL 缓存（Tauri managed state）。
pub struct CatalogCache {
    inner: Mutex<Option<(Instant, Vec<CatalogEntry>)>>,
}

impl CatalogCache {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }
}

impl Default for CatalogCache {
    fn default() -> Self {
        Self::new()
    }
}

/// 搜索素材市场：缓存命中（10 分钟内）直接过滤，过期/为空则联网重拉。
pub async fn search_catalog(cache: &CatalogCache, query: &str) -> AppResult<Vec<CatalogEntry>> {
    let cached = {
        let guard = cache
            .inner
            .lock()
            .map_err(|_| AppError::Storage("素材目录缓存不可用（锁已被污染）".to_string()))?;
        match guard.as_ref() {
            Some((at, entries)) if at.elapsed() < CACHE_TTL => Some(entries.clone()),
            _ => None,
        }
    };
    let entries = match cached {
        Some(entries) => entries,
        None => {
            let fresh = parse_catalog(&fetch_text(CATALOG_URL).await?)?;
            let mut guard = cache
                .inner
                .lock()
                .map_err(|_| AppError::Storage("素材目录缓存不可用（锁已被污染）".to_string()))?;
            *guard = Some((Instant::now(), fresh.clone()));
            fresh
        }
    };
    Ok(filter_entries(&entries, query))
}

/// 下载素材库文件：仅允许 http(s) URL，返回响应原文（合法性校验在
/// store 落盘前做，design.md §7：内容解析校验后才落盘）。
pub async fn fetch_library(url: &str) -> AppResult<String> {
    let url = url.trim();
    let lowered = url.to_ascii_lowercase();
    if !lowered.starts_with("https://") && !lowered.starts_with("http://") {
        return Err(AppError::InvalidInput(format!(
            "素材库下载地址必须是 http(s) URL：{url}"
        )));
    }
    fetch_text(url).await
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---- parse_catalog：防御式字段映射 ----
    #[test]
    fn parse_catalog_maps_fields_and_skips_unusable_entries() {
        let mock = r#"[
            {
                "name": "R Icons",
                "description": "R and RStudio icons.",
                "source": "jumpingrivers/r.excalidrawlib",
                "id": "6TGNPXCpuVy",
                "authors": [{ "name": "Jumping Rivers", "url": "https://example.com" }]
            },
            { "source": "lipis/polygons.excalidrawlib" },
            { "name": "无 source 条目", "description": "应被跳过" },
            { "source": "", "name": "空 source 同样跳过" },
            { "name": "带 tags 与空白字段", "source": "a/b.excalidrawlib", "tags": ["  图标 ", "", 42] },
            "非对象条目应跳过"
        ]"#;
        let entries = parse_catalog(mock).unwrap();
        assert_eq!(entries.len(), 3, "缺 source 与非对象条目跳过");

        let first = &entries[0];
        assert_eq!(first.id, "6TGNPXCpuVy");
        assert_eq!(first.name, "R Icons");
        assert_eq!(first.description, "R and RStudio icons.");
        assert_eq!(
            first.source_url,
            "https://libraries.excalidraw.com/libraries/jumpingrivers/r.excalidrawlib",
            "sourceUrl = 前缀 + source 相对路径"
        );
        assert!(first.tags.is_empty(), "官方 catalog 无 tags 字段");

        let second = &entries[1];
        assert_eq!(
            second.id, "lipis/polygons.excalidrawlib",
            "id 缺失回退 source"
        );
        assert_eq!(second.name, "polygons", "name 缺失回退 source stem");
        assert_eq!(second.description, "", "description 缺失为空串");
        assert!(second.tags.is_empty());

        let third = &entries[2];
        assert_eq!(third.name, "带 tags 与空白字段");
        assert_eq!(
            third.tags,
            vec!["图标".to_string()],
            "tags 过滤空白项与非字符串"
        );
    }

    #[test]
    fn parse_catalog_rejects_invalid_payloads() {
        let err = parse_catalog("<html>Not Found</html>").unwrap_err();
        assert!(matches!(err, AppError::Excallib(_)));
        let err = parse_catalog(r#"{"name": "对象顶层"}"#).unwrap_err();
        assert!(matches!(err, AppError::Excallib(_)), "顶层非数组拒绝");
        let err = parse_catalog("不是 JSON").unwrap_err();
        assert!(matches!(err, AppError::Excallib(_)));
        // 空数组合法
        assert!(parse_catalog("[]").unwrap().is_empty());
    }

    // ---- filter_entries：大小写不敏感包含过滤 + 空查询前 50 ----
    fn sample_entries() -> Vec<CatalogEntry> {
        vec![
            CatalogEntry {
                id: "1".to_string(),
                name: "UML Shapes".to_string(),
                description: "Unified Modeling Language symbols".to_string(),
                source_url: "https://libraries.excalidraw.com/libraries/a/uml.excalidrawlib"
                    .to_string(),
                tags: vec!["图表".to_string()],
            },
            CatalogEntry {
                id: "2".to_string(),
                name: "AWS Icons".to_string(),
                description: "Amazon Web Services architecture icons".to_string(),
                source_url: "https://libraries.excalidraw.com/libraries/b/aws.excalidrawlib"
                    .to_string(),
                tags: vec![],
            },
            CatalogEntry {
                id: "3".to_string(),
                name: "流程图箭头".to_string(),
                description: "基础箭头与连线".to_string(),
                source_url: "https://libraries.excalidraw.com/libraries/c/arrows.excalidrawlib"
                    .to_string(),
                tags: vec!["UML-legacy".to_string()],
            },
        ]
    }

    #[test]
    fn filter_matches_name_description_and_tags_case_insensitive() {
        let entries = sample_entries();
        // name 匹配（大小写不敏感）
        let hits = filter_entries(&entries, "uml shapes");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "1");
        // description 匹配
        let hits = filter_entries(&entries, "amazon web");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "2");
        // tags 匹配
        let hits = filter_entries(&entries, "图表");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "1");
        let hits = filter_entries(&entries, "uml-LEGACY");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "3");
        // 多字段命中不去重
        assert_eq!(filter_entries(&entries, "uml").len(), 2);
        // 无命中
        assert!(filter_entries(&entries, "不存在").is_empty());
        // 纯空白查询按空查询处理
        assert_eq!(filter_entries(&entries, "   ").len(), 3);
    }

    #[test]
    fn empty_query_returns_at_most_first_50() {
        let entries: Vec<CatalogEntry> = (0..60)
            .map(|i| CatalogEntry {
                id: i.to_string(),
                name: format!("库{i}"),
                description: String::new(),
                source_url: format!(
                    "https://libraries.excalidraw.com/libraries/x/{i}.excalidrawlib"
                ),
                tags: vec![],
            })
            .collect();
        let hits = filter_entries(&entries, "");
        assert_eq!(hits.len(), EMPTY_QUERY_LIMIT, "空查询返回前 50 条");
        assert_eq!(hits[0].id, "0");
        assert_eq!(hits[49].id, "49");
    }

    // ---- fetch_library：URL scheme 校验（纯校验分支，不联网）----
    #[test]
    fn fetch_library_rejects_non_http_schemes() {
        // async 函数经 `tauri::async_runtime::block_on` 执行（picgo/client.rs 先例）
        for bad in [
            "file:///C:/Windows/system32/config",
            "ftp://example.com/lib.excalidrawlib",
            "javascript:alert(1)",
            "  ",
            "/libraries/foo.excalidrawlib",
        ] {
            let err = tauri::async_runtime::block_on(fetch_library(bad)).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
    }
}
