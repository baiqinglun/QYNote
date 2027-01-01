//! 同步清单与三方对比（design.md §3.1）。
//!
//! - `Manifest` / `ManifestEntry`：本地基线（`<root>/.qynote-sync/local-manifest.json`）
//!   与远端真相（`<prefix>.qynote-sync/manifest.json`）共用同一结构（camelCase）；
//! - `scan_local`：扫描 `notes/` + `resources/` + `flowcharts/` + `templates/`
//!   与 `sketches/`、`drawio/`、`diary/`、`todos/`（sha256 + mtimeMs），跳过 `.qynote-sync/`、
//!   `*.tmp`、`*.info.md` 与数据库文件；
//!   笔记/资料 meta 从 SQLite 读取；流程图文档、笔记模板、手绘白板与日记
//!   （含日记模板）自包含（kind/标题/标签在 frontmatter 或 JSON 扩展键内，
//!   日记为纯 markdown）→ meta 固定 `None`（调和阶段不触碰 SQLite）；
//! - `plan_sync`：本地文件系统态 × 本地基线 × 远端清单 → 上传/下载/冲突/删除/收敛，
//!   纯函数（除生成新副本 id 外不碰 IO），冲突判定按 D4（保留副本 / LWW）；
//! - `build_merged_manifest`：由基线与执行计划推导本次同步后的新基线。

use std::collections::HashMap;
use std::path::Path;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::notes::model::NoteProperty;
use crate::notes::service::parse_properties_json;
use crate::storage::files;
use crate::storage::library::LibraryPaths;

use super::config::ConflictStrategy;

/// 库内同步目录名（不参与同步）。
pub const SYNC_DIR_NAME: &str = ".qynote-sync";
/// 本地基线清单文件名。
pub const LOCAL_MANIFEST_FILE: &str = "local-manifest.json";
/// 清单格式版本。
pub const MANIFEST_VERSION: u32 = 1;

// ---------------------------------------------------------------------------
// 结构
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u32,
    pub entries: Vec<ManifestEntry>,
}

impl Default for Manifest {
    fn default() -> Self {
        Self {
            version: MANIFEST_VERSION,
            entries: Vec::new(),
        }
    }
}

impl Manifest {
    #[cfg(test)]
    pub fn entry(&self, path: &str) -> Option<&ManifestEntry> {
        self.entries.iter().find(|e| e.path == path)
    }
}

/// 单个同步对象的清单条目。`path` 为库根相对路径（`notes/<uuid>.md`、
/// `resources/<stored_name>`，分隔符统一 `/`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntry {
    pub path: String,
    pub sha256: String,
    pub mtime_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    pub tombstone: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<EntryMeta>,
}

/// 携带的元数据（D3）：笔记 title/kind/status/tags/links/charCount，
/// 资料 name/category/description/mimeType。serde tag 区分类型。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum EntryMeta {
    Note {
        title: String,
        kind: String,
        status: String,
        tags: Vec<String>,
        links: Vec<String>,
        char_count: i64,
        #[serde(default)]
        properties: Vec<NoteProperty>,
    },
    Resource {
        name: String,
        category: String,
        description: String,
        mime_type: String,
        #[serde(default)]
        tags: Vec<String>,
        /// 网页地址（category = web 时有值；旧清单缺省空串，向后兼容）
        #[serde(default)]
        url: String,
    },
}

// ---------------------------------------------------------------------------
// 本地扫描
// ---------------------------------------------------------------------------

/// 扫描本地库（notes + resources + flowcharts + templates + sketches + diary）
/// 生成当前文件系统态清单。
///
/// 笔记：`notes/` 下 `<uuid>.md`（排除 `<uuid>.info.md` 版本说明与 `.tmp`）；
/// meta 从 SQLite 读（title/kind/status/tags/links），charCount 按正文
/// 非空白字符数现算（与保存口径一致）。
/// 资料：`resources/` 递归（排除 `.tmp`）；meta 从 resources 表按 id 读取
/// （stored_name 形如 `<uuid>.<ext>`，`conflict-<uuid>.<ext>` 为冲突副本）。
/// 流程图：`flowcharts/` 下 `*.md`（排除 `.tmp`），自包含 markdown（标题在
/// frontmatter 内）→ meta 固定 `None`（对端调和时跳过元数据、不触碰 SQLite）。
/// 模板：`templates/` 下 `*.md`（排除 `.tmp`），自包含 markdown（kind/tags 在
/// frontmatter 内）→ meta 固定 `None`（同流程图，调和跳过）。
/// 手绘：`sketches/` 下 `*.excalidraw`（排除 `.tmp`），自包含场景 JSON
/// （标题/标签/状态在顶层扩展键内）→ meta 固定 `None`（同流程图，调和跳过）。
/// 日记：`diary/` 递归 `*.md`（排除 `.tmp`，含 `templates/` 子目录下的日记
/// 模板），自包含纯 markdown（无 frontmatter，元数据 = 文件名日期 + mtime）
/// → meta 固定 `None`（同流程图，调和跳过）。
/// 待办：`todos/` 下 `*.json`（排除 `.tmp`，单文件 `todos.json` 自包含）
/// → meta 固定 `None`（同流程图，调和跳过）。
/// 库中无对应行的文件仍参与同步，meta 记 `None`。
pub fn scan_local(paths: &LibraryPaths, conn: &Connection) -> AppResult<Manifest> {
    let note_rows = load_note_meta(conn)?;
    let resource_rows = load_resource_meta(conn)?;
    let mut entries = Vec::new();

    if paths.notes_dir.is_dir() {
        for rel in collect_relative_files(&paths.notes_dir)? {
            let name = rel.rsplit('/').next().unwrap_or(&rel);
            if !name.ends_with(".md") || name.ends_with(".info.md") || name.ends_with(".tmp") {
                continue;
            }
            let abs = paths.notes_dir.join(&rel);
            let mut entry = scan_file_entry(&format!("notes/{rel}"), &abs)?;
            if let Some(meta) = note_rows.get(entry.path.as_str()) {
                let mut meta = meta.clone();
                if let EntryMeta::Note { char_count, .. } = &mut meta {
                    *char_count = count_non_whitespace(&abs);
                }
                entry.meta = Some(meta);
            }
            entries.push(entry);
        }
    }

    if paths.resources_dir.is_dir() {
        for rel in collect_relative_files(&paths.resources_dir)? {
            if rel.ends_with(".tmp") {
                continue;
            }
            let rel = rel.replace('\\', "/");
            let abs = paths.resources_dir.join(&rel);
            let mut entry = scan_file_entry(&format!("resources/{rel}"), &abs)?;
            if let Some(meta) = resource_rows.get(entry.path.as_str()) {
                entry.meta = Some(meta.clone());
            }
            entries.push(entry);
        }
    }

    if paths.flowcharts_dir.is_dir() {
        for rel in collect_relative_files(&paths.flowcharts_dir)? {
            let name = rel.rsplit(['/', '\\']).next().unwrap_or(&rel);
            if !name.ends_with(".md") || name.ends_with(".tmp") {
                continue;
            }
            let rel = rel.replace('\\', "/");
            let abs = paths.flowcharts_dir.join(&rel);
            // 自包含文档：无 SQLite 元数据，meta 固定 None（调和跳过）
            let entry = scan_file_entry(&format!("flowcharts/{rel}"), &abs)?;
            entries.push(entry);
        }
    }

    if paths.templates_dir.is_dir() {
        for rel in collect_relative_files(&paths.templates_dir)? {
            let name = rel.rsplit(['/', '\\']).next().unwrap_or(&rel);
            if !name.ends_with(".md") || name.ends_with(".tmp") {
                continue;
            }
            let rel = rel.replace('\\', "/");
            let abs = paths.templates_dir.join(&rel);
            // 自包含文档：无 SQLite 元数据，meta 固定 None（调和跳过）
            let entry = scan_file_entry(&format!("templates/{rel}"), &abs)?;
            entries.push(entry);
        }
    }

    if paths.sketches_dir.is_dir() {
        for rel in collect_relative_files(&paths.sketches_dir)? {
            let name = rel.rsplit(['/', '\\']).next().unwrap_or(&rel);
            if !name.ends_with(".excalidraw") || name.ends_with(".tmp") {
                continue;
            }
            let rel = rel.replace('\\', "/");
            let abs = paths.sketches_dir.join(&rel);
            // 自包含文档：无 SQLite 元数据，meta 固定 None（调和跳过）
            let entry = scan_file_entry(&format!("sketches/{rel}"), &abs)?;
            entries.push(entry);
        }
    }

    // drawio 文件与伴随的标签、状态、预览各自按内容同步。只接受编辑器能打开的平级文件。
    if paths.drawio_dir.is_dir() {
        if paths.drawio_dir.is_symlink() {
            return Err(AppError::Storage("图表同步目录不能是符号链接".into()));
        }
        for item in std::fs::read_dir(&paths.drawio_dir)? {
            let item = item?;
            if !item.file_type()?.is_file() {
                continue;
            }
            let path = format!("drawio/{}", item.file_name().to_string_lossy());
            if is_drawio_path(&path) {
                entries.push(scan_file_entry(&path, &item.path())?);
            }
        }
    }

    if paths.diary_dir.is_dir() {
        for rel in collect_relative_files(&paths.diary_dir)? {
            let name = rel.rsplit(['/', '\\']).next().unwrap_or(&rel);
            if !name.ends_with(".md") || name.ends_with(".tmp") {
                continue;
            }
            let rel = rel.replace('\\', "/");
            let abs = paths.diary_dir.join(&rel);
            // 自包含文档：无 SQLite 元数据，meta 固定 None（调和跳过）
            let entry = scan_file_entry(&format!("diary/{rel}"), &abs)?;
            entries.push(entry);
        }
    }

    if paths.todos_dir.is_dir() {
        for rel in collect_relative_files(&paths.todos_dir)? {
            let name = rel.rsplit(['/', '\\']).next().unwrap_or(&rel);
            if !name.ends_with(".json") || name.ends_with(".tmp") {
                continue;
            }
            let rel = rel.replace('\\', "/");
            let abs = paths.todos_dir.join(&rel);
            // 自包含文档：无 SQLite 元数据，meta 固定 None（调和跳过）
            let entry = scan_file_entry(&format!("todos/{rel}"), &abs)?;
            entries.push(entry);
        }
    }

    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(Manifest {
        version: MANIFEST_VERSION,
        entries,
    })
}

/// 正文非空白字符数（与 notes::service 保存口径一致）。
fn count_non_whitespace(path: &Path) -> i64 {
    std::fs::read_to_string(path)
        .map(|text| text.chars().filter(|c| !c.is_whitespace()).count() as i64)
        .unwrap_or(0)
}

/// 递归收集目录下全部普通文件的相对路径（`/` 分隔，已排序）。
fn collect_relative_files(dir: &Path) -> AppResult<Vec<String>> {
    let mut out = Vec::new();
    walk_files(dir, dir, &mut out)?;
    out.sort();
    Ok(out)
}

fn walk_files(root: &Path, dir: &Path, out: &mut Vec<String>) -> AppResult<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            walk_files(root, &path, out)?;
        } else if path.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(|_| AppError::Storage(format!("相对路径计算失败: {}", path.display())))?
                .to_string_lossy()
                .to_string();
            out.push(rel);
        }
    }
    Ok(())
}

/// 单文件 → ManifestEntry（sha256 + mtimeMs；IO 错误向上传播）。
fn scan_file_entry(path: &str, abs: &Path) -> AppResult<ManifestEntry> {
    let sha256 = files::file_hash_hex(abs)?
        .ok_or_else(|| AppError::Storage(format!("扫描时文件消失: {path}")))?;
    Ok(ManifestEntry {
        path: path.to_string(),
        sha256,
        mtime_ms: fs_mtime_ms(abs),
        size_bytes: Some(std::fs::metadata(abs)?.len()),
        tombstone: false,
        meta: None,
    })
}

/// 文件修改时间（Unix 毫秒）；取不到时返回 0。
fn fs_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 读取全部笔记元数据（key = `notes/<uuid>.md`）。
fn load_note_meta(conn: &Connection) -> AppResult<HashMap<String, EntryMeta>> {
    let mut tags_map: HashMap<String, Vec<String>> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT nt.note_id, t.name FROM note_tags nt \
             JOIN tags t ON nt.tag_id = t.id ORDER BY t.name",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, tag) = row?;
            tags_map.entry(id).or_default().push(tag);
        }
    }

    let mut links_map: HashMap<String, Vec<String>> = HashMap::new();
    {
        let mut stmt =
            conn.prepare("SELECT source_id, target_id FROM note_links ORDER BY target_id")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (id, target) = row?;
            links_map.entry(id).or_default().push(target);
        }
    }

    let mut out = HashMap::new();
    let mut stmt = conn.prepare("SELECT id, kind, title, status, properties_json FROM notes")?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    for row in rows {
        let (id, kind, title, status, props_raw) = row?;
        out.insert(
            format!("notes/{id}.md"),
            EntryMeta::Note {
                title,
                kind,
                status,
                tags: tags_map.remove(&id).unwrap_or_default(),
                links: links_map.remove(&id).unwrap_or_default(),
                char_count: 0,
                properties: parse_properties_json(&props_raw),
            },
        );
    }
    Ok(out)
}

/// 读取全部资料元数据（key = `resources/<stored_name>`）。
fn load_resource_meta(conn: &Connection) -> AppResult<HashMap<String, EntryMeta>> {
    let mut out = HashMap::new();
    let mut stmt = conn.prepare(
        "SELECT stored_name, name, category, description, mime_type, tags_json, url FROM resources",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, String>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
        ))
    })?;
    for row in rows {
        let (stored_name, name, category, description, mime_type, tags_raw, url) = row?;
        out.insert(
            format!("resources/{stored_name}"),
            EntryMeta::Resource {
                name,
                category,
                description,
                mime_type,
                tags: crate::resources::service::parse_tags_json(&tags_raw),
                url,
            },
        );
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// 远端路径校验（防清单注入路径穿越）
// ---------------------------------------------------------------------------

fn is_drawio_path(path: &str) -> bool {
    let Some(name) = path.strip_prefix("drawio/") else { return false };
    let Some(stem) = name.strip_suffix(".drawio").or_else(|| name.strip_suffix(".drawio.meta.json")) else {
        return false;
    };
    !stem.is_empty()
        && crate::drawio::store::sanitize_file_name(stem).is_ok_and(|clean| clean == stem)
}

/// 校验清单路径：必须位于 `drawio/`、`notes/`、`resources/`、`flowcharts/`、`templates/`、
/// `sketches/`、`diary/` 或 `todos/` 下，不得包含 `..`、反斜杠、以 `/` 开头或空段。
pub fn validate_sync_path(path: &str) -> AppResult<()> {
    let ok = (path.starts_with("notes/")
        || path.starts_with("resources/")
        || path.starts_with("flowcharts/")
        || path.starts_with("templates/")
        || path.starts_with("sketches/")
        || is_drawio_path(path)
        || path.starts_with("diary/")
        || path.starts_with("todos/"))
        && !path.contains('\\')
        && !path.starts_with('/')
        && !path.ends_with('/')
        && path
            .split('/')
            .all(|seg| !seg.is_empty() && seg != "." && seg != "..");
    if ok {
        Ok(())
    } else {
        Err(AppError::Storage(format!("清单包含非法路径: {path}")))
    }
}

// ---------------------------------------------------------------------------
// 三方对比与冲突判定
// ---------------------------------------------------------------------------

/// 单侧状态（本地文件系统侧只可能是 `Live`；基线与远端可有墓碑）。
#[derive(Debug, Clone, PartialEq)]
enum SideState {
    Live(ManifestEntry),
    Tombstone(ManifestEntry),
}

/// 冲突中「谁保留在原路径」。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictWinner {
    /// 本地版本保留在原路径。
    Local,
    /// 远端版本保留在原路径。
    Remote,
    /// 删除胜出（原路径删除，仅墓碑）。
    Deletion,
}

/// 冲突副本内容来源：远端对象下载 / 本地文件复制。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CopySource {
    RemoteContent,
    LocalFile,
}

/// 冲突副本落盘计划。
#[derive(Debug, Clone, PartialEq)]
pub struct PlanCopy {
    /// 新副本的库根相对路径。
    pub path: String,
    pub entry: ManifestEntry,
    pub source: CopySource,
}

/// 单条冲突的裁决结果。
#[derive(Debug, Clone, PartialEq)]
pub struct PlanConflict {
    pub path: String,
    pub winner: ConflictWinner,
    /// 胜者留在原路径的条目（`Deletion` 时为 `None`）。
    pub canonical_entry: Option<ManifestEntry>,
    /// 删除胜出时的墓碑条目。
    pub tombstone_entry: Option<ManifestEntry>,
    /// 保留副本策略下败者内容的落盘计划。
    pub copy: Option<PlanCopy>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PlanUpload {
    pub path: String,
    pub entry: ManifestEntry,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PlanDownload {
    pub path: String,
    pub entry: ManifestEntry,
}

/// 三方对比执行计划（动作列表，供 engine 逐项执行）。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SyncPlan {
    pub uploads: Vec<PlanUpload>,
    pub downloads: Vec<PlanDownload>,
    pub conflicts: Vec<PlanConflict>,
    /// 图表冲突时，另一半文件即使无冲突，也随同复制到同名副本。
    pub companions: Vec<(String, PlanCopy)>,
    /// 远端对象删除（墓碑收敛 + 本端删除传播），元素为库根相对路径。
    pub remote_deletes: Vec<String>,
    /// 本地文件删除（远端墓碑应用 / LWW 删除胜出），元素为库根相对路径。
    pub local_deletes: Vec<String>,
    /// 需记入新基线的墓碑条目（本端删除，保留一个周期供对端感知）。
    pub tombstones: Vec<ManifestEntry>,
    /// 从新基线中整体移除的路径（双侧删除已收敛）。
    pub converged: Vec<String>,
    /// 三方一致、无需动作的路径数。
    pub unchanged: usize,
}

/// 生成冲突副本文件路径：
/// - 笔记：`<新uuid>.conflict-<unixMs>.md`（调和时按 uuid 前缀提取 id 入库）；
/// - 流程图：`flowcharts/conflict-<新uuid>.md`（自包含文档，副本留在同目录）；
/// - 模板：`templates/conflict-<新uuid>.md`（同流程图，副本留在同目录）；
/// - 手绘：`sketches/conflict-<新uuid>.excalidraw`（同流程图，副本留在同目录）；
/// - 日记：`diary/conflict-<新uuid>.md`（纯 markdown，副本留在同目录；
///   `diary/templates/` 下的日记模板副本同样留在该子目录）；
/// - 待办：`todos/conflict-<新uuid>.json`（单文件 JSON，副本留在同目录）；
/// - 资料：`conflict-<新uuid>.<原扩展名>`。
fn conflict_copy_path(original_path: &str, now_ms: i64) -> String {
    let uuid = uuid::Uuid::new_v4().to_string();
    if original_path.starts_with("notes/") {
        format!("notes/{uuid}.conflict-{now_ms}.md")
    } else if original_path.starts_with("flowcharts/") {
        format!("flowcharts/conflict-{uuid}.md")
    } else if original_path.starts_with("templates/ai-prompts/") {
        format!("templates/ai-prompts/conflict-{uuid}.md")
    } else if original_path.starts_with("templates/") {
        format!("templates/conflict-{uuid}.md")
    } else if original_path.starts_with("sketches/") {
        format!("sketches/conflict-{uuid}.excalidraw")
    } else if original_path.starts_with("drawio/") {
        let suffix = if original_path.ends_with(".meta.json") { ".meta.json" } else { "" };
        format!("drawio/conflict-{uuid}.drawio{suffix}")
    } else if original_path.starts_with("diary/templates/") {
        format!("diary/templates/conflict-{uuid}.md")
    } else if original_path.starts_with("diary/") {
        format!("diary/conflict-{uuid}.md")
    } else if original_path.starts_with("todos/") {
        format!("todos/conflict-{uuid}.json")
    } else {
        let ext = original_path
            .rsplit('/')
            .next()
            .and_then(|name| name.split_once('.'))
            .map(|(_, ext)| ext)
            .unwrap_or("");
        if ext.is_empty() {
            format!("resources/conflict-{uuid}")
        } else {
            format!("resources/conflict-{uuid}.{ext}")
        }
    }
}

/// 为败者构造副本条目：内容哈希不变，标题/名称追加「（冲突副本）」。
fn make_copy_entry(loser: &ManifestEntry, copy_path: &str, now_ms: i64) -> ManifestEntry {
    let meta = loser.meta.as_ref().map(|meta| match meta {
        EntryMeta::Note {
            title,
            kind,
            status,
            tags,
            links,
            char_count,
            properties,
        } => EntryMeta::Note {
            title: format!("{title}（冲突副本）"),
            kind: kind.clone(),
            status: status.clone(),
            tags: tags.clone(),
            links: links.clone(),
            char_count: *char_count,
            properties: properties.clone(),
        },
        EntryMeta::Resource {
            name,
            category,
            description,
            mime_type,
            tags,
            url,
        } => EntryMeta::Resource {
            name: format!("{name}（冲突副本）"),
            category: category.clone(),
            description: description.clone(),
            mime_type: mime_type.clone(),
            tags: tags.clone(),
            url: url.clone(),
        },
    });
    ManifestEntry {
        path: copy_path.to_string(),
        sha256: loser.sha256.clone(),
        mtime_ms: now_ms,
        size_bytes: loser.size_bytes,
        tombstone: false,
        meta,
    }
}

/// 造墓碑条目（保留原 sha256 与 meta 供对端参考）。
fn make_tombstone(source: &ManifestEntry, now_ms: i64) -> ManifestEntry {
    ManifestEntry {
        path: source.path.clone(),
        sha256: source.sha256.clone(),
        mtime_ms: now_ms,
        size_bytes: source.size_bytes,
        tombstone: true,
        meta: source.meta.clone(),
    }
}

/// LWW 胜者：mtime 新者胜；同 mtime 比 sha256 大者胜（D4）。
fn lww_pick(a: &ManifestEntry, b: &ManifestEntry) -> ManifestEntry {
    if a.mtime_ms > b.mtime_ms {
        a.clone()
    } else if b.mtime_ms > a.mtime_ms {
        b.clone()
    } else if a.sha256 >= b.sha256 {
        a.clone()
    } else {
        b.clone()
    }
}

/// 三方对比（design.md §3.1）。
///
/// - `local_scan`：当前文件系统态（元素 `tombstone` 恒 false）；
/// - `local_manifest`：上次同步完成时的基线（可含墓碑）；
/// - `remote_manifest`：云端真相（可含墓碑）；
/// - `now_ms`：本次对比时刻（墓碑 mtime 与副本命名用）。
///
/// 删除传播只认墓碑（远端条目缺失视为「远端清单丢失该对象」，按重新上传处理，
/// 防止桶被清空时误删本地数据）；双侧确认删除后条目收敛、远端对象一并清理。
pub fn plan_sync(
    local_scan: &Manifest,
    local_manifest: &Manifest,
    remote_manifest: &Manifest,
    strategy: ConflictStrategy,
    now_ms: i64,
) -> SyncPlan {
    let scan_map: HashMap<&str, &ManifestEntry> = local_scan
        .entries
        .iter()
        .map(|e| (e.path.as_str(), e))
        .collect();
    let base_map: HashMap<&str, &ManifestEntry> = local_manifest
        .entries
        .iter()
        .map(|e| (e.path.as_str(), e))
        .collect();
    let remote_map: HashMap<&str, &ManifestEntry> = remote_manifest
        .entries
        .iter()
        .map(|e| (e.path.as_str(), e))
        .collect();

    let mut paths: Vec<&str> = scan_map
        .keys()
        .chain(base_map.keys())
        .chain(remote_map.keys())
        .copied()
        .collect();
    paths.sort_unstable();
    paths.dedup();

    let mut plan = SyncPlan::default();

    for path in paths {
        let to_state = |e: &ManifestEntry| {
            if e.tombstone {
                SideState::Tombstone(e.clone())
            } else {
                SideState::Live(e.clone())
            }
        };
        // 本地文件系统侧只有「文件存在 / 不存在」两种形态（扫描不产生墓碑），
        // 基线与远端才可能有墓碑条目。
        let l = scan_map.get(path).map(|e| (*e).clone());
        let b = base_map.get(path).map(|&e| to_state(e));
        let r = remote_map.get(path).map(|&e| to_state(e));

        match (l, b, r) {
            // 本端从未见过该路径：远端墓碑与本端无关（忽略）；
            // 远端 live 内容则拉取（新设备首拉全量 / 对端删除复活后本端缺条目）
            (None, None, None | Some(SideState::Tombstone(_))) => {}
            (None, None, Some(SideState::Live(remote_entry))) => {
                plan.downloads.push(PlanDownload {
                    path: path.to_string(),
                    entry: remote_entry,
                });
            }

            // ---- 本地新增（基线无条目或为墓碑）：远端无内容 → 上传 ----
            (
                Some(entry),
                None | Some(SideState::Tombstone(_)),
                None | Some(SideState::Tombstone(_)),
            ) => plan.uploads.push(PlanUpload {
                path: path.to_string(),
                entry,
            }),

            // ---- 本地存在、远端有 live 内容、基线缺失或墓碑：按内容异同裁决 ----
            (
                Some(entry),
                None | Some(SideState::Tombstone(_)),
                Some(SideState::Live(remote_entry)),
            ) => {
                if entry.sha256 == remote_entry.sha256 {
                    plan.unchanged += 1;
                } else {
                    apply_both_modified(&mut plan, path, &entry, &remote_entry, strategy, now_ms);
                }
            }

            // ---- 基线 live、本地存在、远端条目缺失：重新上传（删除只认墓碑）----
            (Some(entry), Some(SideState::Live(_)), None) => plan.uploads.push(PlanUpload {
                path: path.to_string(),
                entry,
            }),

            // ---- 基线 live、本地存在、远端 live：四方对比 ----
            (
                Some(entry),
                Some(SideState::Live(base_entry)),
                Some(SideState::Live(remote_entry)),
            ) => {
                let local_unchanged = entry.sha256 == base_entry.sha256;
                let remote_unchanged = remote_entry.sha256 == base_entry.sha256;
                if local_unchanged && remote_unchanged {
                    plan.unchanged += 1;
                } else if local_unchanged {
                    plan.downloads.push(PlanDownload {
                        path: path.to_string(),
                        entry: remote_entry,
                    });
                } else if remote_unchanged {
                    plan.uploads.push(PlanUpload {
                        path: path.to_string(),
                        entry,
                    });
                } else {
                    apply_both_modified(&mut plan, path, &entry, &remote_entry, strategy, now_ms);
                }
            }

            // ---- 基线 live、本地存在、远端墓碑 ----
            (
                Some(entry),
                Some(SideState::Live(base_entry)),
                Some(SideState::Tombstone(remote_tombstone)),
            ) => {
                if entry.sha256 == base_entry.sha256 {
                    // 远端已删、本端未改 → 应用删除（写墓碑 + 清理远端对象）
                    plan.local_deletes.push(path.to_string());
                    plan.remote_deletes.push(path.to_string());
                    plan.tombstones
                        .push(make_tombstone(&remote_tombstone, now_ms));
                } else {
                    // 本端已改、远端已删 → 冲突策略（改 vs 删）
                    apply_delete_vs_modify(
                        &mut plan,
                        path,
                        Some(&entry),
                        &remote_tombstone,
                        strategy,
                        now_ms,
                    );
                }
            }

            // ---- 基线 live、本地已删、远端无内容或与基线一致 → 本端删除传播 ----
            (None, Some(SideState::Live(base_entry)), None) => {
                plan.remote_deletes.push(path.to_string());
                plan.tombstones.push(make_tombstone(&base_entry, now_ms));
            }
            (None, Some(SideState::Live(base_entry)), Some(SideState::Live(remote_entry))) => {
                if remote_entry.sha256 == base_entry.sha256 {
                    plan.remote_deletes.push(path.to_string());
                    plan.tombstones.push(make_tombstone(&remote_entry, now_ms));
                } else {
                    // 本端删除期间远端又修改过 → 走删除 vs 改 的冲突策略
                    apply_delete_vs_modify(&mut plan, path, None, &remote_entry, strategy, now_ms);
                }
            }

            // ---- 基线 live、本地已删、远端墓碑：双侧删除 → 收敛 ----
            (None, Some(SideState::Live(_)), Some(SideState::Tombstone(_))) => {
                plan.remote_deletes.push(path.to_string());
                plan.converged.push(path.to_string());
            }

            // ---- 基线墓碑（本端早前已删并记录）----
            (None, Some(SideState::Tombstone(_)), None) => {
                // 远端清单已无此条目 → 本端墓碑收敛，直接从基线移除
                plan.converged.push(path.to_string());
            }
            (None, Some(SideState::Tombstone(_)), Some(SideState::Tombstone(_))) => {
                // 双侧墓碑 → 收敛：清理远端残留对象并从基线移除
                plan.remote_deletes.push(path.to_string());
                plan.converged.push(path.to_string());
            }
            (None, Some(SideState::Tombstone(_)), Some(SideState::Live(remote_entry))) => {
                // 远端在删除后又复活 → 重新拉取
                plan.downloads.push(PlanDownload {
                    path: path.to_string(),
                    entry: remote_entry,
                });
            }
        }
    }

    // 先让 XML 与 meta 两个冲突使用同名副本；只有一边冲突时，补齐同侧的另一半。
    let mut drawio_copies = HashMap::new();
    for conflict in &mut plan.conflicts {
        let Some(copy) = conflict.copy.as_mut() else { continue };
        if !conflict.path.starts_with("drawio/") {
            continue;
        }
        let is_meta = conflict.path.ends_with(".meta.json");
        let doc = conflict.path.trim_end_matches(".meta.json");
        let (copy_doc, has_doc, has_meta) = drawio_copies
            .entry((doc, copy.source))
            .or_insert_with(|| (copy.path.trim_end_matches(".meta.json").to_owned(), false, false));
        if is_meta {
            *has_meta = true;
            copy.path = format!("{copy_doc}.meta.json");
        } else {
            *has_doc = true;
            copy.path.clone_from(copy_doc);
        }
        copy.entry.path.clone_from(&copy.path);
    }
    for ((doc, source), (copy_doc, has_doc, has_meta)) in drawio_copies {
        if has_doc && has_meta {
            continue;
        }
        let suffix = if has_doc { ".meta.json" } else { "" };
        let original = format!("{doc}{suffix}");
        let map = if source == CopySource::LocalFile { &scan_map } else { &remote_map };
        if let Some(entry) = map.get(original.as_str()).filter(|entry| !entry.tombstone) {
            let path = format!("{copy_doc}{suffix}");
            plan.companions.push((original, PlanCopy {
                entry: make_copy_entry(entry, &path, now_ms),
                path,
                source,
            }));
        }
    }
    plan
}

/// 冲突裁决：双侧修改（双方都有内容）。
fn apply_both_modified(
    plan: &mut SyncPlan,
    path: &str,
    local: &ManifestEntry,
    remote: &ManifestEntry,
    strategy: ConflictStrategy,
    now_ms: i64,
) {
    match strategy {
        ConflictStrategy::LatestWins => {
            let winner = lww_pick(local, remote);
            let winner_is_local = winner.sha256 == local.sha256;
            plan.conflicts.push(PlanConflict {
                path: path.to_string(),
                winner: if winner_is_local {
                    ConflictWinner::Local
                } else {
                    ConflictWinner::Remote
                },
                canonical_entry: Some(winner.clone()),
                tombstone_entry: None,
                copy: None,
            });
            if winner_is_local {
                plan.uploads.push(PlanUpload {
                    path: path.to_string(),
                    entry: winner,
                });
            } else {
                plan.downloads.push(PlanDownload {
                    path: path.to_string(),
                    entry: winner,
                });
            }
        }
        ConflictStrategy::PreserveCopy => {
            // 本地版本保留原路径并上传；远端败者内容落副本文件（下载来源）
            let copy_path = conflict_copy_path(path, now_ms);
            let copy_entry = make_copy_entry(remote, &copy_path, now_ms);
            plan.conflicts.push(PlanConflict {
                path: path.to_string(),
                winner: ConflictWinner::Local,
                canonical_entry: Some(local.clone()),
                tombstone_entry: None,
                copy: Some(PlanCopy {
                    path: copy_path,
                    entry: copy_entry,
                    source: CopySource::RemoteContent,
                }),
            });
            plan.uploads.push(PlanUpload {
                path: path.to_string(),
                entry: local.clone(),
            });
        }
    }
}

/// 冲突裁决：一侧删除、一侧修改（PRD：走冲突策略而非误删）。
///
/// - `modified_local`：`Some` = 本端修改了文件（内容在本端）；`None` = 本端已删除。
/// - `remote`：远端侧条目（修改后的 live 条目，或墓碑）。
/// - LWW 以「内容侧 mtime 是否严格更新于删除侧 mtime」裁决（删除侧 mtime：
///   本端删除场景为本次对比时刻；远端删除场景为对端写入的墓碑 mtime），
///   删除侧不晚于内容侧时维持删除。
fn apply_delete_vs_modify(
    plan: &mut SyncPlan,
    path: &str,
    modified_local: Option<&ManifestEntry>,
    remote: &ManifestEntry,
    strategy: ConflictStrategy,
    now_ms: i64,
) {
    match strategy {
        ConflictStrategy::LatestWins => {
            let content_survives = match modified_local {
                Some(local) => local.mtime_ms > remote.mtime_ms,
                None => remote.mtime_ms > now_ms,
            };
            match (modified_local, content_survives) {
                (Some(local), true) => {
                    // 本端修改胜出：恢复上传（覆盖远端墓碑）
                    plan.conflicts.push(PlanConflict {
                        path: path.to_string(),
                        winner: ConflictWinner::Local,
                        canonical_entry: Some(local.clone()),
                        tombstone_entry: None,
                        copy: None,
                    });
                    plan.uploads.push(PlanUpload {
                        path: path.to_string(),
                        entry: local.clone(),
                    });
                }
                (Some(_local_discarded), false) => {
                    // 远端删除胜出：删除本地修改
                    plan.conflicts.push(PlanConflict {
                        path: path.to_string(),
                        winner: ConflictWinner::Deletion,
                        canonical_entry: None,
                        tombstone_entry: Some(make_tombstone(remote, now_ms)),
                        copy: None,
                    });
                    plan.local_deletes.push(path.to_string());
                    plan.remote_deletes.push(path.to_string());
                    plan.tombstones.push(make_tombstone(remote, now_ms));
                }
                (None, true) => {
                    // 远端修改胜出：撤销本端删除（重新下载）
                    plan.conflicts.push(PlanConflict {
                        path: path.to_string(),
                        winner: ConflictWinner::Remote,
                        canonical_entry: Some(remote.clone()),
                        tombstone_entry: None,
                        copy: None,
                    });
                    plan.downloads.push(PlanDownload {
                        path: path.to_string(),
                        entry: remote.clone(),
                    });
                }
                (None, false) => {
                    // 本端删除胜出：维持删除
                    plan.conflicts.push(PlanConflict {
                        path: path.to_string(),
                        winner: ConflictWinner::Deletion,
                        canonical_entry: None,
                        tombstone_entry: Some(make_tombstone(remote, now_ms)),
                        copy: None,
                    });
                    plan.remote_deletes.push(path.to_string());
                    plan.tombstones.push(make_tombstone(remote, now_ms));
                }
            }
        }
        ConflictStrategy::PreserveCopy => {
            // 删除路径走删除，修改内容落副本文件，内容不丢
            let copy_path = conflict_copy_path(path, now_ms);
            let content_side = modified_local.unwrap_or(remote);
            let source = if modified_local.is_some() {
                // 先复制并上传，再通过统一的删除路径处理原件，笔记须进入回收站。
                plan.local_deletes.push(path.to_string());
                CopySource::LocalFile
            } else {
                CopySource::RemoteContent
            };
            let tombstone = make_tombstone(remote, now_ms);
            let copy_entry = make_copy_entry(content_side, &copy_path, now_ms);
            plan.conflicts.push(PlanConflict {
                path: path.to_string(),
                winner: ConflictWinner::Deletion,
                canonical_entry: None,
                tombstone_entry: Some(tombstone.clone()),
                copy: Some(PlanCopy {
                    path: copy_path,
                    entry: copy_entry,
                    source,
                }),
            });
            plan.remote_deletes.push(path.to_string());
            plan.tombstones.push(tombstone);
        }
    }
}

/// 由基线与执行计划推导本次同步完成后的新基线（同时是要写回远端的清单）。
pub fn build_merged_manifest(local_manifest: &Manifest, plan: &SyncPlan) -> Manifest {
    let mut entries: HashMap<String, ManifestEntry> = local_manifest
        .entries
        .iter()
        .map(|e| (e.path.clone(), e.clone()))
        .collect();

    for upload in &plan.uploads {
        entries.insert(upload.entry.path.clone(), upload.entry.clone());
    }
    for download in &plan.downloads {
        entries.insert(download.entry.path.clone(), download.entry.clone());
    }
    for conflict in &plan.conflicts {
        if let Some(entry) = &conflict.canonical_entry {
            entries.insert(entry.path.clone(), entry.clone());
        }
        if let Some(tombstone) = &conflict.tombstone_entry {
            entries.insert(tombstone.path.clone(), tombstone.clone());
        }
        if let Some(copy) = &conflict.copy {
            entries.insert(copy.entry.path.clone(), copy.entry.clone());
        }
    }
    for (_, copy) in &plan.companions {
        entries.insert(copy.path.clone(), copy.entry.clone());
    }
    for tombstone in &plan.tombstones {
        entries.insert(tombstone.path.clone(), tombstone.clone());
    }
    for path in &plan.converged {
        entries.remove(path);
    }

    let mut list: Vec<ManifestEntry> = entries.into_values().collect();
    list.sort_by(|a, b| a.path.cmp(&b.path));
    Manifest {
        version: MANIFEST_VERSION,
        entries: list,
    }
}

// ---------------------------------------------------------------------------
// 序列化辅助
// ---------------------------------------------------------------------------

/// 读取本地基线清单；文件缺失返回空清单，损坏返回错误（fail closed）。
pub fn load_local_manifest(manifest_path: &Path) -> AppResult<Manifest> {
    match std::fs::read_to_string(manifest_path) {
        Ok(text) => {
            if text.trim().is_empty() {
                return Ok(Manifest::default());
            }
            serde_json::from_str(&text).map_err(|err| {
                AppError::Storage(format!(
                    "本地同步清单损坏（{}）：{err}",
                    manifest_path.display()
                ))
            })
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Manifest::default()),
        Err(err) => Err(AppError::Io(err)),
    }
}

/// 原子写本地基线清单（tmp + fsync + replace）。
pub fn save_local_manifest(manifest_path: &Path, manifest: &Manifest) -> AppResult<()> {
    if let Some(parent) = manifest_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(manifest)
        .map_err(|err| AppError::Storage(format!("序列化同步清单失败: {err}")))?;
    let tmp = manifest_path.with_extension("json.tmp");
    files::write_tmp_fsync(&tmp, &json)?;
    files::replace_file(&tmp, manifest_path)?;
    Ok(())
}

/// 解析远端清单字节；校验版本与全部路径（防注入）。
pub fn parse_remote_manifest(bytes: &[u8]) -> AppResult<Manifest> {
    let text = String::from_utf8_lossy(bytes);
    if text.trim().is_empty() {
        return Ok(Manifest::default());
    }
    let manifest: Manifest = serde_json::from_str(&text)
        .map_err(|err| AppError::Storage(format!("远端清单无法解析: {err}")))?;
    if manifest.version != MANIFEST_VERSION {
        return Err(AppError::Storage(format!(
            "远端清单版本不受支持: {}（当前支持 {MANIFEST_VERSION}）",
            manifest.version
        )));
    }
    for entry in &manifest.entries {
        validate_sync_path(&entry.path)?;
    }
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ConflictStrategy::{LatestWins, PreserveCopy};

    const NOTE_A: &str = "notes/11111111-2222-4333-8444-555555555555.md";

    fn note_entry(path: &str, content: &str, mtime: i64, title: &str) -> ManifestEntry {
        ManifestEntry {
            path: path.to_string(),
            sha256: files::sha256_hex(content.as_bytes()),
            mtime_ms: mtime,
            size_bytes: None,
            tombstone: false,
            meta: Some(EntryMeta::Note {
                title: title.to_string(),
                kind: "card".to_string(),
                status: "draft".to_string(),
                tags: vec!["t".to_string()],
                links: vec![],
                char_count: content.chars().count() as i64,
                properties: vec![],
            }),
        }
    }

    fn resource_entry(path: &str, content: &str, mtime: i64) -> ManifestEntry {
        ManifestEntry {
            path: path.to_string(),
            sha256: files::sha256_hex(content.as_bytes()),
            mtime_ms: mtime,
            size_bytes: None,
            tombstone: false,
            meta: Some(EntryMeta::Resource {
                name: "sample.png".to_string(),
                category: "image".to_string(),
                description: String::new(),
                mime_type: "image/png".to_string(),
                tags: vec![],
                url: String::new(),
            }),
        }
    }

    fn tombstone_of(entry: &ManifestEntry, mtime: i64) -> ManifestEntry {
        ManifestEntry {
            size_bytes: None,
            tombstone: true,
            mtime_ms: mtime,
            ..entry.clone()
        }
    }

    fn manifest(entries: Vec<ManifestEntry>) -> Manifest {
        Manifest {
            version: MANIFEST_VERSION,
            entries,
        }
    }

    const NOW: i64 = 1_700_000_000_000;

    // ---- 场景 1：本地新增（两策略一致）----
    #[test]
    fn scenario_local_add_uploads() {
        for strategy in [PreserveCopy, LatestWins] {
            let scan = manifest(vec![note_entry(NOTE_A, "新笔记", 100, "新笔记")]);
            let plan = plan_sync(
                &scan,
                &Manifest::default(),
                &Manifest::default(),
                strategy,
                NOW,
            );
            assert_eq!(plan.uploads.len(), 1, "{strategy:?}");
            assert_eq!(plan.uploads[0].path, NOTE_A);
            assert!(plan.downloads.is_empty());
            assert!(plan.conflicts.is_empty());
            assert_eq!(plan.unchanged, 0);
        }
    }

    // ---- 场景 2：远端修改、本地未变 → 下载（两策略一致）----
    #[test]
    fn scenario_remote_modify_downloads() {
        for strategy in [PreserveCopy, LatestWins] {
            let baseline = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
            let scan = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
            let remote = manifest(vec![note_entry(NOTE_A, "v2", 200, "标题")]);
            let plan = plan_sync(&scan, &baseline, &remote, strategy, NOW);
            assert_eq!(plan.downloads.len(), 1, "{strategy:?}");
            assert_eq!(plan.downloads[0].entry.sha256, remote.entries[0].sha256);
            assert!(plan.uploads.is_empty());
            assert!(plan.conflicts.is_empty());
        }
    }

    // ---- 场景 3：双侧修改 → 冲突（两策略）----
    #[test]
    fn scenario_conflict_preserve_copy_keeps_both_versions() {
        let baseline = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
        let scan = manifest(vec![note_entry(NOTE_A, "local-v2", 300, "本地改")]);
        let remote = manifest(vec![note_entry(NOTE_A, "remote-v2", 200, "远端改")]);

        let plan = plan_sync(&scan, &baseline, &remote, PreserveCopy, NOW);
        assert_eq!(plan.conflicts.len(), 1);
        let conflict = &plan.conflicts[0];
        assert_eq!(conflict.winner, ConflictWinner::Local);
        // 本地版本留原路径并上传；远端内容落副本（下载来源）
        assert_eq!(plan.uploads.len(), 1);
        assert_eq!(plan.uploads[0].entry.sha256, scan.entries[0].sha256);
        let copy = conflict.copy.as_ref().unwrap();
        assert_eq!(copy.source, CopySource::RemoteContent);
        assert!(
            copy.path.starts_with("notes/"),
            "副本路径应以 notes/ 开头: {}",
            copy.path
        );
        assert!(copy.path.ends_with(&format!(".conflict-{NOW}.md")));
        assert_ne!(copy.path, NOTE_A);
        // 副本条目内容 = 远端内容，标题带副本后缀
        assert_eq!(copy.entry.sha256, remote.entries[0].sha256);
        match &copy.entry.meta {
            Some(EntryMeta::Note { title, .. }) => assert_eq!(title, "远端改（冲突副本）"),
            other => panic!("副本 meta 应为 Note: {other:?}"),
        }
        // 新基线包含两条
        let merged = build_merged_manifest(&baseline, &plan);
        assert_eq!(merged.entries.len(), 2);
        assert_eq!(merged.entry(NOTE_A).unwrap().sha256, scan.entries[0].sha256);
        assert!(merged.entry(&copy.path).is_some());
    }

    #[test]
    fn scenario_conflict_lww_newer_mtime_wins_and_tie_breaks_by_sha() {
        let baseline = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
        let scan = manifest(vec![note_entry(NOTE_A, "local-v2", 300, "本地改")]);
        let remote_older = manifest(vec![note_entry(NOTE_A, "remote-v2", 200, "远端改")]);
        let plan = plan_sync(&scan, &baseline, &remote_older, LatestWins, NOW);
        assert_eq!(plan.conflicts.len(), 1);
        assert_eq!(plan.conflicts[0].winner, ConflictWinner::Local);
        assert_eq!(plan.uploads.len(), 1);
        assert!(plan.downloads.is_empty());
        assert!(plan.conflicts[0].copy.is_none());

        // 远端更新 → 下载覆盖
        let remote_newer = manifest(vec![note_entry(NOTE_A, "remote-v3", 400, "远端改")]);
        let plan = plan_sync(&scan, &baseline, &remote_newer, LatestWins, NOW);
        assert_eq!(plan.conflicts[0].winner, ConflictWinner::Remote);
        assert_eq!(plan.downloads.len(), 1);
        assert_eq!(
            plan.downloads[0].entry.sha256,
            remote_newer.entries[0].sha256
        );

        // 同 mtime → sha256 大者胜
        let a = note_entry(NOTE_A, "aaaa", 300, "本地改");
        let b = note_entry(NOTE_A, "bbbb", 300, "远端改");
        assert!(a.sha256 < b.sha256);
        let tie_remote = manifest(vec![b.clone()]);
        let tie_scan = manifest(vec![a.clone()]);
        let tie_base = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
        let plan = plan_sync(&tie_scan, &tie_base, &tie_remote, LatestWins, NOW);
        assert_eq!(plan.conflicts[0].winner, ConflictWinner::Remote);
        assert_eq!(plan.downloads[0].entry.sha256, b.sha256);
    }

    // ---- 场景 4：双侧删除 → 收敛（两策略一致）----
    #[test]
    fn scenario_both_deleted_converges_and_cleans_remote_object() {
        for strategy in [PreserveCopy, LatestWins] {
            let baseline = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
            let remote = manifest(vec![tombstone_of(&baseline.entries[0], 200)]);
            let plan = plan_sync(&Manifest::default(), &baseline, &remote, strategy, NOW);
            assert!(plan.converged.contains(&NOTE_A.to_string()), "{strategy:?}");
            assert!(plan.remote_deletes.contains(&NOTE_A.to_string()));
            assert!(plan.uploads.is_empty() && plan.downloads.is_empty());
            // 收敛后基线不再包含该条目
            let merged = build_merged_manifest(&baseline, &plan);
            assert!(merged.entry(NOTE_A).is_none());
        }
    }

    // ---- 场景 5：墓碑收敛（基线墓碑 × 远端墓碑 / 远端缺失 / 远端复活）----
    #[test]
    fn scenario_tombstone_convergence_variants() {
        let tombstoned = tombstone_of(&note_entry(NOTE_A, "v1", 100, "标题"), 150);
        let baseline = manifest(vec![tombstoned.clone()]);

        // 远端仍是墓碑 → 收敛 + 清理远端对象
        let remote = manifest(vec![tombstone_of(&tombstoned, 150)]);
        let plan = plan_sync(&Manifest::default(), &baseline, &remote, PreserveCopy, NOW);
        assert!(plan.converged.contains(&NOTE_A.to_string()));
        assert!(plan.remote_deletes.contains(&NOTE_A.to_string()));

        // 远端条目已消失（对端收敛过）→ 仅本端收敛
        let plan = plan_sync(
            &Manifest::default(),
            &baseline,
            &Manifest::default(),
            LatestWins,
            NOW,
        );
        assert!(plan.converged.contains(&NOTE_A.to_string()));
        assert!(plan.remote_deletes.is_empty());

        // 远端复活 → 重新下载
        let revived = manifest(vec![note_entry(NOTE_A, "复活", 400, "复活")]);
        let plan = plan_sync(&Manifest::default(), &baseline, &revived, PreserveCopy, NOW);
        assert_eq!(plan.downloads.len(), 1);
        assert!(plan.converged.is_empty());
    }

    // ---- 补充：单端删除传播 ----
    #[test]
    fn local_delete_propagates_tombstone_and_remote_object_delete() {
        let baseline = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
        // 远端无变化
        let plan = plan_sync(
            &Manifest::default(),
            &baseline,
            &baseline.clone(),
            PreserveCopy,
            NOW,
        );
        assert!(plan.remote_deletes.contains(&NOTE_A.to_string()));
        assert_eq!(plan.tombstones.len(), 1);
        assert!(plan.tombstones[0].tombstone);
        // 墓碑进入新基线（保留一个周期）
        let merged = build_merged_manifest(&baseline, &plan);
        let kept = merged.entry(NOTE_A).unwrap();
        assert!(kept.tombstone);

        // 下一次同步：基线墓碑 + 远端墓碑 → 收敛
        let plan2 = plan_sync(
            &Manifest::default(),
            &merged,
            &merged,
            PreserveCopy,
            NOW + 1,
        );
        assert!(plan2.converged.contains(&NOTE_A.to_string()));
        let merged2 = build_merged_manifest(&merged, &plan2);
        assert!(merged2.entry(NOTE_A).is_none());
    }

    // ---- 补充：删除 vs 修改 ----
    #[test]
    fn delete_vs_modify_conflict_by_strategy() {
        let baseline = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
        // 本端已删、远端又改了
        let remote_modified = manifest(vec![note_entry(NOTE_A, "remote-v2", 500, "远端改")]);

        // 保留副本：删除路径走删除，远端内容落副本
        let plan = plan_sync(
            &Manifest::default(),
            &baseline,
            &remote_modified,
            PreserveCopy,
            NOW,
        );
        let conflict = plan.conflicts.first().expect("应产生冲突");
        assert_eq!(conflict.winner, ConflictWinner::Deletion);
        let copy = conflict.copy.as_ref().unwrap();
        assert_eq!(copy.source, CopySource::RemoteContent);
        assert!(copy.path.starts_with("notes/"));
        assert_eq!(plan.tombstones.len(), 1);
        assert!(plan.remote_deletes.contains(&NOTE_A.to_string()));

        // LWW：远端修改晚于本端删除时刻 → 远端胜（撤销删除重新下载）
        let later_remote = manifest(vec![note_entry(NOTE_A, "remote-v2", NOW + 1000, "远端改")]);
        let plan = plan_sync(
            &Manifest::default(),
            &baseline,
            &later_remote,
            LatestWins,
            NOW,
        );
        assert_eq!(plan.conflicts[0].winner, ConflictWinner::Remote);
        assert_eq!(plan.downloads.len(), 1);

        // LWW：远端修改早于本端删除时刻 → 删除胜
        let plan = plan_sync(
            &Manifest::default(),
            &baseline,
            &remote_modified,
            LatestWins,
            NOW,
        );
        assert_eq!(plan.conflicts[0].winner, ConflictWinner::Deletion);
        assert!(plan.remote_deletes.contains(&NOTE_A.to_string()));

        // 本端修改、远端墓碑
        let remote_deleted = manifest(vec![tombstone_of(&baseline.entries[0], 200)]);
        let scan = manifest(vec![note_entry(NOTE_A, "local-v2", 300, "本地改")]);

        // 保留副本：本地修改改名落副本，原路径删除
        let plan = plan_sync(&scan, &baseline, &remote_deleted, PreserveCopy, NOW);
        let conflict = plan.conflicts.first().unwrap();
        assert_eq!(conflict.winner, ConflictWinner::Deletion);
        let copy = conflict.copy.as_ref().unwrap();
        assert_eq!(copy.source, CopySource::LocalFile);
        assert_eq!(copy.entry.sha256, scan.entries[0].sha256);

        // LWW：本地修改更新 → 恢复上传
        let plan = plan_sync(&scan, &baseline, &remote_deleted, LatestWins, NOW);
        assert_eq!(plan.conflicts[0].winner, ConflictWinner::Local);
        assert_eq!(plan.uploads.len(), 1);

        // LWW：墓碑更新 → 应用删除
        let fresh_scan = manifest(vec![note_entry(NOTE_A, "local-v2", 100, "本地改")]);
        let newer_tombstone = manifest(vec![tombstone_of(&baseline.entries[0], NOW + 5)]);
        let plan = plan_sync(&fresh_scan, &baseline, &newer_tombstone, LatestWins, NOW);
        assert_eq!(plan.conflicts[0].winner, ConflictWinner::Deletion);
        assert!(plan.local_deletes.contains(&NOTE_A.to_string()));
    }

    #[test]
    fn resource_conflict_copy_uses_conflict_prefix_name() {
        const RES: &str = "resources/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png";
        let baseline = manifest(vec![resource_entry(RES, "old", 100)]);
        let scan = manifest(vec![resource_entry(RES, "local", 300)]);
        let remote = manifest(vec![resource_entry(RES, "remote", 200)]);
        let plan = plan_sync(&scan, &baseline, &remote, PreserveCopy, NOW);
        let copy = plan.conflicts[0].copy.as_ref().unwrap();
        assert!(
            copy.path.starts_with("resources/conflict-"),
            "{}",
            copy.path
        );
        assert!(copy.path.ends_with(".png"));
        match &copy.entry.meta {
            Some(EntryMeta::Resource { name, .. }) => {
                assert_eq!(name, "sample.png（冲突副本）")
            }
            other => panic!("副本 meta 应为 Resource: {other:?}"),
        }
    }

    #[test]
    fn remote_absence_with_live_baseline_reuploads_instead_of_deleting() {
        // 远端清单丢失条目（如桶被清空）→ 重新上传，绝不误删本地
        let baseline = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
        let scan = manifest(vec![note_entry(NOTE_A, "v1", 100, "标题")]);
        let plan = plan_sync(&scan, &baseline, &Manifest::default(), LatestWins, NOW);
        assert_eq!(plan.uploads.len(), 1);
        assert!(plan.local_deletes.is_empty());
    }

    #[test]
    fn remote_only_entries_download_live_and_ignore_tombstones() {
        // 远端 live 条目、本端无基线 → 下载（新设备首拉全量）
        let remote = manifest(vec![note_entry(NOTE_A, "cloud", 100, "云端")]);
        let plan = plan_sync(
            &Manifest::default(),
            &Manifest::default(),
            &remote,
            PreserveCopy,
            NOW,
        );
        assert_eq!(plan.downloads.len(), 1);
        assert!(plan.uploads.is_empty());

        // 远端墓碑、本端无基线 → 忽略（新设备不动自己没有的内容）
        let remote_tomb = manifest(vec![tombstone_of(
            &note_entry(NOTE_A, "cloud", 100, "云端"),
            200,
        )]);
        let plan = plan_sync(
            &Manifest::default(),
            &Manifest::default(),
            &remote_tomb,
            PreserveCopy,
            NOW,
        );
        assert!(plan.downloads.is_empty() && plan.uploads.is_empty());
        assert!(plan.remote_deletes.is_empty());
    }

    // ---- 序列化与路径校验 ----
    #[test]
    fn manifest_serializes_camel_case_and_meta_tags() {
        let entry = note_entry(NOTE_A, "内容", 1, "标题");
        let json = serde_json::to_string(&entry).unwrap();
        assert!(json.contains("\"mtimeMs\""));
        assert!(json.contains("\"sha256\""));
        assert!(json.contains("\"type\":\"note\""));
        assert!(json.contains("\"charCount\""));

        let parsed: ManifestEntry = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, entry);

        let resource = resource_entry("resources/x.png", "b", 1);
        let rjson = serde_json::to_string(&resource).unwrap();
        assert!(rjson.contains("\"type\":\"resource\""));
        assert!(rjson.contains("\"mimeType\""));
    }

    #[test]
    fn validate_sync_path_rejects_traversal_and_foreign_prefixes() {
        assert!(validate_sync_path("notes/a.md").is_ok());
        assert!(validate_sync_path("resources/sub/dir.png").is_ok());
        assert!(validate_sync_path("flowcharts/用户流程.md").is_ok());
        assert!(validate_sync_path("flowcharts/conflict-uuid.md").is_ok());
        assert!(validate_sync_path("templates/读书模板.md").is_ok());
        assert!(validate_sync_path("templates/conflict-uuid.md").is_ok());
        assert!(validate_sync_path("sketches/头脑风暴.excalidraw").is_ok());
        assert!(validate_sync_path("sketches/conflict-uuid.excalidraw").is_ok());
        // diary：条目与 templates 子目录均放行
        assert!(validate_sync_path("diary/2026-12-07.md").is_ok());
        assert!(validate_sync_path("diary/conflict-uuid.md").is_ok());
        assert!(validate_sync_path("diary/templates/晨间复盘.md").is_ok());
        assert!(validate_sync_path("diary/templates/conflict-uuid.md").is_ok());
        assert!(validate_sync_path("sketches/../qynote.db").is_err());
        assert!(validate_sync_path("../escape").is_err());
        assert!(validate_sync_path("notes/../qynote.db").is_err());
        assert!(validate_sync_path("qynote.db").is_err());
        assert!(validate_sync_path("templates/../qynote.db").is_err());
        assert!(validate_sync_path("templates//x.md").is_err());
        assert!(validate_sync_path("flowcharts/../qynote.db").is_err());
        assert!(validate_sync_path("notes//x.md").is_err());
        assert!(validate_sync_path("notes/a\\b.md").is_err());
        assert!(validate_sync_path(".qynote-sync/manifest.json").is_err());
        // diary：越界与空段一律拒绝
        assert!(validate_sync_path("diary/../qynote.db").is_err());
        assert!(validate_sync_path("diary//x.md").is_err());
        assert!(validate_sync_path("diary/templates/../qynote.db").is_err());
        assert!(validate_sync_path("diary/a\\b.md").is_err());
        assert!(validate_sync_path("diary").is_err());
        assert!(validate_sync_path("diary.conflict-uuid.md").is_err());
        // todos：单文件与冲突副本放行
        assert!(validate_sync_path("todos/todos.json").is_ok());
        assert!(validate_sync_path("todos/conflict-uuid.json").is_ok());
        // todos：越界与空段一律拒绝
        assert!(validate_sync_path("todos/../qynote.db").is_err());
        assert!(validate_sync_path("todos//x.json").is_err());
        assert!(validate_sync_path("todos/a\\b.json").is_err());
        assert!(validate_sync_path("todos").is_err());
        assert!(validate_sync_path("todos.conflict-uuid.json").is_err());
    }

    #[test]
    fn conflict_copy_keeps_flowcharts_and_templates_in_own_directory() {
        let copy = conflict_copy_path("flowcharts/用户流程.md", NOW);
        assert!(copy.starts_with("flowcharts/conflict-"), "{}", copy);
        assert!(copy.ends_with(".md"));
        // 模板副本同样留在 templates/ 目录（不散落库根）
        let copy = conflict_copy_path("templates/读书模板.md", NOW);
        assert!(copy.starts_with("templates/conflict-"), "{}", copy);
        assert!(copy.ends_with(".md"));
        let copy = conflict_copy_path(
            "templates/ai-prompts/00000000-0000-4000-8000-000000000001.md",
            NOW,
        );
        assert!(
            copy.starts_with("templates/ai-prompts/conflict-"),
            "{}",
            copy
        );
        // 笔记/资料行为不回归
        assert!(conflict_copy_path(NOTE_A, NOW).starts_with("notes/"));
        assert!(conflict_copy_path("resources/a.png", NOW).starts_with("resources/"));
    }

    #[test]
    fn conflict_copy_keeps_sketches_in_own_directory() {
        let copy = conflict_copy_path("sketches/头脑风暴.excalidraw", NOW);
        assert!(copy.starts_with("sketches/conflict-"), "{}", copy);
        assert!(copy.ends_with(".excalidraw"));
    }

    #[test]
    fn conflict_copy_keeps_diary_in_own_directory() {
        // 日记条目副本留在 diary/ 目录
        let copy = conflict_copy_path("diary/2026-12-07.md", NOW);
        assert!(copy.starts_with("diary/conflict-"), "{}", copy);
        assert!(copy.ends_with(".md"));
        // diary/templates/ 子目录的日记模板副本留在子目录内（不散落 diary/ 根）
        let copy = conflict_copy_path("diary/templates/晨间复盘.md", NOW);
        assert!(
            copy.starts_with("diary/templates/conflict-"),
            "{}",
            copy
        );
        assert!(copy.ends_with(".md"));
        // validate 放行两条副本路径（副本必须可入清单）
        assert!(validate_sync_path(&conflict_copy_path("diary/2026-12-07.md", NOW)).is_ok());
        assert!(
            validate_sync_path(&conflict_copy_path("diary/templates/晨间复盘.md", NOW)).is_ok()
        );
    }

    #[test]
    fn conflict_copy_keeps_todos_in_own_directory() {
        // 待办副本留在 todos/ 目录（单文件 JSON 域）
        let copy = conflict_copy_path("todos/todos.json", NOW);
        assert!(copy.starts_with("todos/conflict-"), "{}", copy);
        assert!(copy.ends_with(".json"));
        // validate 放行副本路径（副本必须可入清单）
        assert!(validate_sync_path(&copy).is_ok());
    }

    #[test]
    fn scan_local_includes_sketches_with_meta_none() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::from_root(dir.path().join("lib"));
        std::fs::create_dir_all(&paths.notes_dir).unwrap();
        std::fs::create_dir_all(&paths.sketches_dir).unwrap();

        let conn = crate::storage::db::open_connection(&paths.db_path).unwrap();
        crate::storage::db::run_migrations(&conn).unwrap();

        // 一篇笔记 + 两篇手绘（其一为 tmp，应被排除）+ 一个非 excalidraw 文件
        let note_path = paths
            .notes_dir
            .join("11111111-2222-4333-8444-555555555555.md");
        std::fs::write(&note_path, "正文").unwrap();
        let sketch_raw = r#"{"type":"excalidraw","version":2,"source":"qynote","elements":[],"appState":{},"files":{},"title":"头脑风暴","tags":[],"status":"draft"}"#;
        std::fs::write(paths.sketches_dir.join("头脑风暴.excalidraw"), sketch_raw).unwrap();
        std::fs::write(paths.sketches_dir.join("草稿.excalidraw.tmp"), "临时").unwrap();
        std::fs::write(paths.sketches_dir.join("说明.txt"), "非手绘").unwrap();

        let scan = scan_local(&paths, &conn).unwrap();
        assert_eq!(
            scan.entries.len(),
            2,
            "笔记 1 + 手绘 1（tmp/非 excalidraw 排除）"
        );

        let sketch = scan
            .entry("sketches/头脑风暴.excalidraw")
            .expect("sketches 条目应纳入扫描");
        assert!(!sketch.tombstone);
        assert_eq!(sketch.sha256, files::sha256_hex(sketch_raw.as_bytes()));
        assert_eq!(sketch.meta, None, "手绘自包含，meta 固定 None（调和跳过）");
    }

    #[test]
    fn scan_local_includes_flowcharts_with_meta_none() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::from_root(dir.path().join("lib"));
        std::fs::create_dir_all(&paths.notes_dir).unwrap();
        std::fs::create_dir_all(&paths.flowcharts_dir).unwrap();

        let conn = crate::storage::db::open_connection(&paths.db_path).unwrap();
        crate::storage::db::run_migrations(&conn).unwrap();

        // 一篇笔记 + 两篇流程图（其一为 tmp，应被排除）+ 一个非 md 文件
        let note_path = paths
            .notes_dir
            .join("11111111-2222-4333-8444-555555555555.md");
        std::fs::write(&note_path, "正文").unwrap();
        std::fs::write(
            paths.flowcharts_dir.join("用户流程.md"),
            "---\ntitle: 用户流程\n---\n\n- 打开商城\n",
        )
        .unwrap();
        std::fs::write(paths.flowcharts_dir.join("草稿.md.tmp"), "临时").unwrap();
        std::fs::write(paths.flowcharts_dir.join("说明.txt"), "非 md").unwrap();

        let scan = scan_local(&paths, &conn).unwrap();
        assert_eq!(scan.entries.len(), 2, "笔记 1 + 流程图 1（tmp/非 md 排除）");

        let flow = scan
            .entry("flowcharts/用户流程.md")
            .expect("flowcharts 条目应纳入扫描");
        assert_eq!(flow.tombstone, false);
        assert_eq!(
            flow.sha256,
            files::sha256_hex("---\ntitle: 用户流程\n---\n\n- 打开商城\n".as_bytes())
        );
        assert_eq!(flow.meta, None, "流程图自包含，meta 固定 None");
    }

    #[test]
    fn scan_local_includes_templates_with_meta_none() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::from_root(dir.path().join("lib"));
        std::fs::create_dir_all(&paths.notes_dir).unwrap();
        std::fs::create_dir_all(&paths.templates_dir).unwrap();

        let conn = crate::storage::db::open_connection(&paths.db_path).unwrap();
        crate::storage::db::run_migrations(&conn).unwrap();

        // 一篇笔记 + 两篇模板（其一为 tmp，应被排除）+ 一个非 md 文件
        let note_path = paths
            .notes_dir
            .join("11111111-2222-4333-8444-555555555555.md");
        std::fs::write(&note_path, "正文").unwrap();
        let tpl_raw = "---\nkind: long\ntags: [读书]\n---\n\n## 总结\n";
        std::fs::write(paths.templates_dir.join("读书笔记模板.md"), tpl_raw).unwrap();
        std::fs::write(paths.templates_dir.join("草稿.md.tmp"), "临时").unwrap();
        std::fs::write(paths.templates_dir.join("说明.txt"), "非 md").unwrap();

        let scan = scan_local(&paths, &conn).unwrap();
        assert_eq!(scan.entries.len(), 2, "笔记 1 + 模板 1（tmp/非 md 排除）");

        let tpl = scan
            .entry("templates/读书笔记模板.md")
            .expect("templates 条目应纳入扫描");
        assert_eq!(tpl.tombstone, false);
        assert_eq!(tpl.sha256, files::sha256_hex(tpl_raw.as_bytes()));
        assert_eq!(tpl.meta, None, "模板自包含，meta 固定 None（调和跳过）");
    }

    #[test]
    fn scan_local_includes_diary_with_meta_none() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::from_root(dir.path().join("lib"));
        std::fs::create_dir_all(&paths.notes_dir).unwrap();
        std::fs::create_dir_all(&paths.diary_dir).unwrap();

        let conn = crate::storage::db::open_connection(&paths.db_path).unwrap();
        crate::storage::db::run_migrations(&conn).unwrap();

        // 一篇笔记 + 两篇日记（其一为 tmp，应被排除）+ 一个非 md 文件
        // + 一篇 templates/ 子目录下的日记模板（递归收录、meta 仍为 None）
        let note_path = paths
            .notes_dir
            .join("11111111-2222-4333-8444-555555555555.md");
        std::fs::write(&note_path, "正文").unwrap();
        let diary_raw = "今天的日记正文";
        std::fs::write(paths.diary_dir.join("2026-12-07.md"), diary_raw).unwrap();
        std::fs::write(paths.diary_dir.join("草稿.md.tmp"), "临时").unwrap();
        std::fs::write(paths.diary_dir.join("说明.txt"), "非 md").unwrap();
        std::fs::create_dir_all(paths.diary_dir.join("templates")).unwrap();
        let diary_tpl_raw = "## 晨间复盘\n";
        std::fs::write(
            paths.diary_dir.join("templates").join("晨间复盘.md"),
            diary_tpl_raw,
        )
        .unwrap();

        let scan = scan_local(&paths, &conn).unwrap();
        assert_eq!(
            scan.entries.len(),
            3,
            "笔记 1 + 日记 1 + 日记模板 1（tmp/非 md 排除）"
        );

        let entry = scan
            .entry("diary/2026-12-07.md")
            .expect("diary 条目应纳入扫描");
        assert!(!entry.tombstone);
        assert_eq!(entry.sha256, files::sha256_hex(diary_raw.as_bytes()));
        assert_eq!(entry.meta, None, "日记自包含，meta 固定 None（调和跳过）");

        let tpl = scan
            .entry("diary/templates/晨间复盘.md")
            .expect("diary/templates 条目应纳入扫描");
        assert_eq!(tpl.sha256, files::sha256_hex(diary_tpl_raw.as_bytes()));
        assert_eq!(tpl.meta, None, "日记模板自包含，meta 固定 None（调和跳过）");
    }

    #[test]
    fn scan_local_includes_todos_with_meta_none() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::from_root(dir.path().join("lib"));
        std::fs::create_dir_all(&paths.notes_dir).unwrap();
        std::fs::create_dir_all(&paths.todos_dir).unwrap();

        let conn = crate::storage::db::open_connection(&paths.db_path).unwrap();
        crate::storage::db::run_migrations(&conn).unwrap();

        // 一篇笔记 + 待办单文件 + 一个 tmp（应被排除）+ 一个非 json 文件
        let note_path = paths
            .notes_dir
            .join("11111111-2222-4333-8444-555555555555.md");
        std::fs::write(&note_path, "正文").unwrap();
        let todos_raw = r#"[{"id":"11111111-2222-4333-8444-555555555555","title":"写周报","done":false,"type":"important-urgent","date":"2026-12-08","createdAt":1,"updatedAt":1}]"#;
        std::fs::write(paths.todos_dir.join("todos.json"), todos_raw).unwrap();
        std::fs::write(paths.todos_dir.join("todos.json.tmp"), "临时").unwrap();
        std::fs::write(paths.todos_dir.join("说明.txt"), "非 json").unwrap();

        let scan = scan_local(&paths, &conn).unwrap();
        assert_eq!(
            scan.entries.len(),
            2,
            "笔记 1 + 待办 1（tmp/非 json 排除）"
        );

        let todos = scan
            .entry("todos/todos.json")
            .expect("todos 条目应纳入扫描");
        assert!(!todos.tombstone);
        assert_eq!(todos.sha256, files::sha256_hex(todos_raw.as_bytes()));
        assert_eq!(todos.meta, None, "待办自包含，meta 固定 None（调和跳过）");
    }

    #[test]
    fn local_manifest_roundtrip_and_missing_returns_default() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".qynote-sync").join("local-manifest.json");
        assert_eq!(load_local_manifest(&path).unwrap(), Manifest::default());

        let manifest = manifest(vec![note_entry(NOTE_A, "v", 1, "t")]);
        save_local_manifest(&path, &manifest).unwrap();
        let loaded = load_local_manifest(&path).unwrap();
        assert_eq!(loaded, manifest);
    }

    #[test]
    fn parse_remote_manifest_rejects_bad_version_and_paths() {
        let good = manifest(vec![note_entry(NOTE_A, "v", 1, "t")]);
        let bytes = serde_json::to_vec(&good).unwrap();
        assert_eq!(parse_remote_manifest(&bytes).unwrap(), good);

        let mut bad_version = good.clone();
        bad_version.version = 99;
        let bytes = serde_json::to_vec(&bad_version).unwrap();
        assert!(parse_remote_manifest(&bytes).is_err());

        let mut bad_path = good.clone();
        bad_path.entries[0].path = "../escape.md".to_string();
        let bytes = serde_json::to_vec(&bad_path).unwrap();
        assert!(parse_remote_manifest(&bytes).is_err());

        assert_eq!(parse_remote_manifest(b"").unwrap(), Manifest::default());
    }

    #[test]
    fn scan_local_collects_notes_and_resources_with_meta() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::from_root(dir.path().join("lib"));
        std::fs::create_dir_all(&paths.notes_dir).unwrap();
        std::fs::create_dir_all(&paths.resources_dir).unwrap();

        let conn = crate::storage::db::open_connection(&paths.db_path).unwrap();
        crate::storage::db::run_migrations(&conn).unwrap();

        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('11111111-2222-4333-8444-555555555555', 'card', '扫描标题', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO tags (id, name) VALUES (1, '扫描')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO note_tags (note_id, tag_id) VALUES ('11111111-2222-4333-8444-555555555555', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO resources (id, name, stored_name, extension, mime_type, size_bytes, sha256, \
             category, description, created_at, updated_at) \
             VALUES ('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', '样例', \
             'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png', 'png', 'image/png', 4, 'aa', 'image', '', 'x', 'x')",
            [],
        )
        .unwrap();

        let note_path = paths
            .notes_dir
            .join("11111111-2222-4333-8444-555555555555.md");
        std::fs::write(&note_path, "正文内容").unwrap();
        std::fs::write(
            paths
                .notes_dir
                .join("11111111-2222-4333-8444-555555555555.info.md"),
            "# 版本说明",
        )
        .unwrap();
        std::fs::write(paths.notes_dir.join("draft.md.tmp"), "临时").unwrap();
        let res_path = paths
            .resources_dir
            .join("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png");
        std::fs::write(&res_path, b"DATA").unwrap();

        let scan = scan_local(&paths, &conn).unwrap();
        assert_eq!(scan.entries.len(), 2, "只扫描笔记与资料，排除 info/tmp");
        let note = scan.entry(NOTE_A).unwrap();
        match &note.meta {
            Some(EntryMeta::Note {
                title,
                tags,
                kind,
                char_count,
                ..
            }) => {
                assert_eq!(title, "扫描标题");
                assert_eq!(tags, &vec!["扫描".to_string()]);
                assert_eq!(kind, "card");
                assert_eq!(*char_count, 4);
            }
            other => panic!("笔记 meta 缺失: {other:?}"),
        }
        assert_eq!(note.sha256, files::sha256_hex("正文内容".as_bytes()));

        let res = scan
            .entry("resources/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png")
            .unwrap();
        match &res.meta {
            Some(EntryMeta::Resource {
                name, mime_type, ..
            }) => {
                assert_eq!(name, "样例");
                assert_eq!(mime_type, "image/png");
            }
            other => panic!("资料 meta 缺失: {other:?}"),
        }
    }

    #[test]
    fn scan_local_includes_web_carrier_with_url_meta() {
        let dir = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::from_root(dir.path().join("lib"));
        std::fs::create_dir_all(&paths.notes_dir).unwrap();
        std::fs::create_dir_all(&paths.resources_dir).unwrap();

        let mut conn = crate::storage::db::open_connection(&paths.db_path).unwrap();
        crate::storage::db::run_migrations(&conn).unwrap();

        // 通过服务层建 web 行 + 载体文件
        let item = crate::resources::service::add_web_resource(
            &mut conn,
            &paths.resources_dir,
            crate::resources::model::AddWebResourceInput {
                title: "网页".to_string(),
                url: "https://sync.example.com".to_string(),
                description: None,
                tags: vec![],
            },
        )
        .unwrap();

        let scan = scan_local(&paths, &conn).unwrap();
        assert_eq!(scan.entries.len(), 1, "仅 web 载体文件");
        let entry = scan
            .entry(&format!("resources/{}.web", item.id))
            .unwrap();
        assert_eq!(entry.sha256, item.sha256, "清单 hash 取载体文件真实值");
        match &entry.meta {
            Some(EntryMeta::Resource {
                name,
                category,
                url,
                mime_type,
                ..
            }) => {
                assert_eq!(name, "网页");
                assert_eq!(category, "web");
                assert_eq!(url, "https://sync.example.com");
                assert_eq!(mime_type, "");
            }
            other => panic!("web 载体 meta 缺失: {other:?}"),
        }
    }
}
