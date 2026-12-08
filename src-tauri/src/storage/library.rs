//! 项目文件夹布局、配置文件持久化与运行时库切换。

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use super::{db, files};
use crate::error::{AppError, AppResult};
use crate::notes::model::RecoveryReport;
use crate::notes::service::recover_pending_operations;

const CONFIG_FILE_NAME: &str = "qynote-config.json";
const DEFAULT_FOLDER_NAME: &str = "QYNote";

/// 库目录布局：root 下 `notes/` 正文目录、`resources/` 资料库目录、
/// `ai-memory/` AI 记忆目录、`flowcharts/` 流程图目录、`templates/` 笔记模板
/// 目录、`sketches/` 手绘白板目录、`diary/` 日记目录、`todos/` 待办目录、
/// `drawio/` DrawIO 图目录与 `qynote.db`。
#[derive(Clone, Debug)]
pub struct LibraryPaths {
    pub root: PathBuf,
    pub notes_dir: PathBuf,
    pub resources_dir: PathBuf,
    pub ai_memory_dir: PathBuf,
    pub flowcharts_dir: PathBuf,
    pub templates_dir: PathBuf,
    pub sketches_dir: PathBuf,
    pub diary_dir: PathBuf,
    pub todos_dir: PathBuf,
    pub drawio_dir: PathBuf,
    pub db_path: PathBuf,
}

impl LibraryPaths {
    pub fn from_root(root: PathBuf) -> Self {
        let notes_dir = root.join("notes");
        let resources_dir = root.join("resources");
        let ai_memory_dir = root.join("ai-memory");
        let flowcharts_dir = root.join("flowcharts");
        let templates_dir = root.join("templates");
        let sketches_dir = root.join("sketches");
        let diary_dir = root.join("diary");
        let todos_dir = root.join("todos");
        let drawio_dir = root.join("drawio");
        let db_path = root.join("qynote.db");
        Self {
            root,
            notes_dir,
            resources_dir,
            ai_memory_dir,
            flowcharts_dir,
            templates_dir,
            sketches_dir,
            diary_dir,
            todos_dir,
            drawio_dir,
            db_path,
        }
    }
}

/// 暴露给前端设置面板的项目文件夹信息。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryInfo {
    pub current_root: String,
    pub default_root: String,
    pub is_default: bool,
    pub notes_dir: String,
    pub resources_dir: String,
    pub db_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchLibraryInput {
    pub root_path: String,
    #[serde(default, alias = "moveExisting")]
    pub copy_existing: bool,
}

#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LibraryConfig {
    library_root: Option<String>,
}

/// 持有当前打开的库连接与目录上下文；切换项目文件夹时在锁内原子替换。
pub struct LibraryRuntime {
    pub conn: Connection,
    pub paths: LibraryPaths,
    pub default_root: PathBuf,
    pub config_path: PathBuf,
}

/// Tauri managed state：串行化写操作与文件夹切换。
pub struct LibraryState(pub Mutex<LibraryRuntime>);

fn normalize_path_key(path: &Path) -> String {
    let mut parts: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => {
                parts.push(p.as_os_str().to_string_lossy().to_string());
            }
            Component::RootDir => {
                if parts.is_empty() {
                    parts.push("/".to_string());
                }
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if parts.len() > 1 {
                    parts.pop();
                }
            }
            Component::Normal(s) => {
                parts.push(s.to_string_lossy().to_string());
            }
        }
    }
    let joined = parts.join("/");
    #[cfg(target_os = "windows")]
    {
        joined.to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        joined
    }
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    normalize_path_key(a) == normalize_path_key(b)
}

fn is_nested_inside(parent: &Path, candidate: &Path) -> bool {
    let p = normalize_path_key(parent);
    let c = normalize_path_key(candidate);
    if p == c {
        return false;
    }
    let prefix = if p.ends_with('/') { p } else { format!("{p}/") };
    c.starts_with(&prefix)
}

fn load_configured_root(config_path: &Path) -> Option<PathBuf> {
    let raw = fs::read_to_string(config_path).ok()?;
    let parsed: LibraryConfig = serde_json::from_str(&raw).ok()?;
    let trimmed = parsed.library_root?.trim().to_string();
    if trimmed.is_empty() {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if path.is_absolute() {
        Some(path)
    } else {
        None
    }
}

fn save_configured_root(config_path: &Path, custom_root: Option<&Path>) -> AppResult<()> {
    if let Some(parent) = config_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let config = LibraryConfig {
        library_root: custom_root.map(|p| p.to_string_lossy().to_string()),
    };
    let json = serde_json::to_string_pretty(&config)
        .map_err(|err| AppError::Storage(format!("序列化配置失败: {err}")))?;
    let tmp = config_path.with_extension("json.tmp");
    files::write_tmp_fsync(&tmp, &json)?;
    files::replace_file(&tmp, config_path)?;
    Ok(())
}

fn open_root(root: PathBuf) -> AppResult<(LibraryPaths, Connection, RecoveryReport)> {
    let paths = LibraryPaths::from_root(root);
    fs::create_dir_all(&paths.notes_dir)?;
    fs::create_dir_all(&paths.resources_dir)?;
    let mut conn = db::open_connection(&paths.db_path)?;
    db::run_migrations(&conn)?;
    if let Err(err) =
        crate::zotero::import::ensure_literature_pipeline(&mut conn, &paths.templates_dir)
    {
        log::warn!("初始化 Zotero 文献模板与管道失败: {err}");
    }
    // 一次性迁移（PRD D5）：存量配置的自动管道开关置开一次，失败仅告警不阻断启动
    if let Err(err) = crate::zotero::config::ensure_auto_pipeline_default_on(&conn) {
        log::warn!("迁移 Zotero 自动管道默认开配置失败: {err}");
    }
    let report = recover_pending_operations(&mut conn, &paths.notes_dir).unwrap_or_else(|err| {
        RecoveryReport {
            errors: vec![format!("启动恢复失败: {err}")],
            ..RecoveryReport::default()
        }
    });
    Ok((paths, conn, report))
}

struct MovedEntries {
    files: Vec<PathBuf>,
    dirs: Vec<PathBuf>,
}

fn is_root_db_artifact(name: &str) -> bool {
    matches!(
        name,
        "qynote.db" | "qynote.db-wal" | "qynote.db-shm" | "qynote.db-journal"
    )
}

fn copy_dir_recursive_for_move(
    src_dir: &Path,
    dst_dir: &Path,
    is_root: bool,
    moved: &mut MovedEntries,
) -> AppResult<()> {
    if !src_dir.exists() {
        return Ok(());
    }
    fs::create_dir_all(dst_dir)?;
    for entry in fs::read_dir(src_dir)? {
        let entry = entry?;
        let src_path = entry.path();
        let Some(name) = src_path.file_name() else {
            continue;
        };
        let name_str = name.to_string_lossy();
        if src_path.is_dir() {
            let dst_path = dst_dir.join(name);
            copy_dir_recursive_for_move(&src_path, &dst_path, false, moved)?;
            // 后序入栈（最深层目录在前），便于随后自底向上安全删除空目录
            moved.dirs.push(src_path);
            continue;
        }
        if !src_path.is_file() {
            continue;
        }
        if name_str.ends_with(".tmp") {
            continue;
        }
        if is_root && is_root_db_artifact(&name_str) {
            continue;
        }
        let dst_path = dst_dir.join(name);
        if !dst_path.exists() {
            fs::copy(&src_path, &dst_path)?;
            moved.files.push(src_path);
        }
    }
    Ok(())
}

fn copy_root_contents_for_move(src_root: &Path, dst_root: &Path) -> AppResult<MovedEntries> {
    let mut moved = MovedEntries {
        files: Vec::new(),
        dirs: Vec::new(),
    };
    copy_dir_recursive_for_move(src_root, dst_root, true, &mut moved)?;
    Ok(moved)
}

fn remove_file_best_effort(path: &Path) {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            log::warn!("清理已迁移文件「{}」失败（已保留）: {err}", path.display());
        }
    }
}

fn cleanup_moved_source(old_root: &Path, moved: &MovedEntries) {
    for artifact in [
        "qynote.db",
        "qynote.db-wal",
        "qynote.db-shm",
        "qynote.db-journal",
    ] {
        remove_file_best_effort(&old_root.join(artifact));
    }
    for file in &moved.files {
        remove_file_best_effort(file);
    }
    for dir in &moved.dirs {
        match fs::remove_dir(dir) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                log::warn!(
                    "清理已迁移目录「{}」失败（可能非空或被占用）: {err}",
                    dir.display()
                );
            }
        }
    }
}

impl LibraryRuntime {
    /// 初始化运行时：优先加载已配置的自定义目录；若失败则自动回退到默认目录。
    pub fn init(app_data_dir: &Path) -> AppResult<(Self, RecoveryReport)> {
        let default_root = app_data_dir.join(DEFAULT_FOLDER_NAME);
        let config_path = app_data_dir.join(CONFIG_FILE_NAME);

        if let Some(custom_root) = load_configured_root(&config_path) {
            match open_root(custom_root.clone()) {
                Ok((paths, conn, report)) => {
                    return Ok((
                        Self {
                            conn,
                            paths,
                            default_root,
                            config_path,
                        },
                        report,
                    ));
                }
                Err(err) => {
                    let (paths, conn, mut report) = open_root(default_root.clone())?;
                    report.errors.push(format!(
                        "自定义项目文件夹「{}」无法访问，已回退到默认目录: {err}",
                        custom_root.display()
                    ));
                    return Ok((
                        Self {
                            conn,
                            paths,
                            default_root,
                            config_path,
                        },
                        report,
                    ));
                }
            }
        }

        let (paths, conn, report) = open_root(default_root.clone())?;
        Ok((
            Self {
                conn,
                paths,
                default_root,
                config_path,
            },
            report,
        ))
    }

    pub fn info(&self) -> LibraryInfo {
        LibraryInfo {
            current_root: self.paths.root.to_string_lossy().to_string(),
            default_root: self.default_root.to_string_lossy().to_string(),
            is_default: paths_equal(&self.paths.root, &self.default_root),
            notes_dir: self.paths.notes_dir.to_string_lossy().to_string(),
            resources_dir: self.paths.resources_dir.to_string_lossy().to_string(),
            db_path: self.paths.db_path.to_string_lossy().to_string(),
        }
    }

    /// 切换项目文件夹：支持可选复制当前数据（目标无库时）并原子迁移配置。
    pub fn switch_root(
        &mut self,
        root_path: &str,
        copy_existing: bool,
    ) -> AppResult<(LibraryInfo, RecoveryReport)> {
        let trimmed = root_path.trim();
        if trimmed.is_empty() {
            return Err(AppError::InvalidInput("项目文件夹路径不能为空".to_string()));
        }
        let target = PathBuf::from(trimmed);
        if !target.is_absolute() {
            return Err(AppError::InvalidInput(
                "项目文件夹必须是完整的绝对路径".to_string(),
            ));
        }
        if target.is_file() {
            return Err(AppError::InvalidInput(
                "目标路径已是一个文件，请选择文件夹".to_string(),
            ));
        }

        if paths_equal(&self.paths.root, &target) {
            let custom = if paths_equal(&target, &self.default_root) {
                None
            } else {
                Some(target.as_path())
            };
            save_configured_root(&self.config_path, custom)?;
            return Ok((self.info(), RecoveryReport::default()));
        }

        if copy_existing && is_nested_inside(&self.paths.root, &target) {
            return Err(AppError::InvalidInput(
                "移动数据时，目标文件夹不能位于当前项目文件夹内部".to_string(),
            ));
        }

        let new_paths = LibraryPaths::from_root(target);
        let should_move = copy_existing && !new_paths.db_path.exists();
        let moved = if should_move {
            fs::create_dir_all(&new_paths.root)?;
            let entries = copy_root_contents_for_move(&self.paths.root, &new_paths.root)?;
            self.conn.execute(
                "VACUUM INTO ?1",
                params![new_paths.db_path.to_string_lossy().to_string()],
            )?;
            Some(entries)
        } else {
            None
        };

        let (opened_paths, new_conn, report) = open_root(new_paths.root)?;
        let custom = if paths_equal(&opened_paths.root, &self.default_root) {
            None
        } else {
            Some(opened_paths.root.as_path())
        };
        save_configured_root(&self.config_path, custom)?;

        let old_conn = std::mem::replace(&mut self.conn, new_conn);
        let old_root = std::mem::replace(&mut self.paths, opened_paths).root;
        // 显式释放旧 SQLite 连接，确保 Windows 上清理旧库文件时无文件锁
        drop(old_conn);

        if let Some(moved_entries) = moved {
            cleanup_moved_source(&old_root, &moved_entries);
        }

        Ok((self.info(), report))
    }

    pub fn reset_to_default(
        &mut self,
        copy_existing: bool,
    ) -> AppResult<(LibraryInfo, RecoveryReport)> {
        let default_str = self.default_root.to_string_lossy().to_string();
        self.switch_root(&default_str, copy_existing)
    }
}

/// 在系统文件管理器中打开当前项目文件夹。
pub fn open_folder_in_file_manager(path: &Path) -> AppResult<()> {
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer").arg(path).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(path).spawn()?;
    }
    Ok(())
}

/// 唤起系统原生文件夹选择框；用户取消时返回 `Ok(None)`。
pub fn pick_folder_dialog(initial_dir: Option<&str>) -> AppResult<Option<String>> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let script = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择 QYNote 项目文件夹'
$dialog.UseDescriptionForTitle = $true
$dialog.ShowNewFolderButton = $true
$init = $env:QYNOTE_INITIAL_DIR
if ($init -and (Test-Path -LiteralPath $init)) {
    $dialog.SelectedPath = $init
}
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.Write($dialog.SelectedPath)
}
"#;
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW);
        if let Some(dir) = initial_dir.filter(|s| !s.trim().is_empty()) {
            cmd.env("QYNOTE_INITIAL_DIR", dir);
        }
        let output = cmd.output()?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(AppError::Io(std::io::Error::other(if err.is_empty() {
                "打开文件夹选择框失败".to_string()
            } else {
                err
            })));
        }
        let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if selected.is_empty() {
            return Ok(None);
        }
        Ok(Some(selected))
    }

    #[cfg(target_os = "macos")]
    {
        let output = Command::new("osascript")
            .args([
                "-e",
                "POSIX path of (choose folder with prompt \"选择 QYNote 项目文件夹\")",
            ])
            .output()?;
        if !output.status.success() {
            return Ok(None);
        }
        let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if selected.is_empty() {
            return Ok(None);
        }
        return Ok(Some(selected));
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let output = Command::new("zenity")
            .args([
                "--file-selection",
                "--directory",
                "--title=选择 QYNote 项目文件夹",
            ])
            .output()?;
        if !output.status.success() {
            return Ok(None);
        }
        let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if selected.is_empty() {
            return Ok(None);
        }
        return Ok(Some(selected));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::model::{CreateNoteInput, NoteKind};
    use crate::notes::service::{create_note, list_notes};

    #[test]
    fn init_uses_default_root_and_persists_custom_root() {
        let app_dir = tempfile::tempdir().unwrap();
        let custom_dir = tempfile::tempdir().unwrap();
        let custom_root = custom_dir.path().join("MyWorkspace");

        let (mut rt, report) = LibraryRuntime::init(app_dir.path()).unwrap();
        assert!(report.errors.is_empty());
        assert!(rt.info().is_default);
        assert_eq!(
            PathBuf::from(&rt.info().default_root),
            app_dir.path().join("QYNote")
        );

        create_note(
            &mut rt.conn,
            &rt.paths.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: "默认目录卡片".to_string(),
                content: Some("初始内容".to_string()),
                tags: vec!["默认".to_string()],
                properties: vec![],
            },
        )
        .unwrap();

        let (info, _) = rt
            .switch_root(&custom_root.to_string_lossy(), true)
            .unwrap();
        assert!(!info.is_default);
        assert_eq!(PathBuf::from(&info.current_root), custom_root);
        assert_eq!(list_notes(&rt.conn, None).unwrap().len(), 1);
        drop(rt);

        // 重启后再 init：自动加载上次持久化的自定义项目文件夹
        let (reloaded, _) = LibraryRuntime::init(app_dir.path()).unwrap();
        assert!(!reloaded.info().is_default);
        assert_eq!(PathBuf::from(&reloaded.info().current_root), custom_root);
        let notes = list_notes(&reloaded.conn, None).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].title, "默认目录卡片");
    }

    #[test]
    fn switch_to_existing_library_preserves_target_and_reset_returns_to_default() {
        let app_dir = tempfile::tempdir().unwrap();
        let other_dir = tempfile::tempdir().unwrap();
        let target_root = other_dir.path().join("ExistingLib");

        // 在目标目录预先建立独立库
        {
            let (paths, mut conn, _) = open_root(target_root.clone()).unwrap();
            create_note(
                &mut conn,
                &paths.notes_dir,
                CreateNoteInput {
                    kind: NoteKind::Long,
                    title: "目标目录笔记".to_string(),
                    content: Some("已有笔记".to_string()),
                    tags: vec![],
                    properties: vec![],
                },
            )
            .unwrap();
        }

        let (mut rt, _) = LibraryRuntime::init(app_dir.path()).unwrap();
        let source_root = rt.paths.root.clone();
        let source_note = create_note(
            &mut rt.conn,
            &rt.paths.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: "源目录保留笔记".to_string(),
                content: Some("源内容".to_string()),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap();

        let (switched, _) = rt
            .switch_root(&target_root.to_string_lossy(), true)
            .unwrap();
        assert!(!switched.is_default);
        let list = list_notes(&rt.conn, None).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "目标目录笔记");
        // 目标已有数据库时，不覆盖目标且不删除源目录数据
        assert!(source_root.join("qynote.db").exists());
        assert!(source_root
            .join("notes")
            .join(format!("{}.md", source_note.summary.id))
            .exists());

        // 恢复默认项目文件夹
        let (reset_info, _) = rt.reset_to_default(false).unwrap();
        assert!(reset_info.is_default);
        let restored = list_notes(&rt.conn, None).unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].title, "源目录保留笔记");
    }

    #[test]
    fn switch_rejects_relative_path_and_nested_copy() {
        let app_dir = tempfile::tempdir().unwrap();
        let (mut rt, _) = LibraryRuntime::init(app_dir.path()).unwrap();

        let rel_err = rt.switch_root("relative/path", false).unwrap_err();
        assert!(matches!(rel_err, AppError::InvalidInput(_)));

        let nested = rt.paths.root.join("child");
        let nested_err = rt.switch_root(&nested.to_string_lossy(), true).unwrap_err();
        assert!(matches!(nested_err, AppError::InvalidInput(_)));
    }

    #[test]
    fn switch_root_moves_all_directories_and_cleans_source() {
        let app_dir = tempfile::tempdir().unwrap();
        let target_parent = tempfile::tempdir().unwrap();
        let new_root = target_parent.path().join("MovedWorkspace");

        let (mut rt, _) = LibraryRuntime::init(app_dir.path()).unwrap();
        let old_root = rt.paths.root.clone();

        let note = create_note(
            &mut rt.conn,
            &rt.paths.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Long,
                title: "完整迁移测试".to_string(),
                content: Some("迁移正文".to_string()),
                tags: vec!["迁移".to_string()],
                properties: vec![],
            },
        )
        .unwrap();

        fs::write(rt.paths.resources_dir.join("paper.pdf"), b"%PDF-1.4").unwrap();
        fs::create_dir_all(rt.paths.ai_memory_dir.join("topics")).unwrap();
        fs::write(
            rt.paths.ai_memory_dir.join("topics").join("demo.md"),
            "memory-topic",
        )
        .unwrap();
        fs::create_dir_all(&rt.paths.flowcharts_dir).unwrap();
        fs::write(rt.paths.flowcharts_dir.join("f1.md"), "flowchart-body").unwrap();
        fs::create_dir_all(&rt.paths.templates_dir).unwrap();
        fs::write(rt.paths.templates_dir.join("t1.md"), "template-body").unwrap();
        fs::create_dir_all(&rt.paths.sketches_dir).unwrap();
        fs::write(rt.paths.sketches_dir.join("s1.excalidraw"), "sketch-body").unwrap();
        fs::create_dir_all(rt.paths.diary_dir.join("templates")).unwrap();
        fs::write(rt.paths.diary_dir.join("2026-12-07.md"), "diary-body").unwrap();
        fs::write(
            rt.paths.diary_dir.join("templates").join("晨间复盘.md"),
            "template-body",
        )
        .unwrap();
        fs::create_dir_all(&rt.paths.todos_dir).unwrap();
        fs::write(rt.paths.todos_dir.join("todos.json"), r#"[{"id":"11111111-2222-4333-8444-555555555555","title":"待办正文","done":false,"type":"normal","date":null,"createdAt":1,"updatedAt":1}]"#).unwrap();
        fs::create_dir_all(&rt.paths.drawio_dir).unwrap();
        fs::write(rt.paths.drawio_dir.join("d1.drawio"), "<mxfile/>").unwrap();
        fs::create_dir_all(old_root.join("custom-dir")).unwrap();
        fs::write(old_root.join("custom-dir").join("hello.txt"), "custom-data").unwrap();

        let (info, _) = rt.switch_root(&new_root.to_string_lossy(), true).unwrap();
        assert_eq!(PathBuf::from(&info.current_root), new_root);

        // 新目录包含全部迁移内容与数据库
        let notes = list_notes(&rt.conn, None).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].title, "完整迁移测试");
        assert!(new_root
            .join("notes")
            .join(format!("{}.md", note.summary.id))
            .is_file());
        assert_eq!(
            fs::read(new_root.join("resources").join("paper.pdf")).unwrap(),
            b"%PDF-1.4"
        );
        assert_eq!(
            fs::read_to_string(new_root.join("ai-memory").join("topics").join("demo.md")).unwrap(),
            "memory-topic"
        );
        assert_eq!(
            fs::read_to_string(new_root.join("flowcharts").join("f1.md")).unwrap(),
            "flowchart-body"
        );
        assert_eq!(
            fs::read_to_string(new_root.join("templates").join("t1.md")).unwrap(),
            "template-body"
        );
        assert_eq!(
            fs::read_to_string(new_root.join("sketches").join("s1.excalidraw")).unwrap(),
            "sketch-body"
        );
        assert_eq!(
            fs::read_to_string(new_root.join("diary").join("2026-12-07.md")).unwrap(),
            "diary-body"
        );
        assert_eq!(
            fs::read_to_string(new_root.join("diary").join("templates").join("晨间复盘.md"))
                .unwrap(),
            "template-body"
        );
        assert_eq!(
            fs::read_to_string(new_root.join("custom-dir").join("hello.txt")).unwrap(),
            "custom-data"
        );
        assert_eq!(
            fs::read_to_string(new_root.join("todos").join("todos.json")).unwrap(),
            r#"[{"id":"11111111-2222-4333-8444-555555555555","title":"待办正文","done":false,"type":"normal","date":null,"createdAt":1,"updatedAt":1}]"#
        );
        assert_eq!(
            fs::read_to_string(new_root.join("drawio").join("d1.drawio")).unwrap(),
            "<mxfile/>"
        );

        // 旧目录内已迁移的文件、数据库与空目录均已清理
        for removed in [
            "qynote.db",
            "qynote.db-wal",
            "qynote.db-shm",
            "notes",
            "resources",
            "ai-memory",
            "flowcharts",
            "templates",
            "sketches",
            "diary",
            "todos",
            "drawio",
            "custom-dir",
        ] {
            assert!(
                !old_root.join(removed).exists(),
                "旧目录残留未清理：{removed}"
            );
        }
    }

    #[test]
    fn switch_root_without_move_flag_keeps_source_intact() {
        let app_dir = tempfile::tempdir().unwrap();
        let target_parent = tempfile::tempdir().unwrap();
        let new_root = target_parent.path().join("FreshWorkspace");

        let (mut rt, _) = LibraryRuntime::init(app_dir.path()).unwrap();
        let old_root = rt.paths.root.clone();
        let note = create_note(
            &mut rt.conn,
            &rt.paths.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: "仅切换不移动".to_string(),
                content: Some("保留原处".to_string()),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap();

        rt.switch_root(&new_root.to_string_lossy(), false).unwrap();
        assert!(list_notes(&rt.conn, None).unwrap().is_empty());
        assert!(old_root.join("qynote.db").is_file());
        assert!(old_root
            .join("notes")
            .join(format!("{}.md", note.summary.id))
            .is_file());
    }
}
