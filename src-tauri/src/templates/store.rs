//! 笔记模板存储：`<root>/templates/<模板名>.md` 文件 CRUD 与文件名安全过滤。
//!
//! - `fileName` = 磁盘文件名（含 `.md` 扩展名），`name` = 模板名（stem，
//!   决定文件名）；kind / tags 写在 frontmatter，正文即初始内容，
//!   手改文件对 `list` 立即生效（每次读取现解析）；
//! - 写入一律 tmp + fsync + 原子替换（复用 `storage::files`，Windows 安全）；
//! - 新建（fileName 空）按 name 派生并自动 `-2`、`-3`… 去重；更新
//!   （fileName 有值）与现名同 stem 时原地覆盖，不同则改名：
//!   以新名写新文件（冲突自动 `-2`）+ 删旧文件；
//! - 读取宽松容错：坏 frontmatter 按默认值（card / 空 tags）返回，不失败。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::notes::model::NoteKind;
use crate::storage::files;

use super::frontmatter;

/// 模板名兜底值：名称清洗后为空时使用。
pub const DEFAULT_TEMPLATE_NAME: &str = "未命名模板";

/// 文件名禁止字符（Windows 保留字符集）。
const FORBIDDEN_CHARS: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];
/// Windows 保留设备名（不区分大小写），不可作为模板名。
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

// ---------------------------------------------------------------------------
// IPC 载荷（camelCase，前端 lib/api.ts / types.ts 按此镜像）
// ---------------------------------------------------------------------------

/// 模板条目：`fileName` 含 `.md` 扩展名（磁盘真实文件名），`name` 为模板名
/// （stem）；`content` 为正文（初始 markdown，不含 frontmatter）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteTemplate {
    pub file_name: String,
    pub name: String,
    pub kind: NoteKind,
    pub tags: Vec<String>,
    pub content: String,
}

/// 保存入参：`fileName` 空 = 新建（按 name 派生并自动去重）；有值 = 更新该
/// 文件（name 与现名不同 = 改名：写新文件 + 删旧文件，新名冲突自动 `-2`）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateUpsertInput {
    #[serde(default)]
    pub file_name: Option<String>,
    pub name: String,
    pub kind: NoteKind,
    #[serde(default)]
    pub tags: Vec<String>,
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
// 文件名安全
// ---------------------------------------------------------------------------

/// 模板名安全过滤（禁 `/\:*?"<>|` 与控制字符、首尾空白、`.`/`..`、
/// Windows 保留设备名；结尾 `.md` 剥除避免双扩展名）。
///
/// 清洗后为空 → 返回 `DEFAULT_TEMPLATE_NAME`；含非法字符 → `Err(InvalidInput)`。
pub fn sanitize_template_name(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    // 容忍调用方把扩展名一起传来
    let trimmed = trimmed.strip_suffix(".md").unwrap_or(trimmed).trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_TEMPLATE_NAME.to_string());
    }
    for ch in trimmed.chars() {
        if FORBIDDEN_CHARS.contains(&ch) {
            return Err(AppError::InvalidInput(format!(
                "模板名不能包含 \\ / : * ? \" < > | 等字符（命中「{ch}」）"
            )));
        }
        if ch.is_control() {
            return Err(AppError::InvalidInput("模板名不能包含控制字符".to_string()));
        }
    }
    if trimmed == "." || trimmed == ".." {
        return Err(AppError::InvalidInput("模板名不能是 . 或 ..".to_string()));
    }
    if RESERVED_NAMES
        .iter()
        .any(|n| n.eq_ignore_ascii_case(trimmed))
    {
        return Err(AppError::InvalidInput(format!(
            "模板名「{trimmed}」是系统保留名，请更换"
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

/// 模板文件路径：`<dir>/<stem>.md`。
fn template_path(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.md"))
}

/// 目标名冲突时自动追加 `-2`、`-3`… 后缀；`skip` 供改名跳过自身
/// （按文件系统大小写敏感性比较）。
fn unique_stem(dir: &Path, stem: &str, skip: Option<&str>) -> String {
    let mut candidate = stem.to_string();
    let mut n = 2;
    loop {
        let taken = template_path(dir, &candidate).exists()
            && !skip.is_some_and(|old| same_stem(old, &candidate));
        if !taken {
            return candidate;
        }
        candidate = format!("{stem}-{n}");
        n += 1;
    }
}

/// 从目录项提取模板 stem：仅接受 `<stem>.md`（`*.tmp` 天然不匹配）。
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

/// 惰性创建 templates 目录（库打开 / 切换 / 重置与写入前调用）。
pub fn ensure_dir(dir: &Path) -> AppResult<()> {
    fs::create_dir_all(dir)?;
    Ok(())
}

/// 读取单个模板文件 → NoteTemplate（宽松解析：坏 frontmatter 按默认值）。
///
/// 正文剥除 frontmatter 围栏后的一个前导空行（规范序列化写入的分隔行），
/// 返回给前端的 content 不带人为前导换行；往返再保存字节不变。
fn read_template_file(dir: &Path, stem: &str) -> AppResult<NoteTemplate> {
    let raw = fs::read_to_string(template_path(dir, stem))?;
    let parsed = frontmatter::parse(&raw);
    let body = parsed.body;
    let content = body
        .strip_prefix("\r\n")
        .or_else(|| body.strip_prefix('\n'))
        .map(str::to_string)
        .unwrap_or(body);
    Ok(NoteTemplate {
        file_name: format!("{stem}.md"),
        name: stem.to_string(),
        kind: parsed.kind,
        tags: parsed.tags,
        content,
    })
}

/// 列出全部模板（按文件名排序；宽松解析，坏 frontmatter 按默认值返回）。
pub fn list_templates(dir: &Path) -> AppResult<Vec<NoteTemplate>> {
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
        out.push(read_template_file(dir, &stem)?);
    }
    out.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    Ok(out)
}

/// 读取单个模板（fileName 含 `.md` 扩展名）；不存在返回 `Storage` 错误
/// （流程管道 ai-template 步骤按模板文件名取结构）。
pub fn get_template(dir: &Path, file_name: &str) -> AppResult<NoteTemplate> {
    let stem = sanitize_template_name(file_name)?;
    if !template_path(dir, &stem).is_file() {
        return Err(AppError::Storage(format!("笔记模板不存在: {stem}")));
    }
    read_template_file(dir, &stem)
}

/// 保存模板（upsert）：fileName 空 = 新建（按 name 派生并自动 `-2` 去重）；
/// 有值 = 更新该文件，name 与现名不同则改名（写新 + 删旧，冲突自动 `-2`，
/// 新旧同一文件按大小写改名时仅覆盖）。返回最终模板（含真实 fileName）。
///
/// 输入 content 若误带完整 frontmatter 围栏会被剥除（最终以 kind/tags
/// 参数重写规范 frontmatter）。
pub fn upsert_template(dir: &Path, input: &TemplateUpsertInput) -> AppResult<NoteTemplate> {
    let name = sanitize_template_name(&input.name)?;
    let body = frontmatter::strip_leading_block(&input.content);

    let target_stem = match input.file_name.as_deref().map(str::trim) {
        None | Some("") => {
            // 新建：按 name 派生并去重
            unique_stem(dir, &name, None)
        }
        Some(file_name) => {
            let old_stem = sanitize_template_name(file_name)?;
            if same_stem(&old_stem, &name) {
                // 改名到自身（含大小写改名）：原地覆盖，文件名不变
                old_stem
            } else {
                // 改名：写新文件（冲突自动 -2，跳过自身）+ 删旧文件
                let new_stem = unique_stem(dir, &name, Some(&old_stem));
                write_template(dir, &new_stem, input.kind, &input.tags, &body)?;
                if let Err(err) = fs::remove_file(template_path(dir, &old_stem)) {
                    // NotFound 容忍极端竞态（旧文件已被并发清理）
                    if err.kind() != std::io::ErrorKind::NotFound {
                        return Err(AppError::Io(err));
                    }
                }
                return read_template_file(dir, &new_stem);
            }
        }
    };

    write_template(dir, &target_stem, input.kind, &input.tags, &body)?;
    read_template_file(dir, &target_stem)
}

/// 删除模板；文件不存在返回 `deleted: false`（幂等）。
pub fn delete_template(dir: &Path, file_name: &str) -> AppResult<DeleteResult> {
    let stem = sanitize_template_name(file_name)?;
    match fs::remove_file(template_path(dir, &stem)) {
        Ok(()) => Ok(DeleteResult { deleted: true }),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(DeleteResult { deleted: false })
        }
        Err(err) => Err(AppError::Io(err)),
    }
}

// ---------------------------------------------------------------------------
// 内部：原子写
// ---------------------------------------------------------------------------

/// 原子写模板：规范 frontmatter + 正文（tmp + fsync + replace，Windows 安全）。
fn write_template(
    dir: &Path,
    stem: &str,
    kind: NoteKind,
    tags: &[String],
    body: &str,
) -> AppResult<()> {
    ensure_dir(dir)?;
    let path = template_path(dir, stem);
    let content = frontmatter::compose(kind, tags, body);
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
        let path = guard.path().join("templates");
        Dir {
            _guard: guard,
            path,
        }
    }

    fn read_raw(dir: &Dir, stem: &str) -> String {
        fs::read_to_string(template_path(&dir.path, stem)).unwrap()
    }

    fn new_input(name: &str, kind: NoteKind, tags: &[&str], content: &str) -> TemplateUpsertInput {
        TemplateUpsertInput {
            file_name: None,
            name: name.to_string(),
            kind,
            tags: tags.iter().map(|t| t.to_string()).collect(),
            content: content.to_string(),
        }
    }

    // ---- 文件名过滤 ----
    #[test]
    fn sanitize_rejects_forbidden_and_reserved_names() {
        for bad in [
            "a/b", "a\\b", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b",
        ] {
            let err = sanitize_template_name(bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        for bad in ["CON", "con", "Com1", "NUL", "lpt9"] {
            let err = sanitize_template_name(bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        for bad in [".", ".."] {
            assert!(sanitize_template_name(bad).is_err(), "{bad}");
        }
        assert!(matches!(
            sanitize_template_name("含\u{7}控制符").unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }

    #[test]
    fn sanitize_trims_strips_md_suffix_and_applies_fallback() {
        assert_eq!(sanitize_template_name("  读书模板  ").unwrap(), "读书模板");
        // 结尾 .md 剥除，避免双扩展名
        assert_eq!(sanitize_template_name("笔记.md").unwrap(), "笔记");
        // 清洗后为空 → 兜底名
        assert_eq!(
            sanitize_template_name("   ").unwrap(),
            DEFAULT_TEMPLATE_NAME
        );
        assert_eq!(
            sanitize_template_name(".md").unwrap(),
            DEFAULT_TEMPLATE_NAME
        );
        assert_eq!(sanitize_template_name("a b-c").unwrap(), "a b-c");
    }

    // ---- 新建（upsert fileName=None）----
    #[test]
    fn create_writes_canonical_file_and_dedupes_conflicts() {
        let dir = temp_dir();
        let first = upsert_template(
            &dir.path,
            &new_input(
                "读书笔记",
                NoteKind::Card,
                &["读书", "输出"],
                "## 一句话总结\n",
            ),
        )
        .unwrap();
        assert_eq!(first.file_name, "读书笔记.md");
        assert_eq!(first.name, "读书笔记");
        assert_eq!(first.kind, NoteKind::Card);
        assert_eq!(first.tags, vec!["读书".to_string(), "输出".to_string()]);
        assert_eq!(first.content, "## 一句话总结\n");
        assert_eq!(
            read_raw(&dir, "读书笔记"),
            "---\nkind: card\ntags: [读书, 输出]\n---\n\n## 一句话总结\n"
        );

        // 同名新建自动 -2 / -3
        let second =
            upsert_template(&dir.path, &new_input("读书笔记", NoteKind::Long, &[], "")).unwrap();
        assert_eq!(second.file_name, "读书笔记-2.md");
        let third =
            upsert_template(&dir.path, &new_input("读书笔记", NoteKind::Long, &[], "")).unwrap();
        assert_eq!(third.file_name, "读书笔记-3.md");

        // 空名 → 兜底名，兜底名也参与去重
        let unnamed =
            upsert_template(&dir.path, &new_input("  ", NoteKind::Card, &[], "")).unwrap();
        assert_eq!(unnamed.name, DEFAULT_TEMPLATE_NAME);
    }

    // ---- list ----
    #[test]
    fn list_is_sorted_skips_non_md_and_tolerates_bad_frontmatter() {
        let dir = temp_dir();
        assert!(
            list_templates(&dir.path).unwrap().is_empty(),
            "目录缺失返回空"
        );

        upsert_template(&dir.path, &new_input("乙模板", NoteKind::Card, &["x"], "")).unwrap();
        upsert_template(&dir.path, &new_input("甲模板", NoteKind::Long, &[], "")).unwrap();
        fs::write(dir.path.join("草稿.md.tmp"), "临时").unwrap();
        fs::write(dir.path.join("说明.txt"), "非 markdown").unwrap();

        let list = list_templates(&dir.path).unwrap();
        assert_eq!(
            list.iter()
                .map(|t| t.file_name.as_str())
                .collect::<Vec<_>>(),
            vec!["乙模板.md", "甲模板.md"],
            "按文件名排序，排除 tmp 与非 md"
        );
        assert_eq!(list[0].tags, vec!["x".to_string()]);
        assert_eq!(list[1].kind, NoteKind::Long);

        // 手改模板文件（含坏 frontmatter）→ list 宽松容错生效
        fs::write(
            template_path(&dir.path, "乙模板"),
            "---\nkind: 幻灯片\ntags: [手改]\n---\n手改正文",
        )
        .unwrap();
        let list = list_templates(&dir.path).unwrap();
        assert_eq!(list[0].kind, NoteKind::Card, "坏 kind 容错为 card");
        assert_eq!(list[0].tags, vec!["手改".to_string()]);
        assert_eq!(list[0].content, "手改正文");
    }

    // ---- 更新 / 改名（upsert fileName=Some）----
    #[test]
    fn update_same_name_overwrites_in_place() {
        let dir = temp_dir();
        upsert_template(
            &dir.path,
            &new_input("旧内容", NoteKind::Card, &["旧"], "v1"),
        )
        .unwrap();

        let updated = upsert_template(
            &dir.path,
            &TemplateUpsertInput {
                file_name: Some("旧内容.md".to_string()),
                name: "旧内容".to_string(),
                kind: NoteKind::Table,
                tags: vec!["新".to_string()],
                content: "v2 正文".to_string(),
            },
        )
        .unwrap();
        assert_eq!(updated.file_name, "旧内容.md");
        assert_eq!(updated.kind, NoteKind::Table);
        assert_eq!(updated.content, "v2 正文");
        assert_eq!(list_templates(&dir.path).unwrap().len(), 1);
    }

    #[test]
    fn rename_writes_new_file_deletes_old_and_dedupes_conflict() {
        let dir = temp_dir();
        upsert_template(
            &dir.path,
            &new_input("旧名", NoteKind::Long, &["标签"], "正文内容"),
        )
        .unwrap();
        upsert_template(&dir.path, &new_input("占位", NoteKind::Card, &[], "")).unwrap();

        // 改名到已存在的「占位」→ 自动 -2，旧文件删除、正文迁移
        let renamed = upsert_template(
            &dir.path,
            &TemplateUpsertInput {
                file_name: Some("旧名.md".to_string()),
                name: "占位".to_string(),
                kind: NoteKind::Long,
                tags: vec!["标签".to_string()],
                content: "正文内容".to_string(),
            },
        )
        .unwrap();
        assert_eq!(renamed.file_name, "占位-2.md");
        assert_eq!(renamed.name, "占位-2");
        assert!(!template_path(&dir.path, "旧名").exists(), "旧文件应删除");
        let raw = read_raw(&dir, "占位-2");
        assert!(raw.starts_with("---\nkind: long\ntags: [标签]\n---\n"));
        assert!(raw.contains("正文内容"), "正文保留");

        let names: Vec<String> = list_templates(&dir.path)
            .unwrap()
            .iter()
            .map(|t| t.file_name.clone())
            .collect();
        assert_eq!(names, vec!["占位-2.md".to_string(), "占位.md".to_string()]);
    }

    #[test]
    fn update_with_content_carrying_frontmatter_strips_it() {
        let dir = temp_dir();
        let result = upsert_template(
            &dir.path,
            &TemplateUpsertInput {
                file_name: Some("已存在.md".to_string()),
                name: "已存在".to_string(),
                kind: NoteKind::Card,
                tags: vec![],
                content: "---\nkind: long\ntags: [旧]\n---\n\n干净正文".to_string(),
            },
        )
        .unwrap();
        assert_eq!(result.content, "干净正文");
        assert_eq!(read_raw(&dir, "已存在"), "---\nkind: card\n---\n\n干净正文");
    }

    #[test]
    fn upsert_rejects_forbidden_names() {
        let dir = temp_dir();
        let err =
            upsert_template(&dir.path, &new_input("坏/名", NoteKind::Card, &[], "")).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));

        let err = upsert_template(
            &dir.path,
            &TemplateUpsertInput {
                file_name: Some("a|b.md".to_string()),
                name: "任意".to_string(),
                kind: NoteKind::Card,
                tags: vec![],
                content: String::new(),
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    // ---- delete ----
    #[test]
    fn delete_reports_idempotent_result() {
        let dir = temp_dir();
        upsert_template(&dir.path, &new_input("待删", NoteKind::Card, &[], "")).unwrap();
        assert_eq!(delete_template(&dir.path, "待删.md").unwrap().deleted, true);
        assert_eq!(
            delete_template(&dir.path, "待删.md").unwrap().deleted,
            false,
            "再删返回 false（幂等）"
        );
        // 路径穿越被文件名过滤拦截
        assert!(matches!(
            delete_template(&dir.path, "../escape.md").unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }

    // ---- 原子写与目录惰性创建 ----
    #[test]
    fn write_creates_missing_dir_and_leaves_no_tmp_behind() {
        let dir = temp_dir();
        assert!(!dir.path.exists());
        upsert_template(&dir.path, &new_input("惰性建目录", NoteKind::Card, &[], "")).unwrap();
        assert!(dir.path.is_dir());
        let leftovers: Vec<String> = fs::read_dir(&dir.path)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留 tmp: {leftovers:?}");
    }

    // ---- 解析 ∘ 落盘 往返 ----
    #[test]
    fn written_file_roundtrips_through_frontmatter_parse() {
        let dir = temp_dir();
        let input = new_input(
            "往返",
            NoteKind::Table,
            &["重要, 紧急", "备忘"],
            "| 列 |\n|---|\n",
        );
        let saved = upsert_template(&dir.path, &input).unwrap();
        assert_eq!(
            read_raw(&dir, "往返"),
            "---\nkind: table\ntags: [\"重要, 紧急\", 备忘]\n---\n\n| 列 |\n|---|\n",
            "含逗号标签序列化时带引号"
        );
        let list = list_templates(&dir.path).unwrap();
        assert_eq!(list, vec![saved], "落盘文件重新解析应与保存结果一致");
        assert_eq!(
            list[0].tags,
            vec!["重要, 紧急".to_string(), "备忘".to_string()]
        );
    }
}
