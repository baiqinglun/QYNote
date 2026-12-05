//! 手绘白板文档存储：`<root>/sketches/<文档名>.excalidraw` 文件 CRUD 与文件名安全过滤。
//!
//! - 文件名即文档身份（stem，不含 `.excalidraw`）；标题写在场景 JSON 顶层
//!   扩展键 `title` 内，手改扩展键标题对 `list` / `get` 生效；
//! - 写入一律 tmp + fsync + 原子替换（复用 `storage::files`，Windows 安全）；
//! - 命名冲突（create / rename 目标已存在）自动追加 `-2`、`-3`… 后缀，
//!   save 语义为 upsert（fileName 有值即原名覆盖，不去重）；
//! - rename = 读旧场景以新标题写新文件 + 删旧文件（大小写改名在
//!   Windows 上指向同一文件，按 `same_stem` 跳过删除）；
//! - 读取容错（design.md §2）：场景 JSON 解析失败或扩展键缺失/类型不符 →
//!   按 title=文件名去扩展名、tags=`[]`、status=`draft` 兜底；
//!   写入侧校验严格：保存内容非法 JSON 直接拒绝（`InvalidInput`）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::{AppError, AppResult};
use crate::storage::files;

/// 文档名兜底值：标题清洗后为空时使用。
pub const DEFAULT_DOC_NAME: &str = "手绘";

/// 文件名禁止字符（Windows 保留字符集）。
const FORBIDDEN_CHARS: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];
/// Windows 保留设备名（不区分大小写），不可作为文档名。
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

// ---------------------------------------------------------------------------
// IPC 载荷（camelCase，前端 lib/api.ts / types.ts 按此镜像）
// ---------------------------------------------------------------------------

/// 文档列表项（轻量：不返回正文，场景数据走 `sketches_get`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchDocMeta {
    pub file_name: String,
    pub title: String,
    pub tags: Vec<String>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

/// 单篇文档全文。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SketchDoc {
    pub file_name: String,
    pub title: String,
    pub tags: Vec<String>,
    pub status: String,
    /// 文件原始 JSON 全文（含扩展键）；场景解析在前端 `restore` 做。
    pub content: String,
}

/// 保存入参：fileName 有值 = 原名覆盖（upsert）；空 = 按 title 派生并自动去重。
/// `content` 为完整 `.excalidraw` 场景 JSON（前端组装，design.md §3）；
/// `title` 参数始终回写扩展键；tags/status 缺省时沿用场景 JSON / 磁盘既有值。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveSketchInput {
    #[serde(default)]
    pub file_name: String,
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub status: Option<String>,
}

/// 写入结果：最终文件名（冲突自动改名 / 空名派生后的真实落盘名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub file_name: String,
}

/// 删除结果：文件不存在时 `deleted = false`（幂等，不报错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub deleted: bool,
}

// ---------------------------------------------------------------------------
// 文件名安全
// ---------------------------------------------------------------------------

/// 文件名安全过滤（禁 `/\:*?"<>|` 与控制字符、首尾空白、`.`/`..`、
/// Windows 保留设备名；结尾 `.excalidraw` 剥除避免双扩展名）。
///
/// 清洗后为空 → 返回 `DEFAULT_DOC_NAME`；含非法字符 → `Err(InvalidInput)`。
pub fn sanitize_file_name(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    // 容忍调用方把扩展名一起传来
    let trimmed = trimmed
        .strip_suffix(".excalidraw")
        .unwrap_or(trimmed)
        .trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_DOC_NAME.to_string());
    }
    for ch in trimmed.chars() {
        if FORBIDDEN_CHARS.contains(&ch) {
            return Err(AppError::InvalidInput(format!(
                "文档名不能包含 \\ / : * ? \" < > | 等字符（命中「{ch}」）"
            )));
        }
        if ch.is_control() {
            return Err(AppError::InvalidInput("文档名不能包含控制字符".to_string()));
        }
    }
    if trimmed == "." || trimmed == ".." {
        return Err(AppError::InvalidInput("文档名不能是 . 或 ..".to_string()));
    }
    if RESERVED_NAMES
        .iter()
        .any(|n| n.eq_ignore_ascii_case(trimmed))
    {
        return Err(AppError::InvalidInput(format!(
            "文档名「{trimmed}」是系统保留名，请更换"
        )));
    }
    Ok(trimmed.to_string())
}

/// Windows 文件系统大小写不敏感：仅大小写不同的两个名字指向同一文件。
fn same_stem(a: &str, b: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(target_os = "windows"))]
    {
        a == b
    }
}

/// 文档文件路径：`<dir>/<stem>.excalidraw`。
fn doc_path(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.excalidraw"))
}

/// 目标名冲突时自动追加 `-2`、`-3`… 后缀；`skip` 供 rename 跳过自身
/// （按文件系统大小写敏感性比较）。
fn unique_file_name(dir: &Path, stem: &str, skip: Option<&str>) -> String {
    let mut candidate = stem.to_string();
    let mut n = 2;
    loop {
        let taken = doc_path(dir, &candidate).exists()
            && !skip.is_some_and(|old| same_stem(old, &candidate));
        if !taken {
            return candidate;
        }
        candidate = format!("{stem}-{n}");
        n += 1;
    }
}

/// 从目录项提取文档 stem：仅接受 `<stem>.excalidraw`（`*.tmp` 天然不匹配）。
fn excalidraw_stem(file_name: &std::ffi::OsStr) -> Option<String> {
    let name = file_name.to_string_lossy();
    let stem = name.strip_suffix(".excalidraw")?;
    if stem.is_empty() {
        return None;
    }
    Some(stem.to_string())
}

// ---------------------------------------------------------------------------
// 场景 JSON 扩展键（design.md §3：title / tags / status）
// ---------------------------------------------------------------------------

/// 从场景对象提取扩展键 meta（宽松：键缺失或类型不符返回 `None`，由调用方兜底）。
fn scene_meta(scene: &Map<String, Value>) -> (Option<String>, Option<Vec<String>>, Option<String>) {
    let title = scene
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_string);
    let tags = scene.get("tags").and_then(Value::as_array).map(|list| {
        list.iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect::<Vec<_>>()
    });
    let status = scene
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_string);
    (title, tags, status)
}

/// 读取侧 meta 提取（容错）：解析失败或键缺失 → title=stem、tags=`[]`、
/// status=`draft`；title 为空串也按 stem 兜底；tags 交由 `normalize_tags`；
/// status 非 `archived` 一律按 `draft`（读取宽松，写入严格）。
fn lenient_meta(raw: &str, stem: &str) -> (String, Vec<String>, String) {
    let parsed = serde_json::from_str::<Value>(raw).ok();
    let scene = parsed.as_ref().and_then(Value::as_object);
    let Some(scene) = scene else {
        return (stem.to_string(), Vec::new(), "draft".to_string());
    };
    let (title, tags, status) = scene_meta(scene);
    let title = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| stem.to_string());
    let tags = normalize_tags(&tags.unwrap_or_default());
    let status = normalize_status_lenient(status.as_deref().unwrap_or("draft"));
    (title, tags, status)
}

/// 磁盘既有文件 meta（保存时 tags/status 入参缺省的回退来源；读不到返回 `None`）。
fn disk_meta(dir: &Path, stem: &str) -> Option<(Option<Vec<String>>, Option<String>)> {
    let raw = fs::read_to_string(doc_path(dir, stem)).ok()?;
    let parsed = serde_json::from_str::<Value>(&raw).ok()?;
    let scene = parsed.as_object()?;
    let (_, tags, status) = scene_meta(scene);
    Some((tags, status))
}

/// 组装落盘内容：既有场景对象（来自输入 content 或磁盘）之上覆写
/// `title`/`tags`/`status` 三个扩展键；无场景时构造最小合法空场景
/// （官方 `.excalidraw` 必需键，design.md §3）。返回 pretty JSON 全文。
fn compose_scene_content(
    scene: Option<Map<String, Value>>,
    title: &str,
    tags: &[String],
    status: &str,
) -> String {
    let mut obj = scene.unwrap_or_else(|| {
        let mut obj = Map::new();
        obj.insert("type".to_string(), Value::String("excalidraw".to_string()));
        obj.insert("version".to_string(), Value::from(2));
        obj.insert("source".to_string(), Value::String("qynote".to_string()));
        obj.insert("elements".to_string(), Value::Array(Vec::new()));
        obj.insert(
            "appState".to_string(),
            serde_json::json!({ "viewBackgroundColor": "#ffffff" }),
        );
        obj.insert("files".to_string(), Value::Object(Map::new()));
        obj
    });
    obj.insert("title".to_string(), Value::String(title.to_string()));
    obj.insert(
        "tags".to_string(),
        Value::Array(tags.iter().cloned().map(Value::String).collect()),
    );
    obj.insert("status".to_string(), Value::String(status.to_string()));
    serde_json::to_string_pretty(&Value::Object(obj)).unwrap_or_else(|_| "{}".to_string())
}

/// 把文本解析为场景对象；空文本、解析失败或顶层不是对象 → `Err(InvalidInput)`。
/// （save 的空内容按"空场景"另路处理，不走本函数。）
fn parse_scene_object(content: &str) -> AppResult<Map<String, Value>> {
    serde_json::from_str::<Value>(content.trim())
        .ok()
        .and_then(|v| v.as_object().cloned())
        .ok_or_else(|| {
            AppError::InvalidInput("手绘内容不是合法的 Excalidraw JSON 场景对象".to_string())
        })
}

// ---------------------------------------------------------------------------
// 标签与状态规范化
// ---------------------------------------------------------------------------

/// 标签规范化：去首尾空白与前导 `#`、剔除空串、去重（保序）。
fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let trimmed = raw.trim().trim_start_matches('#').trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// 写入侧状态严格校验（仅 draft / archived；读取侧另有宽松版兜底）。
fn normalize_status_strict(raw: &str) -> AppResult<String> {
    match raw.trim() {
        "draft" => Ok("draft".to_string()),
        "archived" => Ok("archived".to_string()),
        other => Err(AppError::InvalidInput(format!(
            "不支持的手绘状态「{other}」（仅支持 draft / archived）"
        ))),
    }
}

/// 读取侧状态宽松兜底：非 `archived` 一律按 `draft`。
fn normalize_status_lenient(raw: &str) -> String {
    if raw.trim() == "archived" {
        "archived".to_string()
    } else {
        "draft".to_string()
    }
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/// 惰性创建 sketches 目录（库打开 / 切换 / 重置与写入前调用）。
pub fn ensure_dir(dir: &Path) -> AppResult<()> {
    fs::create_dir_all(dir)?;
    Ok(())
}

fn system_time_to_iso(t: std::io::Result<std::time::SystemTime>) -> Option<String> {
    let ts = t.ok()?;
    let dt: chrono::DateTime<chrono::Utc> = ts.into();
    Some(dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

fn read_doc_timestamps(path: &Path) -> (String, String) {
    let meta = fs::metadata(path);
    let updated_at = meta
        .as_ref()
        .ok()
        .and_then(|m| system_time_to_iso(m.modified()))
        .unwrap_or_default();
    let created_at = meta
        .as_ref()
        .ok()
        .and_then(|m| system_time_to_iso(m.created()))
        .unwrap_or_else(|| updated_at.clone());
    (created_at, updated_at)
}

/// 列出全部文档（按文件名排序），只读场景 JSON 扩展键元数据、不返回正文。
pub fn list_docs(dir: &Path) -> AppResult<Vec<SketchDocMeta>> {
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
        let Some(stem) = excalidraw_stem(entry.file_name().as_os_str()) else {
            continue;
        };
        let (created_at, updated_at) = read_doc_timestamps(&path);
        let raw = fs::read_to_string(&path)?;
        let (title, tags, status) = lenient_meta(&raw, &stem);
        out.push(SketchDocMeta {
            title,
            file_name: stem,
            tags,
            status,
            created_at,
            updated_at,
        });
    }
    out.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    Ok(out)
}

/// 读取单篇文档全文（content 为文件原始内容，含扩展键）。
pub fn get_doc(dir: &Path, file_name: &str) -> AppResult<SketchDoc> {
    let stem = sanitize_file_name(file_name)?;
    let path = doc_path(dir, &stem);
    let raw = fs::read_to_string(&path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => AppError::Storage(format!("手绘文档不存在: {stem}")),
        _ => AppError::Io(err),
    })?;
    let (title, tags, status) = lenient_meta(&raw, &stem);
    Ok(SketchDoc {
        file_name: stem,
        title,
        tags,
        status,
        content: raw,
    })
}

/// 保存文档（upsert）：fileName 有值 → 原名覆盖；空 → 按 title 派生并自动去重。
/// `content` 必须是合法场景 JSON（空串按空场景处理），其上覆写 `title` 扩展键；
/// tags/status 入参缺省时依次回退：场景 JSON 内键 → 磁盘既有键 → 默认值。
/// 返回最终文件名。
pub fn save_doc(dir: &Path, input: &SaveSketchInput) -> AppResult<WriteResult> {
    let title = input.title.trim();
    let stem = if input.file_name.trim().is_empty() {
        let base = sanitize_file_name(title)?;
        unique_file_name(dir, &base, None)
    } else {
        sanitize_file_name(&input.file_name)?
    };
    // 保存校验：content 非法 JSON 直接拒绝（与 flowcharts 拒绝坏 frontmatter 对位）；
    // 空内容按"空场景"处理 → 落盘最小合法场景
    let trimmed = input.content.trim();
    let scene = if trimmed.is_empty() {
        None
    } else {
        Some(parse_scene_object(&input.content)?)
    };
    let (scene_tags, scene_status) = match &scene {
        Some(obj) => {
            let (_, tags, status) = scene_meta(obj);
            (tags, status)
        }
        None => (None, None),
    };
    let disk = if input.tags.is_none() || input.status.is_none() {
        disk_meta(dir, &stem)
    } else {
        None
    };
    let (disk_tags, disk_status) = disk.unwrap_or((None, None));

    // meta 优先级（对位 flowcharts）：入参显式值 > 场景 JSON 内键 > 磁盘既有键 > 默认值
    let tags = match (&input.tags, scene_tags) {
        (Some(list), _) => normalize_tags(list),
        (None, Some(scene_list)) => normalize_tags(&scene_list),
        (None, None) => disk_tags.map(|t| normalize_tags(&t)).unwrap_or_default(),
    };
    let status = match (&input.status, scene_status) {
        (Some(raw), _) => normalize_status_strict(raw)?,
        (None, Some(raw)) if raw.trim() == "archived" || raw.trim() == "draft" => {
            raw.trim().to_string()
        }
        (None, _) => disk_status.unwrap_or_else(|| "draft".to_string()),
    };

    write_doc_with_meta(dir, &stem, title, &tags, &status, scene)?;
    Ok(WriteResult { file_name: stem })
}

/// 新建文档：以 title 命名（冲突自动 `-2`），内容为最小合法空场景 JSON。
pub fn create_doc(dir: &Path, title: &str) -> AppResult<WriteResult> {
    let title = title.trim();
    let base = sanitize_file_name(title)?;
    let stem = unique_file_name(dir, &base, None);
    write_doc_with_meta(dir, &stem, title, &[], "draft", None)?;
    Ok(WriteResult { file_name: stem })
}

/// 更新文档元数据（标签 / 草稿或归档状态），保留原标题与场景内容。
pub fn update_doc_meta(
    dir: &Path,
    file_name: &str,
    tags: Option<Vec<String>>,
    status: Option<String>,
) -> AppResult<SketchDocMeta> {
    let stem = sanitize_file_name(file_name)?;
    let path = doc_path(dir, &stem);
    let raw = fs::read_to_string(&path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => AppError::Storage(format!("手绘文档不存在: {stem}")),
        _ => AppError::Io(err),
    })?;
    // 元数据回写需要合法场景对象：损坏文件拒绝（读取路径另有容错）
    let scene = parse_scene_object(&raw)?;
    let (old_title, old_tags, old_status) = {
        let (title, tags, status) = scene_meta(&scene);
        (title, tags, status)
    };
    let next_tags = match tags {
        Some(list) => normalize_tags(&list),
        None => normalize_tags(&old_tags.unwrap_or_default()),
    };
    let next_status = match status {
        Some(raw_status) => normalize_status_strict(&raw_status)?,
        None => normalize_status_lenient(old_status.as_deref().unwrap_or("draft")),
    };
    let title = old_title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| stem.clone());

    write_doc_with_meta(dir, &stem, &title, &next_tags, &next_status, Some(scene))?;
    let (created_at, updated_at) = read_doc_timestamps(&path);
    Ok(SketchDocMeta {
        file_name: stem,
        title,
        tags: next_tags,
        status: next_status,
        created_at,
        updated_at,
    })
}

/// 删除文档；文件不存在返回 `deleted: false`（幂等）。
pub fn delete_doc(dir: &Path, file_name: &str) -> AppResult<DeleteResult> {
    let stem = sanitize_file_name(file_name)?;
    match fs::remove_file(doc_path(dir, &stem)) {
        Ok(()) => Ok(DeleteResult { deleted: true }),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(DeleteResult { deleted: false })
        }
        Err(err) => Err(AppError::Io(err)),
    }
}

/// 重命名：读旧场景 → 以新标题写新文件（冲突自动 `-2`，跳过自身）→ 删旧。
/// 新标题同步写入新文件的 `title` 扩展键，原有 tags / status / 场景内容保留。
/// 返回最终文件名。
pub fn rename_doc(dir: &Path, file_name: &str, new_title: &str) -> AppResult<WriteResult> {
    let old_stem = sanitize_file_name(file_name)?;
    let new_title = new_title.trim();
    let base = sanitize_file_name(new_title)?;
    let old_path = doc_path(dir, &old_stem);
    let raw = fs::read_to_string(&old_path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => AppError::Storage(format!("手绘文档不存在: {old_stem}")),
        _ => AppError::Io(err),
    })?;
    // 与 flowcharts 对位：改名需重写场景，损坏文件拒绝
    let scene = parse_scene_object(&raw)?;
    let (_, old_tags, old_status) = scene_meta(&scene);

    if same_stem(&base, &old_stem) {
        // 改名到自身（含大小写改名）：仅按新标题重写扩展键，文件不变
        write_doc_with_meta(
            dir,
            &old_stem,
            new_title,
            &normalize_tags(&old_tags.unwrap_or_default()),
            &normalize_status_lenient(old_status.as_deref().unwrap_or("draft")),
            Some(scene),
        )?;
        return Ok(WriteResult {
            file_name: old_stem,
        });
    }

    let tags = normalize_tags(&old_tags.unwrap_or_default());
    let status = normalize_status_lenient(old_status.as_deref().unwrap_or("draft"));
    let new_stem = unique_file_name(dir, &base, Some(&old_stem));
    write_doc_with_meta(dir, &new_stem, new_title, &tags, &status, Some(scene))?;
    // 走到这里新旧文件必然不同（大小写改名已在上方按同一文件短路）；
    // NotFound 容忍极端竞态（旧文件已被并发清理）
    if let Err(err) = fs::remove_file(&old_path) {
        if err.kind() != std::io::ErrorKind::NotFound {
            return Err(AppError::Io(err));
        }
    }
    Ok(WriteResult {
        file_name: new_stem,
    })
}

// ---------------------------------------------------------------------------
// 内部：原子写
// ---------------------------------------------------------------------------

/// 原子写文档：场景 JSON（覆写 title + tags + status 扩展键）
/// （tmp + fsync + replace，Windows 安全）。
fn write_doc_with_meta(
    dir: &Path,
    stem: &str,
    title: &str,
    tags: &[String],
    status: &str,
    scene: Option<Map<String, Value>>,
) -> AppResult<()> {
    ensure_dir(dir)?;
    let path = doc_path(dir, stem);
    let content = compose_scene_content(scene, title, tags, status);
    let tmp = dir.join(format!("{stem}.excalidraw.tmp"));
    files::write_tmp_fsync(&tmp, &content)?;
    files::replace_file(&tmp, &path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir {
        _guard: tempfile::TempDir,
        path: PathBuf,
    }

    fn temp_dir() -> Dir {
        let guard = tempfile::tempdir().unwrap();
        let path = guard.path().join("sketches");
        Dir {
            _guard: guard,
            path,
        }
    }

    fn read_raw(dir: &Dir, stem: &str) -> String {
        fs::read_to_string(doc_path(&dir.path, stem)).unwrap()
    }

    /// 用最小合法场景（含一个元素）构造保存入参。
    fn save_input(file_name: &str, title: &str, elements: Value) -> SaveSketchInput {
        let mut scene = serde_json::json!({
            "type": "excalidraw",
            "version": 2,
            "source": "qynote",
            "elements": elements,
            "appState": { "viewBackgroundColor": "#ffffff" },
            "files": {},
        });
        scene["title"] = Value::String(title.to_string());
        SaveSketchInput {
            file_name: file_name.to_string(),
            title: title.to_string(),
            content: serde_json::to_string(&scene).unwrap(),
            tags: None,
            status: None,
        }
    }

    // ---- 文件名过滤 ----
    #[test]
    fn sanitize_rejects_forbidden_and_reserved_names() {
        for bad in [
            "a/b", "a\\b", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b",
        ] {
            let err = sanitize_file_name(bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        for bad in ["CON", "con", "Com1", "NUL", "lpt9"] {
            let err = sanitize_file_name(bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        for bad in [".", ".."] {
            assert!(sanitize_file_name(bad).is_err(), "{bad}");
        }
        assert!(matches!(
            sanitize_file_name("含\u{7}控制符").unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }

    #[test]
    fn sanitize_trims_and_applies_fallback_and_excalidraw_suffix() {
        assert_eq!(sanitize_file_name("  手绘  ").unwrap(), "手绘");
        assert_eq!(sanitize_file_name("\t草图 v1\t").unwrap(), "草图 v1");
        // 结尾 .excalidraw 剥除，避免双扩展名
        assert_eq!(sanitize_file_name("草图.excalidraw").unwrap(), "草图");
        // 清洗后为空 → 兜底名
        assert_eq!(sanitize_file_name("   ").unwrap(), DEFAULT_DOC_NAME);
        assert_eq!(sanitize_file_name(".excalidraw").unwrap(), DEFAULT_DOC_NAME);
        assert_eq!(sanitize_file_name("a b-c").unwrap(), "a b-c");
    }

    // ---- create ----
    #[test]
    fn create_writes_minimal_scene_and_dedupes_conflicts() {
        let dir = temp_dir();
        let first = create_doc(&dir.path, "头脑风暴").unwrap();
        assert_eq!(first.file_name, "头脑风暴");
        let raw = read_raw(&dir, "头脑风暴");
        let scene: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(scene["type"], "excalidraw");
        assert_eq!(scene["version"], 2);
        assert_eq!(scene["source"], "qynote");
        assert_eq!(scene["elements"], Value::Array(Vec::new()));
        assert_eq!(scene["appState"]["viewBackgroundColor"], "#ffffff");
        assert_eq!(scene["title"], "头脑风暴");
        assert_eq!(scene["tags"], Value::Array(Vec::new()));
        assert_eq!(scene["status"], "draft");

        let second = create_doc(&dir.path, "头脑风暴").unwrap();
        assert_eq!(second.file_name, "头脑风暴-2", "同名新建应自动 -2");
        let third = create_doc(&dir.path, "头脑风暴").unwrap();
        assert_eq!(third.file_name, "头脑风暴-3");

        // 空标题 → 兜底名
        let unnamed = create_doc(&dir.path, "  ").unwrap();
        assert_eq!(unnamed.file_name, DEFAULT_DOC_NAME);
    }

    // ---- list / get ----
    #[test]
    fn list_is_sorted_and_reads_meta_but_skips_non_excalidraw() {
        let dir = temp_dir();
        assert!(list_docs(&dir.path).unwrap().is_empty(), "目录缺失返回空");

        create_doc(&dir.path, "乙图").unwrap();
        create_doc(&dir.path, "甲图").unwrap();
        fs::write(dir.path.join("草稿.excalidraw.tmp"), "临时").unwrap();
        fs::write(dir.path.join("说明.txt"), "非手绘").unwrap();

        let list = list_docs(&dir.path).unwrap();
        assert_eq!(
            list.iter()
                .map(|m| m.file_name.as_str())
                .collect::<Vec<_>>(),
            vec!["乙图", "甲图"],
            "按文件名排序，排除 tmp 与非 excalidraw"
        );
        // 手改扩展键标题对 list 生效
        let mut scene: Value = serde_json::from_str(&read_raw(&dir, "乙图")).unwrap();
        scene["title"] = Value::String("手改标题".to_string());
        scene["tags"] = serde_json::json!(["涂鸦"]);
        fs::write(
            doc_path(&dir.path, "乙图"),
            serde_json::to_string(&scene).unwrap(),
        )
        .unwrap();
        let list = list_docs(&dir.path).unwrap();
        assert_eq!(list[0].title, "手改标题");
        assert_eq!(list[0].tags, vec!["涂鸦".to_string()]);
        for item in &list {
            assert!(
                !item.created_at.is_empty(),
                "created_at 应为非空 RFC 3339 字符串"
            );
            assert!(
                !item.updated_at.is_empty(),
                "updated_at 应为非空 RFC 3339 字符串"
            );
            assert!(chrono::DateTime::parse_from_rfc3339(&item.created_at).is_ok());
            assert!(chrono::DateTime::parse_from_rfc3339(&item.updated_at).is_ok());
        }
    }

    #[test]
    fn get_returns_raw_content_and_errors_when_missing() {
        let dir = temp_dir();
        create_doc(&dir.path, "草图").unwrap();
        let scene_raw = serde_json::json!({
            "type": "excalidraw",
            "version": 2,
            "source": "qynote",
            "elements": [{ "id": "e1", "type": "rectangle" }],
            "appState": { "viewBackgroundColor": "#fafafa" },
            "files": {},
            "title": "草图",
            "tags": [],
            "status": "draft",
        });
        let raw = serde_json::to_string_pretty(&scene_raw).unwrap();
        fs::write(doc_path(&dir.path, "草图"), &raw).unwrap();

        let doc = get_doc(&dir.path, "草图").unwrap();
        assert_eq!(doc.file_name, "草图");
        assert_eq!(doc.title, "草图");
        assert_eq!(doc.content, raw, "content 为文件原文");
        assert_eq!(doc.status, "draft");

        let err = get_doc(&dir.path, "不存在").unwrap_err();
        assert!(matches!(err, AppError::Storage(_)));
        // 路径穿越被文件名过滤拦截
        assert!(matches!(
            get_doc(&dir.path, "../escape").unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }

    #[test]
    fn get_and_list_tolerate_corrupt_json_and_missing_keys() {
        let dir = temp_dir();
        fs::create_dir_all(&dir.path).unwrap();

        // 损坏 JSON：title=stem、tags=[]、status=draft，content 返回原文
        let corrupt = "{ 这是坏的 JSON";
        fs::write(doc_path(&dir.path, "损坏"), corrupt).unwrap();
        let doc = get_doc(&dir.path, "损坏").unwrap();
        assert_eq!(doc.title, "损坏");
        assert!(doc.tags.is_empty());
        assert_eq!(doc.status, "draft");
        assert_eq!(doc.content, corrupt, "损坏文件 content 始终返回原文");
        let list = list_docs(&dir.path).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "损坏");
        assert_eq!(list[0].status, "draft");

        // 合法 JSON 但扩展键缺失 → 同样兜底
        fs::write(doc_path(&dir.path, "裸场景"), r#"{"type":"excalidraw"}"#).unwrap();
        let doc = get_doc(&dir.path, "裸场景").unwrap();
        assert_eq!(doc.title, "裸场景");
        assert!(doc.tags.is_empty());
        assert_eq!(doc.status, "draft");

        // 手绘图直接拖入的官方导出文件（source 非 qynote、无扩展键）也能读
        fs::write(
            doc_path(&dir.path, "官方"),
            r#"{"type":"excalidraw","version":2,"source":"https://excalidraw.com","elements":[],"appState":{},"files":{}}"#,
        )
        .unwrap();
        let doc = get_doc(&dir.path, "官方").unwrap();
        assert_eq!(doc.title, "官方", "无 title 键时回退文件名");
    }

    // ---- save（upsert）----
    #[test]
    fn save_with_file_name_overwrites_and_rewrites_title_key() {
        let dir = temp_dir();
        create_doc(&dir.path, "旧标题").unwrap();

        // title 变化 → 扩展键以 title 参数重写；场景元素保留
        let result = save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "旧标题".to_string(),
                title: "新标题".to_string(),
                content: serde_json::json!({
                    "type": "excalidraw",
                    "version": 2,
                    "source": "qynote",
                    "elements": [{ "id": "e1" }],
                    "appState": {},
                    "files": {},
                })
                .to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        assert_eq!(result.file_name, "旧标题");
        let scene: Value = serde_json::from_str(&read_raw(&dir, "旧标题")).unwrap();
        assert_eq!(scene["title"], "新标题");
        assert_eq!(scene["elements"], serde_json::json!([{ "id": "e1" }]));

        // 输入 content 带旧扩展键 → 被参数 title 覆写
        save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "旧标题".to_string(),
                title: "参数标题".to_string(),
                content: serde_json::json!({
                    "type": "excalidraw",
                    "elements": [],
                    "title": "文件内旧标题",
                })
                .to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        let scene: Value = serde_json::from_str(&read_raw(&dir, "旧标题")).unwrap();
        assert_eq!(scene["title"], "参数标题");
        assert_ne!(scene["title"], "文件内旧标题");
    }

    #[test]
    fn save_with_empty_file_name_derives_from_title_and_dedupes() {
        let dir = temp_dir();
        create_doc(&dir.path, "草图").unwrap();
        let result = save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: String::new(),
                title: "草图".to_string(),
                content: serde_json::json!({ "type": "excalidraw", "elements": [] }).to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        assert_eq!(
            result.file_name, "草图-2",
            "空 fileName 按 title 派生并去重"
        );
    }

    #[test]
    fn save_rejects_invalid_json_and_forbidden_names() {
        let dir = temp_dir();
        let err = save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "草图".to_string(),
                title: "草图".to_string(),
                content: "不是 JSON 的内容".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));

        let err = save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "坏/名字".to_string(),
                title: "x".to_string(),
                content: serde_json::json!({ "type": "excalidraw" }).to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));

        // 顶层非对象（数组）同样拒绝
        let err = save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "数组".to_string(),
                title: "数组".to_string(),
                content: "[1,2,3]".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    #[test]
    fn save_preserves_tags_status_and_defaults_when_params_none() {
        let dir = temp_dir();

        // content 自带 tags/status（且非空）→ 入参 None 时沿用
        save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "甲".to_string(),
                title: "甲".to_string(),
                content: serde_json::json!({
                    "type": "excalidraw",
                    "elements": [],
                    "tags": [" 灵感 "],
                    "status": "archived",
                })
                .to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        let doc = get_doc(&dir.path, "甲").unwrap();
        assert_eq!(doc.tags, vec!["灵感".to_string()]);
        assert_eq!(doc.status, "archived");

        // 磁盘已有 meta、后续保存 content 不再带键 → 沿用磁盘值
        save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "甲".to_string(),
                title: "甲".to_string(),
                content: serde_json::json!({
                    "type": "excalidraw",
                    "elements": [{ "id": "e2" }],
                })
                .to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        let doc = get_doc(&dir.path, "甲").unwrap();
        assert_eq!(doc.tags, vec!["灵感".to_string()], "磁盘 meta 回退");
        assert_eq!(doc.status, "archived");

        // 入参显式给值 → 覆写一切；非法状态拒绝
        save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "甲".to_string(),
                title: "甲".to_string(),
                content: serde_json::json!({ "type": "excalidraw", "elements": [] }).to_string(),
                tags: Some(vec!["#新标签".to_string(), "".to_string()]),
                status: Some("bad".to_string()),
            },
        )
        .unwrap_err();
        save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "甲".to_string(),
                title: "甲".to_string(),
                content: serde_json::json!({ "type": "excalidraw", "elements": [] }).to_string(),
                tags: Some(vec!["#新标签".to_string(), " ".to_string()]),
                status: Some("draft".to_string()),
            },
        )
        .unwrap();
        let doc = get_doc(&dir.path, "甲").unwrap();
        assert_eq!(
            doc.tags,
            vec!["新标签".to_string()],
            "入参 tags 规范化后覆写"
        );
        assert_eq!(doc.status, "draft");

        // 空内容保存 → 最小场景兜底（不报错）
        save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "空内容".to_string(),
                title: "空内容".to_string(),
                content: String::new(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        let scene: Value = serde_json::from_str(&read_raw(&dir, "空内容")).unwrap();
        assert_eq!(scene["type"], "excalidraw");
        assert_eq!(scene["elements"], Value::Array(Vec::new()));
    }

    // ---- delete ----
    #[test]
    fn delete_reports_idempotent_result() {
        let dir = temp_dir();
        create_doc(&dir.path, "待删").unwrap();
        assert!(delete_doc(&dir.path, "待删").unwrap().deleted);
        assert!(!delete_doc(&dir.path, "待删").unwrap().deleted);
        assert!(!doc_path(&dir.path, "待删").exists());
    }

    // ---- rename ----
    #[test]
    fn rename_moves_file_updates_title_and_keeps_scene() {
        let dir = temp_dir();
        save_doc(
            &dir.path,
            &save_input("旧名", "旧名", serde_json::json!([{ "id": "e1" }])),
        )
        .unwrap();

        let result = rename_doc(&dir.path, "旧名", "新名").unwrap();
        assert_eq!(result.file_name, "新名");
        assert!(!doc_path(&dir.path, "旧名").exists(), "旧文件应删除");
        let scene: Value = serde_json::from_str(&read_raw(&dir, "新名")).unwrap();
        assert_eq!(scene["title"], "新名");
        assert_eq!(
            scene["elements"],
            serde_json::json!([{ "id": "e1" }]),
            "场景内容保留"
        );
        assert_eq!(list_docs(&dir.path).unwrap().len(), 1);
    }

    #[test]
    fn rename_conflicting_target_gets_suffix() {
        let dir = temp_dir();
        create_doc(&dir.path, "甲").unwrap();
        create_doc(&dir.path, "乙").unwrap();
        let result = rename_doc(&dir.path, "乙", "甲").unwrap();
        assert_eq!(result.file_name, "甲-2", "目标冲突自动 -2");
        assert!(
            !doc_path(&dir.path, "乙").exists(),
            "旧文件删除（内容已迁移）"
        );
        assert_eq!(
            list_docs(&dir.path)
                .unwrap()
                .iter()
                .map(|m| m.file_name.as_str())
                .collect::<Vec<_>>(),
            vec!["甲", "甲-2"]
        );
        // 乙 的场景迁移到了 甲-2，且 title 键更新为「甲」
        let scene: Value = serde_json::from_str(&read_raw(&dir, "甲-2")).unwrap();
        assert_eq!(scene["title"], "甲");
    }

    #[test]
    fn rename_to_self_rewrites_title_only() {
        let dir = temp_dir();
        save_doc(
            &dir.path,
            &save_input("同名", "旧标题", serde_json::json!([])),
        )
        .unwrap();
        let result = rename_doc(&dir.path, "同名", "同名").unwrap();
        assert_eq!(result.file_name, "同名");
        let scene: Value = serde_json::from_str(&read_raw(&dir, "同名")).unwrap();
        assert_eq!(scene["title"], "同名");
        assert_eq!(list_docs(&dir.path).unwrap().len(), 1);
    }

    #[test]
    fn rename_missing_source_errors_and_bad_title_rejected() {
        let dir = temp_dir();
        let err = rename_doc(&dir.path, "不存在", "新名").unwrap_err();
        assert!(matches!(err, AppError::Storage(_)));
        create_doc(&dir.path, "甲").unwrap();
        let err = rename_doc(&dir.path, "甲", "坏/名").unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
        assert!(doc_path(&dir.path, "甲").exists(), "失败不改原文件");

        // 损坏文件改名拒绝（写入侧严格）
        fs::write(doc_path(&dir.path, "损坏"), "坏的 JSON").unwrap();
        let err = rename_doc(&dir.path, "损坏", "修复").unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    // ---- 原子写与目录惰性创建 ----
    #[test]
    fn write_creates_missing_dir_and_leaves_no_tmp_behind() {
        let dir = temp_dir();
        assert!(!dir.path.exists());
        create_doc(&dir.path, "惰性建目录").unwrap();
        assert!(dir.path.is_dir());
        let leftovers: Vec<String> = fs::read_dir(&dir.path)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留 tmp: {leftovers:?}");
    }

    // ---- update_doc_meta ----
    #[test]
    fn update_doc_meta_and_rename_preserve_tags_and_status() {
        let dir = temp_dir();
        save_doc(
            &dir.path,
            &save_input("草图", "草图", serde_json::json!([{ "id": "e1" }])),
        )
        .unwrap();

        let updated = update_doc_meta(
            &dir.path,
            "草图",
            Some(vec![" 工作流 ".to_string(), "#产品".to_string()]),
            Some("archived".to_string()),
        )
        .unwrap();
        assert_eq!(updated.tags, vec!["工作流".to_string(), "产品".to_string()]);
        assert_eq!(updated.status, "archived");

        let renamed = rename_doc(&dir.path, "草图", "新草图").unwrap();
        let doc = get_doc(&dir.path, &renamed.file_name).unwrap();
        assert_eq!(doc.title, "新草图");
        assert_eq!(doc.tags, vec!["工作流".to_string(), "产品".to_string()]);
        assert_eq!(doc.status, "archived");
        let scene: Value = serde_json::from_str(&doc.content).unwrap();
        assert_eq!(scene["elements"], serde_json::json!([{ "id": "e1" }]));

        // 无效状态拒绝
        assert!(
            update_doc_meta(&dir.path, &renamed.file_name, None, Some("bad".to_string())).is_err()
        );
    }

    // ---- 全链路：新建 → 列表 → 保存 → 改名 → 删除 ----
    #[test]
    fn full_chain_create_list_save_rename_delete() {
        let dir = temp_dir();
        assert!(list_docs(&dir.path).unwrap().is_empty(), "目录缺失返回空");

        // 新建
        let created = create_doc(&dir.path, "全链路草图").unwrap();
        assert_eq!(created.file_name, "全链路草图");

        // 列表可见
        let list = list_docs(&dir.path).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "全链路草图");
        assert_eq!(list[0].status, "draft");

        // 保存（upsert：写入元素 + 状态）
        save_doc(
            &dir.path,
            &SaveSketchInput {
                file_name: "全链路草图".to_string(),
                title: "全链路草图".to_string(),
                content: serde_json::json!({
                    "type": "excalidraw",
                    "version": 2,
                    "source": "qynote",
                    "elements": [{ "id": "e1", "type": "rectangle" }],
                    "appState": { "viewBackgroundColor": "#ffffff" },
                    "files": {},
                })
                .to_string(),
                tags: Some(vec!["测试".to_string()]),
                status: Some("archived".to_string()),
            },
        )
        .unwrap();
        let doc = get_doc(&dir.path, "全链路草图").unwrap();
        assert_eq!(doc.status, "archived");
        assert_eq!(doc.tags, vec!["测试".to_string()]);

        // 改名（tags/status/场景保留）
        let renamed = rename_doc(&dir.path, "全链路草图", "改名草图").unwrap();
        assert_eq!(renamed.file_name, "改名草图");
        assert_eq!(list_docs(&dir.path).unwrap().len(), 1);
        let doc = get_doc(&dir.path, "改名草图").unwrap();
        assert_eq!(doc.title, "改名草图");
        assert_eq!(doc.status, "archived");
        assert!(doc.content.contains("rectangle"), "场景元素随改名保留");

        // 删除（幂等）
        assert!(delete_doc(&dir.path, "改名草图").unwrap().deleted);
        assert!(!delete_doc(&dir.path, "改名草图").unwrap().deleted);
        assert!(list_docs(&dir.path).unwrap().is_empty());
    }
}
