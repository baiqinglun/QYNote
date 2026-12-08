//! 日记文件存储：`<root>/diary/YYYY-MM-DD.md` 条目与 `diary/templates/<名称>.md`
//! 模板的文件 CRUD（design.md §2.2）。
//!
//! - 条目文件名即日期（`YYYY-MM-DD.md`，一天一篇，重复保存即覆盖）；
//!   模板文件名即模板名，两者均为纯 markdown 正文，无 frontmatter；
//! - 写入一律 tmp + fsync + 原子替换（复用 `storage::files`，Windows 安全）；
//! - 日期在命令层入口经 `parse_entry_date` 校验（先 `^\d{4}-\d{2}-\d{2}$`
//!   正则再 `NaiveDate` 解析），任何路径构造之前失败即 `InvalidInput`；
//! - 模板名清洗：非法字符（`/\:*?"<>|` 与控制字符）过滤、首尾空白剥除、
//!   结尾 `.md` 剥除；清洗后为空回退 `DEFAULT_TEMPLATE_NAME`；Windows 保留
//!   设备名拒绝（照 flowcharts，避免落盘时才报含混的 OS 错误）；
//! - 模板命名冲突（save/rename 目标已存在）自动追加 `-2`、`-3`… 后缀；
//! - rename = 读旧内容写新文件 + 删旧文件（大小写改名在 Windows 上指向
//!   同一文件，按 `same_stem` 短路跳过）；
//! - 读取容错：`list_entries` 跳过 `templates/` 子目录与非日期文件名
//!   （`*.tmp` 天然不匹配日期形状），不报错；
//! - `updatedAt` = 文件 mtime 的 Unix 毫秒数（取不到为 0）。

use std::fs;
use std::path::{Path, PathBuf};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::storage::files;

/// 模板名兜底值：清洗后为空时使用。
pub const DEFAULT_TEMPLATE_NAME: &str = "日记模板";

/// 模板子目录名（相对 diary 根）。
const TEMPLATES_SUBDIR: &str = "templates";

/// 文件名禁止字符（Windows 保留字符集，与 flowcharts 同表）。
const FORBIDDEN_CHARS: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];
/// Windows 保留设备名（不区分大小写），不可作为模板名。
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

// ---------------------------------------------------------------------------
// IPC 载荷（camelCase，前端 lib/api.ts / types.ts 按此镜像）
// ---------------------------------------------------------------------------

/// 日记列表项（轻量：不返回正文，正文走 `diary_get`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiaryEntryMeta {
    /// 条目日期，`YYYY-MM-DD`。
    pub entry_date: String,
    /// 文件修改时间（Unix 毫秒；文件缺失时为 0）。
    pub updated_at: u64,
}

/// 单篇日记全文。日期不存在时 `exists = false`、`content` 为空（不报错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiaryEntry {
    pub entry_date: String,
    pub exists: bool,
    pub content: String,
    /// 文件修改时间（Unix 毫秒；`exists = false` 时为 0）。
    pub updated_at: u64,
}

/// 日记模板（正文即文件原始全文）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiaryTemplate {
    pub name: String,
    pub content: String,
    /// 文件修改时间（Unix 毫秒）。
    pub updated_at: u64,
}

/// 保存日记入参：`entry_date` 为 `YYYY-MM-DD`（严格校验）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDiaryInput {
    pub entry_date: String,
    #[serde(default)]
    pub content: String,
}

/// 保存日记模板入参：`name` 会被清洗，冲突自动 `-2`。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDiaryTemplateInput {
    pub name: String,
    #[serde(default)]
    pub content: String,
}

/// 删除结果：文件不存在时 `deleted = false`（幂等，不报错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub deleted: bool,
}

// ---------------------------------------------------------------------------
// 日期校验（在任何路径构造之前执行）
// ---------------------------------------------------------------------------

/// 日期形状：`^\d{4}-\d{2}-\d{2}$`。
fn matches_date_shape(raw: &str) -> bool {
    regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$")
        .is_ok_and(|re| re.is_match(raw))
}

/// 命令层入口日期校验：先形状正则、再真实日期解析，二者任一失败
/// → `InvalidInput`。调用方拿到的 `NaiveDate` 之后的路径构造天然安全
/// （`../escape` 等在此之前已被拒绝）。
pub fn parse_entry_date(raw: &str) -> AppResult<NaiveDate> {
    let trimmed = raw.trim();
    if !matches_date_shape(trimmed) {
        return Err(AppError::InvalidInput(format!(
            "日记日期格式应为 YYYY-MM-DD（收到「{raw}」）"
        )));
    }
    NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").map_err(|_| {
        AppError::InvalidInput(format!("日记日期不是真实存在的日期（收到「{raw}」）"))
    })
}

/// `NaiveDate` → 条目日期串（`YYYY-MM-DD`）。
fn date_string(date: NaiveDate) -> String {
    date.format("%Y-%m-%d").to_string()
}

// ---------------------------------------------------------------------------
// 路径与文件名工具
// ---------------------------------------------------------------------------

/// 日记条目路径：`<dir>/<YYYY-MM-DD>.md`（`NaiveDate` 保证无路径穿越）。
fn entry_path(dir: &Path, date: NaiveDate) -> PathBuf {
    dir.join(format!("{}.md", date_string(date)))
}

/// 模板子目录：`<dir>/templates`。
fn templates_dir(dir: &Path) -> PathBuf {
    dir.join(TEMPLATES_SUBDIR)
}

/// 模板文件路径：`<templates_dir>/<name>.md`。
fn template_path(dir: &Path, name: &str) -> PathBuf {
    templates_dir(dir).join(format!("{name}.md"))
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

/// 目标模板名冲突时自动追加 `-2`、`-3`… 后缀；`skip` 供 rename 跳过自身。
fn unique_template_name(dir: &Path, name: &str, skip: Option<&str>) -> String {
    let mut candidate = name.to_string();
    let mut n = 2;
    loop {
        let taken = template_path(dir, &candidate).exists()
            && !skip.is_some_and(|old| same_stem(old, &candidate));
        if !taken {
            return candidate;
        }
        candidate = format!("{name}-{n}");
        n += 1;
    }
}

/// 模板名安全清洗：过滤禁字符与控制字符、剥首尾空白与结尾 `.md`；
/// 清洗后为空（含 `.` / `..`）回退 `DEFAULT_TEMPLATE_NAME`；
/// Windows 保留设备名 → `InvalidInput`（照 flowcharts，写前给出明确错误）。
pub fn sanitize_template_name(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    // 容忍调用方把扩展名一起传来
    let stripped = trimmed.strip_suffix(".md").unwrap_or(trimmed);
    let filtered: String = stripped
        .chars()
        .filter(|ch| !FORBIDDEN_CHARS.contains(ch) && !ch.is_control())
        .collect();
    let cleaned = filtered.trim();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return Ok(DEFAULT_TEMPLATE_NAME.to_string());
    }
    if RESERVED_NAMES
        .iter()
        .any(|n| n.eq_ignore_ascii_case(cleaned))
    {
        return Err(AppError::InvalidInput(format!(
            "模板名「{cleaned}」是系统保留名，请更换"
        )));
    }
    Ok(cleaned.to_string())
}

// ---------------------------------------------------------------------------
// mtime → updatedAt（Unix 毫秒）
// ---------------------------------------------------------------------------

fn mtime_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 条目 CRUD
// ---------------------------------------------------------------------------

/// 惰性创建 diary 目录（库打开 / 写入前调用）。
pub fn ensure_dir(dir: &Path) -> AppResult<()> {
    fs::create_dir_all(dir)?;
    Ok(())
}

/// 列出全部日记条目（按日期升序）：仅顶层 `<YYYY-MM-DD>.md`；
/// `templates/` 子目录与非日期文件名容错忽略。
pub fn list_entries(dir: &Path) -> AppResult<Vec<DiaryEntryMeta>> {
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
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(stem) = name.strip_suffix(".md") else {
            continue;
        };
        let Ok(date) = parse_entry_date(stem) else {
            continue;
        };
        out.push(DiaryEntryMeta {
            entry_date: date_string(date),
            updated_at: mtime_ms(&path),
        });
    }
    out.sort_by(|a, b| a.entry_date.cmp(&b.entry_date));
    Ok(out)
}

/// 读取单篇日记：不存在 → `exists: false` + 空 content（不报错）。
pub fn get_entry(dir: &Path, date: NaiveDate) -> AppResult<DiaryEntry> {
    let path = entry_path(dir, date);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DiaryEntry {
                entry_date: date_string(date),
                exists: false,
                content: String::new(),
                updated_at: 0,
            });
        }
        Err(err) => return Err(AppError::Io(err)),
    };
    Ok(DiaryEntry {
        entry_date: date_string(date),
        exists: true,
        updated_at: mtime_ms(&path),
        content: raw,
    })
}

/// 保存日记（upsert，同日覆盖）：原子写 tmp + fsync + replace。
pub fn save_entry(dir: &Path, date: NaiveDate, content: &str) -> AppResult<DiaryEntryMeta> {
    ensure_dir(dir)?;
    let path = entry_path(dir, date);
    let tmp = dir.join(format!("{}.md.tmp", date_string(date)));
    files::write_tmp_fsync(&tmp, content)?;
    files::replace_file(&tmp, &path)?;
    Ok(DiaryEntryMeta {
        entry_date: date_string(date),
        updated_at: mtime_ms(&path),
    })
}

/// 删除日记；文件不存在返回 `deleted: false`（幂等）。
pub fn delete_entry(dir: &Path, date: NaiveDate) -> AppResult<bool> {
    match fs::remove_file(entry_path(dir, date)) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(AppError::Io(err)),
    }
}

/// 小节合并（纯函数，write-diary 用，任务 12-07 §5.2）：`heading` 命名小节，
/// `section_md` 为小节正文（不含 `## {heading}` 标题行，由本函数负责拼装）：
/// - 已有行首精确匹配 `## {heading}` 的小节 → **整节替换**（标题行保留、
///   正文换成 `section_md`；小节范围 = 该行起到下一个 `## ` 级标题行或文末，
///   只处理首个匹配）；
/// - 没有 → `## {heading}` 小节追加到文末（前置空行）；
/// - 用户原文不受损（小节外的行原样保留）。
/// `section_md` 首尾空白剥除；空白正文原样返回不改内容。
pub fn merge_section(content: &str, heading: &str, section_md: &str) -> String {
    let body = section_md.trim();
    if body.is_empty() {
        return content.to_string();
    }
    let heading_line = format!("## {}", heading.trim());
    let section = format!("{heading_line}\n\n{body}");
    let lines: Vec<&str> = content.lines().collect();

    // 首个行首精确匹配（容忍行尾空白）
    let start_idx = lines
        .iter()
        .position(|line| line.trim_end() == heading_line);

    let Some(start_idx) = start_idx else {
        // 追加：原文收尾剥空白 + 空行 + 小节
        let mut out = content.trim_end().to_string();
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(&section);
        out.push('\n');
        return out;
    };

    // 小节终点：其后首个 `## ` 级标题行（`###` 属小节内部，不截断）
    let end_idx = lines[start_idx + 1..]
        .iter()
        .position(|line| line.starts_with("## "))
        .map(|offset| start_idx + 1 + offset)
        .unwrap_or(lines.len());

    let before = lines[..start_idx].join("\n").trim_end().to_string();
    let after = lines[end_idx..].join("\n").trim().to_string();
    let mut out = String::new();
    if !before.is_empty() {
        out.push_str(&before);
        out.push_str("\n\n");
    }
    out.push_str(&section);
    if !after.is_empty() {
        out.push_str("\n\n");
        out.push_str(&after);
    }
    out.push('\n');
    out
}

// ---------------------------------------------------------------------------
// 模板 CRUD
// ---------------------------------------------------------------------------

/// 列出全部日记模板（按名称排序）：仅 `templates/*.md` 顶层文件。
pub fn list_templates(dir: &Path) -> AppResult<Vec<DiaryTemplate>> {
    let dir = templates_dir(dir);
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
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(stem) = name.strip_suffix(".md") else {
            continue;
        };
        if stem.is_empty() {
            continue;
        }
        out.push(DiaryTemplate {
            name: stem.to_string(),
            content: fs::read_to_string(&path)?,
            updated_at: mtime_ms(&path),
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// 保存日记模板：名字清洗 + 冲突自动 `-2`，返回最终模板（含落盘名）。
pub fn save_template(dir: &Path, name: &str, content: &str) -> AppResult<DiaryTemplate> {
    let base = sanitize_template_name(name)?;
    let final_name = unique_template_name(dir, &base, None);
    write_template(dir, &final_name, content)?;
    let updated_at = mtime_ms(&template_path(dir, &final_name));
    Ok(DiaryTemplate {
        name: final_name,
        content: content.to_string(),
        updated_at,
    })
}

/// 重命名日记模板：读旧内容以新名写新文件（冲突自动 `-2`，跳过自身）
/// + 删旧文件。源不存在 → `InvalidInput`。
pub fn rename_template(dir: &Path, name: &str, new_name: &str) -> AppResult<DiaryTemplate> {
    let old_name = sanitize_template_name(name)?;
    let base = sanitize_template_name(new_name)?;
    let old_path = template_path(dir, &old_name);
    let raw = fs::read_to_string(&old_path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => {
            AppError::InvalidInput(format!("日记模板不存在: {old_name}"))
        }
        _ => AppError::Io(err),
    })?;

    if same_stem(&base, &old_name) {
        // 改名到自身（含大小写改名）：内容不动
        let updated_at = mtime_ms(&old_path);
        return Ok(DiaryTemplate {
            name: old_name,
            content: raw,
            updated_at,
        });
    }

    let final_name = unique_template_name(dir, &base, Some(&old_name));
    write_template(dir, &final_name, &raw)?;
    // 新旧文件必然不同（大小写改名已在上方短路）；NotFound 容忍极端竞态
    if let Err(err) = fs::remove_file(&old_path) {
        if err.kind() != std::io::ErrorKind::NotFound {
            return Err(AppError::Io(err));
        }
    }
    let updated_at = mtime_ms(&template_path(dir, &final_name));
    Ok(DiaryTemplate {
        name: final_name,
        content: raw,
        updated_at,
    })
}

/// 删除日记模板；文件不存在返回 `deleted: false`（幂等）。
pub fn delete_template(dir: &Path, name: &str) -> AppResult<bool> {
    let cleaned = sanitize_template_name(name)?;
    match fs::remove_file(template_path(dir, &cleaned)) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(AppError::Io(err)),
    }
}

// ---------------------------------------------------------------------------
// 内部：模板原子写
// ---------------------------------------------------------------------------

/// 原子写模板：ensure templates 目录 + tmp + fsync + replace（Windows 安全）。
fn write_template(dir: &Path, name: &str, content: &str) -> AppResult<()> {
    let dir = templates_dir(dir);
    fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{name}.md"));
    let tmp = dir.join(format!("{name}.md.tmp"));
    files::write_tmp_fsync(&tmp, content)?;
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
        let path = guard.path().join("diary");
        Dir { _guard: guard, path }
    }

    fn date(raw: &str) -> NaiveDate {
        parse_entry_date(raw).unwrap()
    }

    fn list_names(dir: &Dir) -> Vec<String> {
        fs::read_dir(&dir.path)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect()
    }

    // ---- 日期校验（AC6：路径构造之前拒绝）----
    #[test]
    fn parse_entry_date_rejects_invalid_strings_before_any_path_use() {
        let root = tempfile::tempdir().unwrap();
        for bad in ["2026-13-40", "abc", "../escape", "2026-1-1", "20260101", ""] {
            let err = parse_entry_date(bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        // 校验失败即拒绝，不可能触发任何文件写出：库根仍为空
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
        assert!(!root.path().join("escape.md").exists());
    }

    #[test]
    fn parse_entry_date_accepts_real_dates_only() {
        assert_eq!(date("2026-12-07"), NaiveDate::from_ymd_opt(2026, 12, 7).unwrap());
        // 形状通过但日期不存在 → 拒绝
        assert!(parse_entry_date("2026-02-30").is_err());
        assert!(parse_entry_date(" 2026-12-07 ").is_ok(), "容忍首尾空白");
    }

    // ---- 条目全链路：save → list → get → overwrite → delete ----
    #[test]
    fn entry_save_list_get_overwrite_delete_full_chain() {
        let dir = temp_dir();
        assert!(list_entries(&dir.path).unwrap().is_empty(), "目录缺失返回空");

        save_entry(&dir.path, date("2026-12-07"), "第一版").unwrap();
        save_entry(&dir.path, date("2026-12-01"), "更早一天").unwrap();

        let list = list_entries(&dir.path).unwrap();
        assert_eq!(
            list.iter().map(|m| m.entry_date.as_str()).collect::<Vec<_>>(),
            vec!["2026-12-01", "2026-12-07"],
            "按日期升序"
        );
        assert!(list[1].updated_at > 0, "updatedAt 应为文件 mtime 毫秒");

        let got = get_entry(&dir.path, date("2026-12-07")).unwrap();
        assert_eq!(got.entry_date, "2026-12-07");
        assert!(got.exists);
        assert_eq!(got.content, "第一版");

        // 同日覆盖（一天一篇）
        save_entry(&dir.path, date("2026-12-07"), "覆盖后的正文").unwrap();
        let got = get_entry(&dir.path, date("2026-12-07")).unwrap();
        assert_eq!(got.content, "覆盖后的正文");
        assert_eq!(list_entries(&dir.path).unwrap().len(), 2);

        // 删除幂等
        assert!(delete_entry(&dir.path, date("2026-12-07")).unwrap());
        assert!(!delete_entry(&dir.path, date("2026-12-07")).unwrap());
        let got = get_entry(&dir.path, date("2026-12-07")).unwrap();
        assert!(!got.exists, "删除后 get 返回 exists:false");
        assert_eq!(got.content, "", "exists:false 时 content 为空");
        assert_eq!(got.updated_at, 0);
    }

    #[test]
    fn get_missing_entry_returns_exists_false_without_error() {
        let dir = temp_dir();
        let got = get_entry(&dir.path, date("2025-01-01")).unwrap();
        assert!(!got.exists);
        assert_eq!(got.content, "");
        assert_eq!(got.entry_date, "2025-01-01");
    }

    #[test]
    fn list_entries_skips_templates_subdir_and_non_date_files() {
        let dir = temp_dir();
        save_entry(&dir.path, date("2026-12-07"), "正文").unwrap();
        // templates/ 子目录与模板文件不得混入条目列表
        fs::create_dir_all(dir.path.join("templates")).unwrap();
        fs::write(dir.path.join("templates").join("晨间复盘.md"), "模板").unwrap();
        // 非日期 md 与 tmp 文件容错忽略
        fs::write(dir.path.join("说明.md"), "非日期").unwrap();
        fs::write(dir.path.join("2026-12-08.md.tmp"), "临时").unwrap();
        fs::write(dir.path.join("2026-99-99.md"), "非法日期").unwrap();

        let list = list_entries(&dir.path).unwrap();
        assert_eq!(
            list.iter().map(|m| m.entry_date.as_str()).collect::<Vec<_>>(),
            vec!["2026-12-07"],
            "仅真实日期条目入选"
        );
    }

    #[test]
    fn entry_write_creates_missing_dir_and_leaves_no_tmp_behind() {
        let dir = temp_dir();
        assert!(!dir.path.exists());
        save_entry(&dir.path, date("2026-12-07"), "惰性建目录").unwrap();
        assert!(dir.path.is_dir());
        let leftovers: Vec<String> = list_names(&dir)
            .into_iter()
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留 tmp: {leftovers:?}");
    }

    // ---- 模板名清洗 ----
    #[test]
    fn sanitize_filters_illegal_chars_and_falls_back_to_default() {
        assert_eq!(sanitize_template_name("  晨间复盘  ").unwrap(), "晨间复盘");
        // 结尾 .md 剥除，避免双扩展名
        assert_eq!(sanitize_template_name("模板.md").unwrap(), "模板");
        // 非法字符过滤（不去整体拒绝）
        assert_eq!(sanitize_template_name("a/b\\c:d*e?f\"g<h>i|j").unwrap(), "abcdefghij");
        // 控制字符过滤
        assert_eq!(
            sanitize_template_name("模板\u{7}名字").unwrap(),
            "模板名字"
        );
        // 清洗后为空 → 兜底名
        assert_eq!(sanitize_template_name("   ").unwrap(), DEFAULT_TEMPLATE_NAME);
        assert_eq!(sanitize_template_name("/\\*?").unwrap(), DEFAULT_TEMPLATE_NAME);
        assert_eq!(sanitize_template_name("").unwrap(), DEFAULT_TEMPLATE_NAME);
        assert_eq!(sanitize_template_name(".md").unwrap(), DEFAULT_TEMPLATE_NAME);
        // 保留设备名拒绝（避免 Windows 落盘时才报含混 OS 错误）
        assert!(matches!(
            sanitize_template_name("CON").unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }

    // ---- 模板 CRUD + -2 去重 ----
    #[test]
    fn template_save_list_rename_delete_with_dedup() {
        let dir = temp_dir();
        assert!(list_templates(&dir.path).unwrap().is_empty(), "模板目录缺失返回空");

        let first = save_template(&dir.path, "晨间复盘", "## 早上").unwrap();
        assert_eq!(first.name, "晨间复盘");
        // 同名保存 → 自动 -2
        let second = save_template(&dir.path, "晨间复盘", "## 改版").unwrap();
        assert_eq!(second.name, "晨间复盘-2");
        let third = save_template(&dir.path, "晨间复盘", "x").unwrap();
        assert_eq!(third.name, "晨间复盘-3");

        let list = list_templates(&dir.path).unwrap();
        assert_eq!(
            list.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
            vec!["晨间复盘", "晨间复盘-2", "晨间复盘-3"],
            "按名称排序，正文各自独立"
        );
        assert_eq!(list[0].content, "## 早上");
        assert_eq!(list[1].content, "## 改版");
        assert!(list[0].updated_at > 0);

        // 改名：冲突自动 -2（跳过自身），内容保留，旧文件删除
        let renamed = rename_template(&dir.path, "晨间复盘-2", "晚间复盘").unwrap();
        assert_eq!(renamed.name, "晚间复盘");
        assert_eq!(renamed.content, "## 改版");
        assert!(!dir.path.join("templates").join("晨间复盘-2.md").exists());

        // 改名到已存在名：基础名被占 → 顺延复用首个空位 -2（晨间复盘-2 已在
        // 上一步改名时腾出，与 flowcharts 去重语义一致）
        let renamed = rename_template(&dir.path, "晚间复盘", "晨间复盘").unwrap();
        assert_eq!(renamed.name, "晨间复盘-2");

        // 改名到自身：内容不动
        let same = rename_template(&dir.path, "晨间复盘", "晨间复盘").unwrap();
        assert_eq!(same.name, "晨间复盘");

        // 删除幂等
        assert!(delete_template(&dir.path, "晨间复盘").unwrap());
        assert!(!delete_template(&dir.path, "晨间复盘").unwrap());
        assert_eq!(list_templates(&dir.path).unwrap().len(), 2);
    }

    #[test]
    fn template_save_sanitized_name_and_dedup_work_together() {
        let dir = temp_dir();
        // 非法字符过滤后落盘
        let saved = save_template(&dir.path, "早/间", "内容").unwrap();
        assert_eq!(saved.name, "早间");
        // 清洗为空 → 兜底名；兜底名同样参与去重
        let fallback = save_template(&dir.path, "  ", "x").unwrap();
        assert_eq!(fallback.name, DEFAULT_TEMPLATE_NAME);
        let fallback2 = save_template(&dir.path, "???", "y").unwrap();
        assert_eq!(fallback2.name, format!("{DEFAULT_TEMPLATE_NAME}-2"));
    }

    #[test]
    fn template_rename_missing_source_is_invalid_input() {
        let dir = temp_dir();
        let err = rename_template(&dir.path, "不存在", "新名").unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
        // 失败不产生新文件
        assert!(!dir.path.join("templates").join("新名.md").exists());
    }

    #[test]
    fn template_write_leaves_no_tmp_behind() {
        let dir = temp_dir();
        save_template(&dir.path, "晨间复盘", "x").unwrap();
        let leftovers: Vec<String> = fs::read_dir(dir.path.join("templates"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留 tmp: {leftovers:?}");
    }

    // ---- write-diary 小节合并（任务 12-07：新建 / 追加 / 替换三态，tempdir）----
    // 契约：heading 命名小节，section_md 为正文（标题行由 merge_section 拼装）
    #[test]
    fn merge_section_three_states_preserve_original_text() {
        // 1) 新建（日记不存在 → 空原文 → 标题行 + 正文）
        let dir = temp_dir();
        let date = parse_entry_date("2026-12-06").unwrap();
        let merged = merge_section("", "AI 归纳", "- 要点一");
        save_entry(&dir.path, date, &merged).unwrap();
        let entry = get_entry(&dir.path, date).unwrap();
        assert!(entry.exists);
        assert_eq!(entry.content, "## AI 归纳\n\n- 要点一\n");

        // 2) 追加：已有用户原文（无该小节）→ 文末追加，原文原样在前
        let appended = merge_section("今天很忙。\n\n下午开会。", "AI 归纳", "- 要点");
        assert!(appended.starts_with("今天很忙。\n\n下午开会。\n\n## AI 归纳"), "{appended}");
        assert!(appended.contains("- 要点"));
        // 落盘往返
        save_entry(&dir.path, date, &appended).unwrap();
        let saved = get_entry(&dir.path, date).unwrap().content;
        assert_eq!(saved, appended);

        // 3) 替换：已有 `## AI 归纳` 小节 → 标题行保留、正文整体替换，其余原文保留
        let replaced = merge_section(&saved, "AI 归纳", "- 全新要点");
        assert!(replaced.contains("## AI 归纳\n\n- 全新要点"), "{replaced}");
        assert!(!replaced.contains("- 要点\n") && !replaced.ends_with("- 要点"), "旧小节内容被替换: {replaced}");
        assert!(replaced.contains("今天很忙。"), "用户原文保留");
        assert!(replaced.contains("下午开会。"), "用户原文保留");

        // 3b) 替换不越界：小节只到下一个 `## ` 级标题，后续小节保留
        let with_two_sections = "## 上午\n\n写字。\n\n## AI 归纳\n\n- 旧\n\n## 晚上\n\n散步。";
        let replaced2 = merge_section(with_two_sections, "AI 归纳", "- 新");
        assert!(replaced2.contains("- 新"), "{replaced2}");
        assert!(!replaced2.contains("- 旧"), "{replaced2}");
        assert!(replaced2.contains("## 上午") && replaced2.contains("写字。"), "前节保留");
        assert!(replaced2.contains("## 晚上") && replaced2.contains("散步。"), "后节保留");
        // `###` 子标题属于小节内部，不截断
        let with_sub = "## AI 归纳\n\n### 补充\n\n细节\n\n## 晚上\n\n散步。";
        let replaced3 = merge_section(with_sub, "AI 归纳", "- 新");
        assert!(!replaced3.contains("细节"), "子标题内容随小节替换: {replaced3}");
        assert!(replaced3.contains("散步。"));

        // 追加/替换不重复插入（幂等重放同一小节）
        let idempotent = merge_section(&replaced2, "AI 归纳", "- 新");
        assert_eq!(idempotent, replaced2);
    }
}
