//! 流程图文档存储：`<root>/flowcharts/<文档名>.md` 文件 CRUD 与文件名安全过滤。
//!
//! - 文件名即文档身份（stem，不含 `.md`）；标题同时写在 frontmatter 内，
//!   手改 frontmatter 标题对 `list` / `get` 生效；
//! - 写入一律 tmp + fsync + 原子替换（复用 `storage::files`，Windows 安全）；
//! - 命名冲突（create / rename 目标已存在）自动追加 `-2`、`-3`… 后缀，
//!   save 语义为 upsert（fileName 有值即原名覆盖，不去重）；
//! - rename = 读旧内容以新标题写新文件 + 删旧文件（大小写改名在
//!   Windows 上指向同一文件，按 `same_file` 跳过删除）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::storage::files;

use super::outline;

/// 文档名兜底值：标题清洗后为空时使用。
pub const DEFAULT_DOC_NAME: &str = "未命名流程图";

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

/// 文档列表项（轻量：不返回正文，预览走 `flowcharts_get`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowchartDocMeta {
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
pub struct FlowchartDoc {
    pub file_name: String,
    pub title: String,
    pub tags: Vec<String>,
    pub status: String,
    /// 文件原始全文（含 frontmatter）；树解析在前端做。
    pub markdown: String,
}

/// 保存入参：fileName 有值 = 原名覆盖（upsert）；空 = 按 title 派生并自动去重。
/// `markdown` 接受全文或正文均可——已有 frontmatter 被剥除（顺带校验），
/// 最终以 `title`/`tags`/`status` 重写规范 frontmatter。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFlowchartInput {
    #[serde(default)]
    pub file_name: String,
    pub title: String,
    #[serde(default)]
    pub markdown: String,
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
/// Windows 保留设备名；结尾 `.md` 剥除避免双扩展名）。
///
/// 清洗后为空 → 返回 `DEFAULT_DOC_NAME`；含非法字符 → `Err(InvalidInput)`。
pub fn sanitize_file_name(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    // 容忍调用方把扩展名一起传来
    let trimmed = trimmed.strip_suffix(".md").unwrap_or(trimmed).trim();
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

/// 文档文件路径：`<dir>/<stem>.md`。
fn doc_path(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.md"))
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

/// 从目录项提取文档 stem：仅接受 `<stem>.md`（`*.tmp` 天然不匹配）。
fn md_stem(file_name: &std::ffi::OsStr) -> Option<String> {
    let name = file_name.to_string_lossy();
    let stem = name.strip_suffix(".md")?;
    if stem.is_empty() {
        return None;
    }
    Some(stem.to_string())
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/// 惰性创建 flowcharts 目录（库打开 / 切换 / 重置与写入前调用）。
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

fn normalize_status_strict(raw: &str) -> AppResult<String> {
    match raw.trim() {
        "draft" => Ok("draft".to_string()),
        "archived" => Ok("archived".to_string()),
        other => Err(AppError::InvalidInput(format!(
            "不支持的流程图状态「{other}」（仅支持 draft / archived）"
        ))),
    }
}

/// 列出全部文档（按文件名排序），只读 frontmatter 元数据、不返回正文。
pub fn list_docs(dir: &Path) -> AppResult<Vec<FlowchartDocMeta>> {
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
        let Some(stem) = md_stem(entry.file_name().as_os_str()) else {
            continue;
        };
        let (created_at, updated_at) = read_doc_timestamps(&path);
        let raw = fs::read_to_string(&path)?;
        let fm = outline::extract_meta(&raw);
        out.push(FlowchartDocMeta {
            title: fm.title,
            file_name: stem,
            tags: fm.tags,
            status: fm.status,
            created_at,
            updated_at,
        });
    }
    out.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    Ok(out)
}

/// 读取单篇文档全文（markdown 为文件原始内容，含 frontmatter）。
pub fn get_doc(dir: &Path, file_name: &str) -> AppResult<FlowchartDoc> {
    let stem = sanitize_file_name(file_name)?;
    let path = doc_path(dir, &stem);
    let raw = fs::read_to_string(&path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => AppError::Storage(format!("流程图文档不存在: {stem}")),
        _ => AppError::Io(err),
    })?;
    let fm = outline::extract_meta(&raw);
    Ok(FlowchartDoc {
        file_name: stem,
        title: fm.title,
        tags: fm.tags,
        status: fm.status,
        markdown: raw,
    })
}

/// 保存文档（upsert）：fileName 有值 → 原名覆盖；空 → 按 title 派生并自动去重。
/// 输入 markdown 可含 frontmatter（存在则校验并剥除），最终以 `title`、`tags`、`status`
/// 重写规范 frontmatter + 正文。返回最终文件名。
pub fn save_doc(dir: &Path, input: &SaveFlowchartInput) -> AppResult<WriteResult> {
    let title = input.title.trim();
    let stem = if input.file_name.trim().is_empty() {
        let base = sanitize_file_name(title)?;
        unique_file_name(dir, &base, None)
    } else {
        sanitize_file_name(&input.file_name)?
    };
    // 保存校验：输入含 frontmatter 时坏格式直接拒绝（正文宽松解析不会失败）
    let (input_meta, body) = outline::split_frontmatter_meta(&input.markdown)?;
    let has_frontmatter = input.markdown.trim_start().starts_with("---");
    let disk_meta = if !has_frontmatter && (input.tags.is_none() || input.status.is_none()) {
        fs::read_to_string(doc_path(dir, &stem))
            .ok()
            .map(|raw| outline::extract_meta(&raw))
    } else {
        None
    };

    let tags = match &input.tags {
        Some(list) => outline::normalize_tags(list),
        None => {
            if !input_meta.tags.is_empty() || has_frontmatter {
                input_meta.tags
            } else {
                disk_meta
                    .as_ref()
                    .map(|m| m.tags.clone())
                    .unwrap_or_default()
            }
        }
    };
    let status = match &input.status {
        Some(raw) => normalize_status_strict(raw)?,
        None => {
            if has_frontmatter {
                input_meta.status
            } else {
                disk_meta
                    .as_ref()
                    .map(|m| m.status.clone())
                    .unwrap_or_else(|| "draft".to_string())
            }
        }
    };

    write_doc_with_meta(dir, &stem, title, &tags, &status, &body)?;
    Ok(WriteResult { file_name: stem })
}

/// 新建文档：以 title 命名（冲突自动 `-2`），内容为仅含 frontmatter 的空树。
pub fn create_doc(dir: &Path, title: &str) -> AppResult<WriteResult> {
    let title = title.trim();
    let base = sanitize_file_name(title)?;
    let stem = unique_file_name(dir, &base, None);
    write_doc_with_meta(dir, &stem, title, &[], "draft", "")?;
    Ok(WriteResult { file_name: stem })
}

/// 更新文档元数据（标签 / 草稿或归档状态），保留原标题与正文。
pub fn update_doc_meta(
    dir: &Path,
    file_name: &str,
    tags: Option<Vec<String>>,
    status: Option<String>,
) -> AppResult<FlowchartDocMeta> {
    let stem = sanitize_file_name(file_name)?;
    let path = doc_path(dir, &stem);
    let raw = fs::read_to_string(&path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => AppError::Storage(format!("流程图文档不存在: {stem}")),
        _ => AppError::Io(err),
    })?;
    let (old_meta, body) = outline::split_frontmatter_meta(&raw)?;
    let next_tags = match tags {
        Some(list) => outline::normalize_tags(&list),
        None => old_meta.tags,
    };
    let next_status = match status {
        Some(raw_status) => normalize_status_strict(&raw_status)?,
        None => old_meta.status,
    };
    let title = if old_meta.title.trim().is_empty() {
        stem.clone()
    } else {
        old_meta.title
    };

    write_doc_with_meta(dir, &stem, &title, &next_tags, &next_status, &body)?;
    let (created_at, updated_at) = read_doc_timestamps(&path);
    Ok(FlowchartDocMeta {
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

/// 重命名：读旧内容 → 以新标题写新文件（冲突自动 `-2`，跳过自身）→ 删旧。
/// 新标题同步写入新文件的 frontmatter，原有 tags / status 保留。返回最终文件名。
pub fn rename_doc(dir: &Path, file_name: &str, new_title: &str) -> AppResult<WriteResult> {
    let old_stem = sanitize_file_name(file_name)?;
    let new_title = new_title.trim();
    let base = sanitize_file_name(new_title)?;
    let old_path = doc_path(dir, &old_stem);
    let raw = fs::read_to_string(&old_path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => AppError::Storage(format!("流程图文档不存在: {old_stem}")),
        _ => AppError::Io(err),
    })?;
    let (old_meta, body) = outline::split_frontmatter_meta(&raw)?;

    if same_stem(&base, &old_stem) {
        // 改名到自身（含大小写改名）：仅按新标题重写 frontmatter，文件不变
        write_doc_with_meta(
            dir,
            &old_stem,
            new_title,
            &old_meta.tags,
            &old_meta.status,
            &body,
        )?;
        return Ok(WriteResult {
            file_name: old_stem,
        });
    }

    let new_stem = unique_file_name(dir, &base, Some(&old_stem));
    write_doc_with_meta(
        dir,
        &new_stem,
        new_title,
        &old_meta.tags,
        &old_meta.status,
        &body,
    )?;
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

/// 原子写文档：规范 frontmatter（title + tags + status）+ 正文（tmp + fsync + replace，Windows 安全）。
fn write_doc_with_meta(
    dir: &Path,
    stem: &str,
    title: &str,
    tags: &[String],
    status: &str,
    body: &str,
) -> AppResult<()> {
    ensure_dir(dir)?;
    let path = doc_path(dir, stem);
    let content = outline::compose_markdown_with_meta(title, tags, status, body);
    let tmp = dir.join(format!("{stem}.md.tmp"));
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
        let path = guard.path().join("flowcharts");
        Dir {
            _guard: guard,
            path,
        }
    }

    fn read_raw(dir: &Dir, stem: &str) -> String {
        fs::read_to_string(doc_path(&dir.path, stem)).unwrap()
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
    fn sanitize_trims_and_applies_fallback_and_md_suffix() {
        assert_eq!(sanitize_file_name("  流程图  ").unwrap(), "流程图");
        // 首尾空白剥除后仅剩内部合法内容
        assert_eq!(sanitize_file_name("\t报告 v1\t").unwrap(), "报告 v1");
        // 结尾 .md 剥除，避免双扩展名
        assert_eq!(sanitize_file_name("笔记.md").unwrap(), "笔记");
        // 清洗后为空 → 兜底名
        assert_eq!(sanitize_file_name("   ").unwrap(), DEFAULT_DOC_NAME);
        assert_eq!(sanitize_file_name(".md").unwrap(), DEFAULT_DOC_NAME);
        // 内部空格保留、普通名原样
        assert_eq!(sanitize_file_name("a b-c").unwrap(), "a b-c");
    }

    // ---- create ----
    #[test]
    fn create_writes_frontmatter_only_doc_and_dedupes_conflicts() {
        let dir = temp_dir();
        let first = create_doc(&dir.path, "下单流程").unwrap();
        assert_eq!(first.file_name, "下单流程");
        let raw = read_raw(&dir, "下单流程");
        assert_eq!(raw, "---\ntitle: 下单流程\n---\n\n");
        // 空树可解析
        assert_eq!(outline::parse_outline(&raw).unwrap(), vec![]);

        let second = create_doc(&dir.path, "下单流程").unwrap();
        assert_eq!(second.file_name, "下单流程-2", "同名新建应自动 -2");
        let third = create_doc(&dir.path, "下单流程").unwrap();
        assert_eq!(third.file_name, "下单流程-3");

        // 空标题 → 兜底名；兜底名也参与去重
        let unnamed = create_doc(&dir.path, "  ").unwrap();
        assert_eq!(unnamed.file_name, DEFAULT_DOC_NAME);
    }

    // ---- list / get ----
    #[test]
    fn list_is_sorted_and_reads_titles_but_skips_non_md() {
        let dir = temp_dir();
        assert!(list_docs(&dir.path).unwrap().is_empty(), "目录缺失返回空");

        create_doc(&dir.path, "乙流程").unwrap();
        create_doc(&dir.path, "甲流程").unwrap();
        fs::write(dir.path.join("草稿.md.tmp"), "临时").unwrap();
        fs::write(dir.path.join("说明.txt"), "非 markdown").unwrap();

        let list = list_docs(&dir.path).unwrap();
        assert_eq!(
            list.iter()
                .map(|m| m.file_name.as_str())
                .collect::<Vec<_>>(),
            vec!["乙流程", "甲流程"],
            "按文件名排序，排除 tmp 与非 md"
        );
        // 手改 frontmatter 标题对 list 生效
        fs::write(
            doc_path(&dir.path, "乙流程"),
            "---\ntitle: 手改标题\n---\n\n- A\n",
        )
        .unwrap();
        let list = list_docs(&dir.path).unwrap();
        assert_eq!(list[0].title, "手改标题");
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
    fn get_returns_raw_markdown_and_title_and_errors_when_missing() {
        let dir = temp_dir();
        create_doc(&dir.path, "流程").unwrap();
        fs::write(
            doc_path(&dir.path, "流程"),
            "---\ntitle: 流程\n---\n\n- 根\n  - 子\n",
        )
        .unwrap();

        let doc = get_doc(&dir.path, "流程").unwrap();
        assert_eq!(doc.file_name, "流程");
        assert_eq!(doc.title, "流程");
        assert_eq!(doc.markdown, "---\ntitle: 流程\n---\n\n- 根\n  - 子\n");

        let err = get_doc(&dir.path, "不存在").unwrap_err();
        assert!(matches!(err, AppError::Storage(_)));
        // 路径穿越被文件名过滤拦截
        assert!(matches!(
            get_doc(&dir.path, "../escape").unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }

    // ---- save（upsert）----
    #[test]
    fn save_with_file_name_overwrites_and_rewrites_frontmatter_title() {
        let dir = temp_dir();
        create_doc(&dir.path, "旧标题").unwrap();

        // title 变化 → frontmatter 以 title 参数重写；正文保留
        let result = save_doc(
            &dir.path,
            &SaveFlowchartInput {
                file_name: "旧标题".to_string(),
                title: "新标题".to_string(),
                markdown: "- 根\n  - 子\n".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        assert_eq!(result.file_name, "旧标题");
        let raw = read_raw(&dir, "旧标题");
        assert!(raw.starts_with("---\ntitle: 新标题\n---\n"));
        assert!(raw.contains("- 根\n  - 子\n"));
        // 树解析正确
        assert_eq!(outline::parse_outline(&raw).unwrap().len(), 1);

        // 输入 markdown 带旧 frontmatter → 被剥除并以 title 参数重写
        save_doc(
            &dir.path,
            &SaveFlowchartInput {
                file_name: "旧标题".to_string(),
                title: "参数标题".to_string(),
                markdown: "---\ntitle: 文件内旧标题\n---\n\n- A\n".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        let raw = read_raw(&dir, "旧标题");
        assert!(raw.starts_with("---\ntitle: 参数标题\n---\n"));
        assert!(!raw.contains("文件内旧标题"));
    }

    #[test]
    fn save_with_empty_file_name_derives_from_title_and_dedupes() {
        let dir = temp_dir();
        create_doc(&dir.path, "流程").unwrap();
        let result = save_doc(
            &dir.path,
            &SaveFlowchartInput {
                file_name: String::new(),
                title: "流程".to_string(),
                markdown: "- A\n".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        assert_eq!(
            result.file_name, "流程-2",
            "空 fileName 按 title 派生并去重"
        );
    }

    #[test]
    fn save_rejects_bad_frontmatter_and_forbidden_names() {
        let dir = temp_dir();
        let err = save_doc(
            &dir.path,
            &SaveFlowchartInput {
                file_name: "流程".to_string(),
                title: "流程".to_string(),
                markdown: "---\ntitle: 未闭合\n".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));

        let err = save_doc(
            &dir.path,
            &SaveFlowchartInput {
                file_name: "坏/名字".to_string(),
                title: "x".to_string(),
                markdown: String::new(),
                tags: None,
                status: None,
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    // ---- delete ----
    #[test]
    fn delete_reports_idempotent_result() {
        let dir = temp_dir();
        create_doc(&dir.path, "待删").unwrap();
        assert_eq!(delete_doc(&dir.path, "待删").unwrap().deleted, true);
        assert_eq!(delete_doc(&dir.path, "待删").unwrap().deleted, false);
        assert!(!doc_path(&dir.path, "待删").exists());
    }

    // ---- rename ----
    #[test]
    fn rename_moves_file_updates_title_and_keeps_body() {
        let dir = temp_dir();
        save_doc(
            &dir.path,
            &SaveFlowchartInput {
                file_name: "旧名".to_string(),
                title: "旧名".to_string(),
                markdown: "- 根\n  - 子\n".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();

        let result = rename_doc(&dir.path, "旧名", "新名").unwrap();
        assert_eq!(result.file_name, "新名");
        assert!(!doc_path(&dir.path, "旧名").exists(), "旧文件应删除");
        let raw = read_raw(&dir, "新名");
        assert!(raw.starts_with("---\ntitle: 新名\n---\n"));
        assert!(raw.contains("- 根\n  - 子\n"), "正文保留");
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
        // 乙 的正文迁移到了 甲-2
        let raw = read_raw(&dir, "甲-2");
        assert!(raw.contains("title: 甲"));
    }

    #[test]
    fn rename_to_self_rewrites_title_only() {
        let dir = temp_dir();
        save_doc(
            &dir.path,
            &SaveFlowchartInput {
                file_name: "同名".to_string(),
                title: "旧标题".to_string(),
                markdown: "- A\n".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();
        let result = rename_doc(&dir.path, "同名", "同名").unwrap();
        assert_eq!(result.file_name, "同名");
        let raw = read_raw(&dir, "同名");
        assert!(raw.contains("title: 同名"));
        assert!(raw.contains("- A\n"));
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

    #[test]
    fn update_doc_meta_and_rename_preserve_tags_and_status() {
        let dir = temp_dir();
        save_doc(
            &dir.path,
            &SaveFlowchartInput {
                file_name: "流程".to_string(),
                title: "流程".to_string(),
                markdown: "- 步骤一\n  - 子步骤\n".to_string(),
                tags: None,
                status: None,
            },
        )
        .unwrap();

        let updated = update_doc_meta(
            &dir.path,
            "流程",
            Some(vec![" 工作流 ".to_string(), "#产品".to_string()]),
            Some("archived".to_string()),
        )
        .unwrap();
        assert_eq!(updated.tags, vec!["工作流".to_string(), "产品".to_string()]);
        assert_eq!(updated.status, "archived");

        let renamed = rename_doc(&dir.path, "流程", "新流程").unwrap();
        let doc = get_doc(&dir.path, &renamed.file_name).unwrap();
        assert_eq!(doc.title, "新流程");
        assert_eq!(doc.tags, vec!["工作流".to_string(), "产品".to_string()]);
        assert_eq!(doc.status, "archived");
        assert!(doc.markdown.contains("- 步骤一\n  - 子步骤\n"));

        // 无效状态拒绝
        assert!(
            update_doc_meta(&dir.path, &renamed.file_name, None, Some("bad".to_string())).is_err()
        );
    }
}
