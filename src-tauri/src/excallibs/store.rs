//! Excalidraw 素材库存储：`<root>/excalidraw-libs/<库名>.excalidrawlib` 落盘与
//! 文件名安全过滤（design.md §7，D8/D9）。
//!
//! - 文件名 sanitize 复用 `sketches::store` 同思路（Windows 保留字符/设备名、
//!   `.`/`..`、控制字符、首尾空白），扩展名按 `.excalidrawlib` 处理；
//!   sanitize 后为空回退「素材库」；下载重名自动追加 `-2`、`-3`…；
//! - 落盘前必须先通过 excalidrawlib 合法性校验（serde_json 解析 + 已知形态
//!   归并成功），拒绝 HTML 错误页等非库内容；正文按下载原文原样落盘；
//! - 官方库 JSON 形态兼容（防御式）：新格式 `{libraries:[{libraryItems:[…]}]}`、
//!   `{libraryItems:[…]}`、旧格式 `{library:[[…]]}`（libraries.excalidraw.com
//!   托管文件实测形态）与顶层 `[…]`；
//! - list 读取容错：损坏/非库文件按 name=文件名 stem、itemCount=0 兜底
//!   （文件保持可见可删，不阻断列表）；
//! - v1 不接入 sync（D9：excalidraw-libs/ 为第三方素材缓存，不入同步清单）；
//!   目录移动迁移走库根全量递归拷贝，天然随迁。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::storage::files;

/// 库名兜底值：下载 name 清洗后为空时使用。
pub const DEFAULT_LIB_NAME: &str = "素材库";

/// 库目录：`<root>/excalidraw-libs/`（不入 sync scan，D9）。
pub fn libs_dir(root: &Path) -> PathBuf {
    root.join("excalidraw-libs")
}

/// 文件名禁止字符（Windows 保留字符集，与 sketches::store 对位）。
const FORBIDDEN_CHARS: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];
/// Windows 保留设备名（不区分大小写），不可作为库名。
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

// ---------------------------------------------------------------------------
// IPC 载荷（camelCase，前端 lib/api.ts / types.ts 按此镜像；契约冻结 design.md §7）
// ---------------------------------------------------------------------------

/// 已下载素材库列表项。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcallibListItem {
    pub file_name: String,
    /// 库内 `name` 字段（顶层或首个条目），缺省回退文件名 stem。
    pub name: String,
    /// 归并后的库条目数（损坏文件为 0）。
    pub item_count: usize,
}

/// 下载入参：`url` 为素材市场条目下载地址（http(s)），`name` 为展示名
/// （sanitize 后作文件名 stem，冲突自动 `-2`）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadLibInput {
    pub url: String,
    pub name: String,
}

/// 下载结果：最终文件名（不含扩展名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadLibResult {
    pub file_name: String,
}

/// 删除结果：文件不存在时 `deleted = false`（幂等，不报错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteLibResult {
    pub deleted: bool,
}

// ---------------------------------------------------------------------------
// 文件名安全（sanitize 思路复用 sketches::store）
// ---------------------------------------------------------------------------

/// 文件名安全过滤（禁 `/\:*?"<>|` 与控制字符、首尾空白、`.`/`..`、
/// Windows 保留设备名；结尾 `.excalidrawlib` 剥除避免双扩展名）。
///
/// 清洗后为空 → 返回 `DEFAULT_LIB_NAME`；含非法字符 → `Err(InvalidInput)`。
pub fn sanitize_lib_name(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    // 容忍调用方把扩展名一起传来
    let trimmed = trimmed
        .strip_suffix(".excalidrawlib")
        .unwrap_or(trimmed)
        .trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_LIB_NAME.to_string());
    }
    for ch in trimmed.chars() {
        if FORBIDDEN_CHARS.contains(&ch) {
            return Err(AppError::InvalidInput(format!(
                "素材库名不能包含 \\ / : * ? \" < > | 等字符（命中「{ch}」）"
            )));
        }
        if ch.is_control() {
            return Err(AppError::InvalidInput(
                "素材库名不能包含控制字符".to_string(),
            ));
        }
    }
    if trimmed == "." || trimmed == ".." {
        return Err(AppError::InvalidInput("素材库名不能是 . 或 ..".to_string()));
    }
    if RESERVED_NAMES
        .iter()
        .any(|n| n.eq_ignore_ascii_case(trimmed))
    {
        return Err(AppError::InvalidInput(format!(
            "素材库名「{trimmed}」是系统保留名，请更换"
        )));
    }
    Ok(trimmed.to_string())
}

/// 库文件路径：`<dir>/<stem>.excalidrawlib`。
fn lib_path(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.excalidrawlib"))
}

/// 目标名冲突时自动追加 `-2`、`-3`… 后缀。
fn unique_file_name(dir: &Path, stem: &str) -> String {
    let mut candidate = stem.to_string();
    let mut n = 2;
    while lib_path(dir, &candidate).exists() {
        candidate = format!("{stem}-{n}");
        n += 1;
    }
    candidate
}

/// 从目录项提取库 stem：仅接受 `<stem>.excalidrawlib`（`*.tmp` 天然不匹配）。
fn lib_stem(file_name: &std::ffi::OsStr) -> Option<String> {
    let name = file_name.to_string_lossy();
    let stem = name.strip_suffix(".excalidrawlib")?;
    if stem.is_empty() {
        return None;
    }
    Some(stem.to_string())
}

// ---------------------------------------------------------------------------
// excalidrawlib JSON 解析与归并（防御式：字段缺失不 panic）
// ---------------------------------------------------------------------------

/// 归并统计库条目数（每种已知形态逐条目计数 1）：
/// - 顶层 `[…]`（条目数组，元素组或条目对象）；
/// - `{ libraryItems: […] }`；
/// - `{ library: […] }`（旧格式，条目为元素数组；libraries.excalidraw.com 托管文件实测形态）；
/// - `{ libraries: […] }`（新格式包裹层，条目对象内含 `libraryItems`，无则按 1 计）。
///
/// 不属于任何已知形态 → `None`（合法性校验据此拒绝）。
fn count_library_items(value: &serde_json::Value) -> Option<usize> {
    if let Some(list) = value.as_array() {
        return Some(list.len());
    }
    let obj = value.as_object()?;
    if let Some(libs) = obj.get("libraries").and_then(serde_json::Value::as_array) {
        let mut total = 0usize;
        for lib in libs {
            match lib
                .get("libraryItems")
                .and_then(serde_json::Value::as_array)
            {
                Some(items) => total += items.len(),
                // 防御：无 libraryItems 的包裹条目本身视为一项
                None => total += 1,
            }
        }
        return Some(total);
    }
    for key in ["libraryItems", "library"] {
        if let Some(items) = obj.get(key).and_then(serde_json::Value::as_array) {
            return Some(items.len());
        }
    }
    None
}

/// 已知形态下首个条目数组（供名称提取）。
fn first_items_array(value: &serde_json::Value) -> Option<&Vec<serde_json::Value>> {
    match value {
        serde_json::Value::Array(list) => Some(list),
        serde_json::Value::Object(obj) => {
            for key in ["libraryItems", "library"] {
                if let Some(items) = obj.get(key).and_then(serde_json::Value::as_array) {
                    return Some(items);
                }
            }
            obj.get("libraries")
                .and_then(serde_json::Value::as_array)
                .and_then(|libs| libs.first())
                .and_then(|lib| lib.get("libraryItems"))
                .and_then(serde_json::Value::as_array)
        }
        _ => None,
    }
}

/// 库名称提取（宽松）：顶层 `name` 字段 → 首个条目 `name` 字段 →
/// `None`（调用方回退文件名 stem）。
fn extract_library_name(value: &serde_json::Value) -> Option<String> {
    let top = value
        .get("name")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(name) = top {
        return Some(name.to_string());
    }
    first_items_array(value)?.iter().find_map(|item| {
        item.get("name")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}

/// 解析库文件文本 → `(库内名称, 条目数)`；JSON 解析失败或不属于已知
/// 形态返回 `None`（下载校验据此拒绝，list 据此容错兜底）。
fn parse_library_summary(raw: &str) -> Option<(Option<String>, usize)> {
    let value = serde_json::from_str::<serde_json::Value>(raw.trim()).ok()?;
    let count = count_library_items(&value)?;
    Some((extract_library_name(&value), count))
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/// 惰性创建 excalidraw-libs 目录（首次 list / download 时调用；
/// 启动 setup 不建目录，区别于 sketches）。
pub fn ensure_dir(dir: &Path) -> AppResult<()> {
    fs::create_dir_all(dir)?;
    Ok(())
}

/// 列出全部已下载素材库（按文件名排序）。
/// 损坏/非库文件容错：name = 文件名 stem、itemCount = 0（保持可见可删）。
pub fn list_libs(dir: &Path) -> AppResult<Vec<ExcallibListItem>> {
    ensure_dir(dir)?;
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(stem) = lib_stem(entry.file_name().as_os_str()) else {
            continue;
        };
        let (name, item_count) = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| parse_library_summary(&raw))
            .map(|(name, count)| (name.unwrap_or_else(|| stem.clone()), count))
            .unwrap_or_else(|| (stem.clone(), 0));
        out.push(ExcallibListItem {
            file_name: stem,
            name,
            item_count,
        });
    }
    out.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    Ok(out)
}

/// 保存下载的素材库：name sanitize + `-2` 去重；`raw` 必须先通过
/// excalidrawlib 合法性校验（不合法拒绝且不落盘），正文按原文原样落盘
/// （tmp + fsync + replace，Windows 安全）。返回最终文件名。
pub fn download_lib(dir: &Path, name: &str, raw: &str) -> AppResult<DownloadLibResult> {
    let base = sanitize_lib_name(name)?;
    ensure_dir(dir)?;
    // 合法性校验在任何写盘动作之前（design.md §7：内容解析校验后才落盘）
    parse_library_summary(raw).ok_or_else(|| {
        AppError::InvalidInput(
            "下载内容不是合法的 Excalidraw 素材库 JSON（.excalidrawlib）".to_string(),
        )
    })?;
    let stem = unique_file_name(dir, &base);
    let path = lib_path(dir, &stem);
    let tmp = dir.join(format!("{stem}.excalidrawlib.tmp"));
    files::write_tmp_fsync(&tmp, raw)?;
    files::replace_file(&tmp, &path)?;
    Ok(DownloadLibResult { file_name: stem })
}

/// 删除素材库；文件不存在返回 `deleted: false`（幂等）。
pub fn delete_lib(dir: &Path, file_name: &str) -> AppResult<DeleteLibResult> {
    let stem = sanitize_lib_name(file_name)?;
    match fs::remove_file(lib_path(dir, &stem)) {
        Ok(()) => Ok(DeleteLibResult { deleted: true }),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(DeleteLibResult { deleted: false })
        }
        Err(err) => Err(AppError::Io(err)),
    }
}

/// Read a locally downloaded library using the same filename checks as deletion.
pub fn read_lib(dir: &Path, file_name: &str) -> AppResult<String> {
    let stem = sanitize_lib_name(file_name)?;
    Ok(fs::read_to_string(lib_path(dir, &stem))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_library_returns_downloaded_content_and_rejects_traversal() {
        let dir = temp_dir();
        let raw = r#"{"type":"excalidrawlib","library":[]}"#;
        let result = download_lib(&dir.path, "example", raw).unwrap();
        assert_eq!(read_lib(&dir.path, &result.file_name).unwrap(), raw);
        assert!(read_lib(&dir.path, "../example").is_err());
    }

    struct Dir {
        _guard: tempfile::TempDir,
        path: PathBuf,
    }

    fn temp_dir() -> Dir {
        let guard = tempfile::tempdir().unwrap();
        let path = guard.path().join("excalidraw-libs");
        Dir {
            _guard: guard,
            path,
        }
    }

    fn read_raw(dir: &Dir, stem: &str) -> String {
        fs::read_to_string(lib_path(&dir.path, stem)).unwrap()
    }

    // ---- 文件名过滤 ----
    #[test]
    fn sanitize_rejects_forbidden_and_reserved_names() {
        for bad in [
            "a/b", "a\\b", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b",
        ] {
            let err = sanitize_lib_name(bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        for bad in ["CON", "con", "Com1", "NUL", "lpt9", ".", ".."] {
            assert!(
                matches!(sanitize_lib_name(bad), Err(AppError::InvalidInput(_))),
                "{bad}"
            );
        }
        assert!(matches!(
            sanitize_lib_name("含\u{7}控制符").unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }

    #[test]
    fn sanitize_trims_strips_lib_suffix_and_applies_fallback() {
        assert_eq!(sanitize_lib_name("  图标库  ").unwrap(), "图标库");
        assert_eq!(
            sanitize_lib_name("shapes.excalidrawlib").unwrap(),
            "shapes",
            "结尾扩展名剥除避免双扩展名"
        );
        assert_eq!(sanitize_lib_name("a b-c").unwrap(), "a b-c");
        assert_eq!(sanitize_lib_name("   ").unwrap(), DEFAULT_LIB_NAME);
        assert_eq!(
            sanitize_lib_name(".excalidrawlib").unwrap(),
            DEFAULT_LIB_NAME
        );
    }

    // ---- 合法性校验：四种形态 ----
    #[test]
    fn download_accepts_all_four_library_shapes() {
        let dir = temp_dir();
        let cases: Vec<(&str, &str, usize)> = vec![
            // 顶层数组（元素组）
            ("顶层数组", r#"[["e1","e2"],["e3"]]"#, 2),
            // libraryItems（官方导出常用，条目对象）
            (
                "libraryItems",
                r#"{"type":"excalidraw","version":2,"libraryItems":[{"id":"i1","elements":[{"type":"rectangle"}]},{"id":"i2","elements":[]}]}"#,
                2,
            ),
            // library（旧格式，元素数组；官方市场托管文件实测形态）
            (
                "library",
                r#"{"type":"excalidrawlib","version":1,"source":"https://app.excalidraw.com","library":[["a","b"],["c"]]}"#,
                2,
            ),
            // libraries 包裹（design.md §7 新格式）
            (
                "libraries",
                r#"{"libraries":[{"libraryItems":[{"id":"i1"},{"id":"i2"},{"id":"i3"}]}]}"#,
                3,
            ),
        ];
        for (name, raw, expected) in cases {
            let result = download_lib(&dir.path, name, raw).unwrap();
            assert_eq!(result.file_name, name, "{name}");
            let list = list_libs(&dir.path).unwrap();
            let item = list.iter().find(|i| i.file_name == name).unwrap();
            assert_eq!(item.item_count, expected, "{name} 条目数");
            // 原文原样落盘
            assert_eq!(read_raw(&dir, name), raw, "{name} 内容保真");
        }
    }

    #[test]
    fn download_rejects_invalid_content_without_writing() {
        let dir = temp_dir();
        for bad in [
            "<html>Not Found</html>",
            "不是 JSON",
            r#"{"type":"rectangle","id":"e1"}"#, // 合法 JSON 但不是已知库形态
            r#"{"libraries":"oops"}"#,
            "42",
            "null",
        ] {
            let err = download_lib(&dir.path, "坏内容", bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        let list = list_libs(&dir.path).unwrap();
        assert!(list.is_empty(), "校验失败不应落盘任何文件");
        let leftovers: Vec<String> = fs::read_dir(&dir.path)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留 tmp: {leftovers:?}");
    }

    // ---- 下载：sanitize + -2 去重 ----
    #[test]
    fn download_sanitizes_name_and_dedupes_conflicts() {
        let dir = temp_dir();
        let raw = r#"{"libraryItems":[{"id":"i1"}]}"#;
        let first = download_lib(&dir.path, "图标库", raw).unwrap();
        assert_eq!(first.file_name, "图标库");
        let second = download_lib(&dir.path, "图标库", raw).unwrap();
        assert_eq!(second.file_name, "图标库-2", "重名自动 -2");
        // 自带扩展名剥除
        let third = download_lib(&dir.path, "shapes.excalidrawlib", raw).unwrap();
        assert_eq!(third.file_name, "shapes");
        // 空名兜底
        let fourth = download_lib(&dir.path, "  ", raw).unwrap();
        assert_eq!(fourth.file_name, DEFAULT_LIB_NAME);
        // 空库文件（形态合法但零条目）可下载
        let empty = download_lib(&dir.path, "空库", r#"{"libraryItems":[]}"#).unwrap();
        assert_eq!(empty.file_name, "空库");
    }

    // ---- list：名称提取优先级与损坏容错 ----
    #[test]
    fn list_extracts_names_with_fallback_chain() {
        let dir = temp_dir();
        // 顶层 name 优先
        download_lib(
            &dir.path,
            "顶层名",
            r#"{"name":"面板图标","libraryItems":[{"name":"齿轮","elements":[]}]}"#,
        )
        .unwrap();
        // 顶层无 name → 首个条目 name
        download_lib(
            &dir.path,
            "条目名",
            r#"{"libraryItems":[{"name":"齿轮","elements":[]},{"name":"扳手"}]}"#,
        )
        .unwrap();
        // 都没有 → 文件名 stem
        download_lib(&dir.path, "无名", r#"{"libraryItems":[{"elements":[]}]}"#).unwrap();
        // name 为空串同样回退
        download_lib(&dir.path, "空名", r#"{"name":"  ","libraryItems":[]}"#).unwrap();

        let list = list_libs(&dir.path).unwrap();
        let find = |n: &str| list.iter().find(|i| i.file_name == n).unwrap();
        assert_eq!(find("顶层名").name, "面板图标");
        assert_eq!(find("条目名").name, "齿轮");
        assert_eq!(find("无名").name, "无名");
        assert_eq!(find("空名").name, "空名");
    }

    #[test]
    fn list_tolerates_corrupt_files_and_creates_missing_dir() {
        let dir = temp_dir();
        assert!(!dir.path.exists());
        // 首次 list 惰性建目录（区别于 sketches：启动 setup 不建）
        let list = list_libs(&dir.path).unwrap();
        assert!(list.is_empty());
        assert!(dir.path.is_dir(), "首次 list 应惰性创建目录");

        fs::write(lib_path(&dir.path, "损坏"), "<html>502 Bad Gateway</html>").unwrap();
        fs::write(lib_path(&dir.path, "损坏 JSON"), "{ 这是坏的").unwrap();
        fs::write(dir.path.join("草稿.excalidraw"), "临时").unwrap(); // 手绘扩展名不匹配
        fs::write(dir.path.join("草稿.excalidrawlib.tmp"), "临时").unwrap(); // tmp 不匹配
        fs::write(dir.path.join("说明.txt"), "非库文件").unwrap();

        let list = list_libs(&dir.path).unwrap();
        assert_eq!(list.len(), 2, "只统计 *.excalidrawlib，其余忽略");
        let find = |n: &str| list.iter().find(|i| i.file_name == n).unwrap();
        assert_eq!(find("损坏").name, "损坏");
        assert_eq!(find("损坏").item_count, 0);
        assert_eq!(find("损坏 JSON").item_count, 0);
        assert_eq!(find("损坏 JSON").name, "损坏 JSON");
        // 排序
        assert_eq!(list[0].file_name, "损坏");
        assert_eq!(list[1].file_name, "损坏 JSON");
    }

    // ---- delete ----
    #[test]
    fn delete_reports_idempotent_result() {
        let dir = temp_dir();
        download_lib(&dir.path, "待删", r#"{"libraryItems":[]}"#).unwrap();
        assert!(delete_lib(&dir.path, "待删").unwrap().deleted);
        assert!(!delete_lib(&dir.path, "待删").unwrap().deleted);
        assert!(!lib_path(&dir.path, "待删").exists());
        // 路径穿越被 sanitize 拦截
        assert!(matches!(
            delete_lib(&dir.path, "../escape"),
            Err(AppError::InvalidInput(_))
        ));
    }
}
