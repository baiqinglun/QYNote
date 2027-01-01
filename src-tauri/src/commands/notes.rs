//! Tauri 命令层：参数交给 serde 校验（结构体反序列化），
//! 业务逻辑全部下沉 `notes::service`，本层只做锁与转发（design.md §7）。
//! 写路径成功后向 AI 记忆 changelog 追加事件（best-effort，见 `ai::memory`）。

use serde::Serialize;
use crate::storage::files::sha256_hex;
use rusqlite::{params, Connection};
use tauri::State;

use crate::ai::memory::{self, MemoryAction};
use crate::error::{AppError, AppResult};
use crate::notes::model::{
    CreateNoteInput, ImportNotesInput, ImportNotesResult, NoteChangelog, NoteDetail, NoteGridItem,
    NoteKind, NoteLinksResult, NoteSummary, RecoveryReport, RenameTagOutcome, SaveInput,
    SaveResult, TagUsage, UpdateRevisionSummaryInput,
};
use crate::notes::service;
use crate::storage::library::{LibraryRuntime, LibraryState};
use crate::RecoveryState;

/// 锁住项目库上下文（连接 + 当前目录）。持有锁的临界区覆盖「文件 IO + 事务」，
/// 实现「每个库串行处理写入」（ARCHITECTURE.md §3）并跟随项目文件夹实时切换。
pub(super) fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("数据库连接不可用（锁已被污染）".to_string()))
}

// ---------------------------------------------------------------------------
// AI 记忆挂接（UI 写路径）
// ---------------------------------------------------------------------------
//
// 以下四个包装函数都在 `LibraryState` 锁内调用；内部走
// `memory::try_record_note_event`（开关关闭跳过、IO 失败仅 log::warn!，
// 绝不影响命令返回值——PRD R2）。

/// 新建成功：载荷取自 `create_note` 返回的 `NoteDetail`。
fn record_created(rt: &LibraryRuntime, detail: &NoteDetail) {
    memory::try_record_note_event(
        &rt.conn,
        &rt.paths.ai_memory_dir,
        MemoryAction::Created,
        &detail.summary.id,
        &detail.summary.title,
        detail.summary.kind.as_str(),
        &detail.tags,
    );
}

/// 保存成功：载荷取自 `SaveInput`（保存成功后库内即为其值；
/// `SaveResult` 只含版本信息）。
fn record_saved(rt: &LibraryRuntime, id: &str, title: &str, kind: NoteKind, tags: &[String]) {
    memory::try_record_note_event(
        &rt.conn,
        &rt.paths.ai_memory_dir,
        MemoryAction::Updated,
        id,
        title,
        kind.as_str(),
        tags,
    );
}

/// 删除成功：载荷取自删除前查询到的 `NoteDetail`。
fn record_deleted(rt: &LibraryRuntime, detail: &NoteDetail) {
    memory::try_record_note_event(
        &rt.conn,
        &rt.paths.ai_memory_dir,
        MemoryAction::Deleted,
        &detail.summary.id,
        &detail.summary.title,
        detail.summary.kind.as_str(),
        &detail.tags,
    );
}

/// 单条导入成功：`NoteSummary` 不含标签，按 note id 现查（与 ai::tools 同口径）。
fn record_imported(rt: &LibraryRuntime, summary: &NoteSummary) {
    let tags = note_tags(&rt.conn, &summary.id);
    memory::try_record_note_event(
        &rt.conn,
        &rt.paths.ai_memory_dir,
        MemoryAction::Imported,
        &summary.id,
        &summary.title,
        summary.kind.as_str(),
        &tags,
    );
}

/// 单条笔记的标签名列表（`notes::service::query_tags` 为私有，此处同 SQL 口径查询）。
fn note_tags(conn: &Connection, note_id: &str) -> Vec<String> {
    let mut stmt = match conn.prepare(
        "SELECT t.name FROM tags t \
         JOIN note_tags nt ON nt.tag_id = t.id \
         WHERE nt.note_id = ?1 ORDER BY t.name",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return Vec::new(),
    };
    let rows = stmt.query_map(params![note_id], |row| row.get::<_, String>(0));
    match rows {
        Ok(rows) => rows.filter_map(Result::ok).collect(),
        Err(_) => Vec::new(),
    }
}

// The visible changelog version only advances on explicit version saves.
// Bind every edit to the exact library, file contents and metadata it opened.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Versioned<T> {
    #[serde(flatten)]
    value: T,
    revision: String,
    library_id: String,
}

pub(super) fn library_id(rt: &LibraryRuntime) -> String {
    sha256_hex(rt.paths.root.to_string_lossy().as_bytes())
}

fn versioned<T>(rt: &LibraryRuntime, detail: NoteDetail, result: impl FnOnce(NoteDetail) -> T) -> AppResult<Versioned<T>> {
    let library_id = library_id(rt);
    let bytes = serde_json::to_vec(&(&library_id, &detail))
        .map_err(|e| AppError::Storage(e.to_string()))?;
    Ok(Versioned { revision: sha256_hex(&bytes), library_id, value: result(detail) })
}

fn check_revision(rt: &LibraryRuntime, id: &str, expected: &str) -> AppResult<()> {
    let current = service::get_note(&rt.conn, &rt.paths.notes_dir, id)?;
    let current_version = current.summary.save_version;
    if versioned(rt, current, |_| ())?.revision != expected {
        return Err(AppError::VersionConflict { current_version });
    }
    Ok(())
}

#[tauri::command]
pub async fn create_note(
    library: State<'_, LibraryState>,
    input: CreateNoteInput,
) -> Result<Versioned<NoteDetail>, AppError> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    let detail = service::create_note(&mut rt.conn, &notes_dir, input)?;
    record_created(&rt, &detail);
    versioned(&rt, detail, |d| d)
}

#[tauri::command]
pub async fn import_notes(
    library: State<'_, LibraryState>,
    input: ImportNotesInput,
) -> Result<ImportNotesResult, AppError> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    let result = service::import_notes(&mut rt.conn, &notes_dir, input)?;
    // 按每条导入成功的笔记各记一条事件
    for summary in &result.imported {
        record_imported(&rt, summary);
    }
    Ok(result)
}

#[tauri::command]
pub async fn list_notes(
    library: State<'_, LibraryState>,
    kind: Option<NoteKind>,
) -> Result<Vec<NoteSummary>, AppError> {
    let rt = lock_library(&library)?;
    service::list_notes(&rt.conn, kind)
}

#[tauri::command]
pub async fn list_note_cards(
    library: State<'_, LibraryState>,
    kind: Option<NoteKind>,
) -> Result<Vec<NoteGridItem>, AppError> {
    let rt = lock_library(&library)?;
    service::list_note_cards(&rt.conn, &rt.paths.notes_dir, kind)
}

#[tauri::command]
pub async fn get_note(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<Versioned<NoteDetail>, AppError> {
    let rt = lock_library(&library)?;
    let detail = service::get_note(&rt.conn, &rt.paths.notes_dir, &id)?;
    versioned(&rt, detail, |d| d)
}

#[tauri::command]
pub async fn save_note(
    library: State<'_, LibraryState>,
    input: SaveInput,
    base_revision: String,
) -> Result<Versioned<SaveResult>, AppError> {
    let mut rt = lock_library(&library)?;
    check_revision(&rt, &input.id, &base_revision)?;
    let notes_dir = rt.paths.notes_dir.clone();
    // `SaveInput` 按值交给 service；先克隆记忆事件所需载荷（保存成功后库内即为其值）
    let payload = (
        input.id.trim().to_string(),
        input.title.trim().to_string(),
        input.kind,
        input.tags.clone(),
    );
    let result = service::save_note(&mut rt.conn, &notes_dir, input)?;
    let (id, title, kind, tags) = payload;
    record_saved(&rt, &id, &title, kind, &tags);
    let detail = service::get_note(&rt.conn, &notes_dir, &id)?;
    versioned(&rt, detail, |_| result)
}

#[tauri::command]
pub async fn delete_note(library: State<'_, LibraryState>, id: String) -> Result<(), AppError> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    // 删除前快照载荷（仅在记忆开启时查询，避免额外开销）
    let snapshot = if memory_enabled(&rt) {
        service::get_note(&rt.conn, &rt.paths.notes_dir, &id).ok()
    } else {
        None
    };
    service::delete_note(&mut rt.conn, &notes_dir, &id)?;
    if let Some(detail) = snapshot {
        record_deleted(&rt, &detail);
    }
    Ok(())
}

/// 记忆开关的锁内快读（供写路径避免无谓的删除前查询）。
fn memory_enabled(rt: &LibraryRuntime) -> bool {
    crate::ai::model::ai_memory_enabled(&rt.conn)
}

/// 返回启动时的恢复报告（setup 阶段已执行完毕）。
#[tauri::command]
pub async fn get_recovery_report(
    state: State<'_, RecoveryState>,
) -> Result<RecoveryReport, AppError> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Storage("恢复状态不可用（锁已被污染）".to_string()))?;
    Ok(guard.clone())
}

#[tauri::command]
pub async fn list_note_links(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<NoteLinksResult, AppError> {
    let rt = lock_library(&library)?;
    service::list_note_links(&rt.conn, &id)
}

#[tauri::command]
pub async fn get_note_changelog(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<NoteChangelog, AppError> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    service::get_note_changelog(&mut rt.conn, &notes_dir, &id)
}

#[tauri::command]
pub async fn update_revision_summary(
    library: State<'_, LibraryState>,
    input: UpdateRevisionSummaryInput,
) -> Result<NoteChangelog, AppError> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    service::update_revision_summary(&mut rt.conn, &notes_dir, input)
}

#[tauri::command]
pub async fn open_note_changelog(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<(), AppError> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    service::open_note_changelog(&mut rt.conn, &notes_dir, &id)
}

#[tauri::command]
pub async fn reveal_note_changelog(
    library: State<'_, LibraryState>,
    id: String,
) -> Result<(), AppError> {
    let mut rt = lock_library(&library)?;
    let notes_dir = rt.paths.notes_dir.clone();
    service::reveal_note_changelog(&mut rt.conn, &notes_dir, &id)
}

#[tauri::command]
pub async fn list_tags(library: State<'_, LibraryState>) -> Result<Vec<String>, AppError> {
    let rt = lock_library(&library)?;
    let mut tags = service::list_tags(&rt.conn)?;
    let mut seen: std::collections::HashSet<String> = tags.iter().cloned().collect();

    if let Ok(canvases) = crate::canvas::service::list_canvases(&rt.conn) {
        for canvas in canvases {
            for tag in canvas.tags {
                if seen.insert(tag.clone()) {
                    tags.push(tag);
                }
            }
        }
    }
    if let Ok(docs) = crate::flowcharts::store::list_docs(&rt.paths.flowcharts_dir) {
        for doc in docs {
            for tag in doc.tags {
                if seen.insert(tag.clone()) {
                    tags.push(tag);
                }
            }
        }
    }
    if let Ok(resources) = crate::resources::service::list_resources(&rt.conn, None) {
        for item in resources {
            for tag in item.tags {
                if seen.insert(tag.clone()) {
                    tags.push(tag);
                }
            }
        }
    }

    Ok(tags)
}

#[tauri::command]
pub async fn list_property_keys(library: State<'_, LibraryState>) -> Result<Vec<String>, AppError> {
    let rt = lock_library(&library)?;
    service::list_property_keys(&rt.conn)
}

/// 全库标签 + 使用计数（频次降序、名称升序；标签管理页用）。
#[tauri::command]
pub async fn list_tags_with_count(
    library: State<'_, LibraryState>,
) -> Result<Vec<TagUsage>, AppError> {
    let rt = lock_library(&library)?;
    service::list_tags_with_count(&rt.conn)
}

/// 创建未关联笔记的标签。
#[tauri::command]
pub async fn create_tag(library: State<'_, LibraryState>, name: String) -> Result<(), AppError> {
    let rt = lock_library(&library)?;
    service::create_tag(&rt.conn, &name)
}

/// 重命名标签（目标名已存在 → 自动合并）；返回 `{ merged, affectedNotes }`。
#[tauri::command]
pub async fn rename_tag(
    library: State<'_, LibraryState>,
    old: String,
    new: String,
) -> Result<RenameTagOutcome, AppError> {
    let mut rt = lock_library(&library)?;
    service::rename_tag(&mut rt.conn, &old, &new)
}

/// 删除标签（从全部笔记移除，CASCADE）；返回受影响笔记数。
#[tauri::command]
pub async fn delete_tag(library: State<'_, LibraryState>, name: String) -> Result<i64, AppError> {
    let rt = lock_library(&library)?;
    service::delete_tag(&rt.conn, &name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::model as ai_model;
    use crate::notes::model::{CreateNoteInput, ImportNotesInput, SaveInput};
    use crate::storage::db;
    use crate::storage::library::LibraryPaths;

    /// 手工构造一个运行时（与 `LibraryRuntime::init` 等价的测试环境）。
    fn setup(dir: &std::path::Path) -> LibraryRuntime {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        LibraryRuntime {
            conn,
            paths: LibraryPaths::from_root(dir.to_path_buf()),
            default_root: dir.to_path_buf(),
            config_path: dir.join("config.json"),
        }
    }

    #[test]
    fn same_version_external_edit_blocks_stale_save() {
        let dir = tempfile::tempdir().unwrap();
        let mut rt = setup(dir.path());
        std::fs::create_dir_all(&rt.paths.notes_dir).unwrap();
        let detail = service::create_note(&mut rt.conn, &rt.paths.notes_dir, CreateNoteInput {
            kind: NoteKind::Card, title: "example".into(), content: None, tags: vec![], properties:vec![]
        }).unwrap();
        let id = detail.summary.id.clone();
        let token = versioned(&rt,detail,|_| ()).unwrap().revision;
        check_revision(&rt,&id,&token).unwrap();
        std::fs::write(crate::storage::files::note_file_path(&rt.paths.notes_dir,&id),"remote").unwrap();
        assert!(matches!(check_revision(&rt,&id,&token),Err(AppError::VersionConflict { .. })));
    }

    /// UI 写路径挂接：create/save/import/delete 各产生对应 changelog 事件，
    /// 开关关闭后不再产生（记录本身由 memory.rs 单测覆盖，这里验证命令层的
    /// 载荷提取与调用顺序）。
    #[test]
    fn ui_write_path_records_memory_events() {
        let dir = tempfile::tempdir().unwrap();
        let mut rt = setup(dir.path());
        std::fs::create_dir_all(&rt.paths.notes_dir).unwrap();

        // create_note：载荷取自 NoteDetail
        let detail = service::create_note(
            &mut rt.conn,
            &rt.paths.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: "UI 卡片".to_string(),
                content: Some("内容".to_string()),
                tags: vec!["UI".to_string()],
                properties: vec![],
            },
        )
        .unwrap();
        record_created(&rt, &detail);

        // save_note：载荷取自 SaveInput
        service::save_note(
            &mut rt.conn,
            &rt.paths.notes_dir,
            SaveInput {
                id: detail.summary.id.clone(),
                base_version: 1,
                title: "UI 卡片（改）".to_string(),
                kind: NoteKind::Card,
                status: Some(detail.summary.status),
                content: "新内容".to_string(),
                tags: vec!["UI".to_string(), "改".to_string()],
                properties: None,
                change_summary: None,
                bump_version: true,
            },
        )
        .unwrap();
        record_saved(
            &rt,
            &detail.summary.id,
            "UI 卡片（改）",
            NoteKind::Card,
            &["UI".to_string(), "改".to_string()],
        );

        // import_notes：每条导入成功的笔记各记一条（空标题失败隔离）
        let import = service::import_notes(
            &mut rt.conn,
            &rt.paths.notes_dir,
            ImportNotesInput {
                items: vec![
                    CreateNoteInput {
                        kind: NoteKind::Long,
                        title: "导入 A".to_string(),
                        content: None,
                        tags: vec!["导入".to_string()],
                        properties: vec![],
                    },
                    CreateNoteInput {
                        kind: NoteKind::Long,
                        title: "   ".to_string(),
                        content: None,
                        tags: vec![],
                        properties: vec![],
                    },
                ],
            },
        )
        .unwrap();
        assert_eq!(import.imported.len(), 1);
        for summary in &import.imported {
            record_imported(&rt, summary);
        }

        // delete_note：载荷取自删除前快照
        let snapshot =
            service::get_note(&rt.conn, &rt.paths.notes_dir, &detail.summary.id).unwrap();
        service::delete_note(&mut rt.conn, &rt.paths.notes_dir, &detail.summary.id).unwrap();
        record_deleted(&rt, &snapshot);

        let path = memory::changelog_path(&rt.paths.ai_memory_dir);
        let (events, _) = memory::read_events(&path);
        assert_eq!(events.len(), 4);
        assert_eq!(events[0].action, MemoryAction::Created);
        assert_eq!(events[0].title, "UI 卡片");
        assert_eq!(events[0].tags, vec!["UI".to_string()]);
        assert_eq!(events[1].action, MemoryAction::Updated);
        assert_eq!(events[1].title, "UI 卡片（改）");
        assert_eq!(events[1].tags, vec!["UI".to_string(), "改".to_string()]);
        assert_eq!(events[2].action, MemoryAction::Imported);
        assert_eq!(events[2].title, "导入 A");
        assert_eq!(events[2].tags, vec!["导入".to_string()]);
        assert_eq!(events[3].action, MemoryAction::Deleted);
        assert_eq!(events[3].note_id, detail.summary.id);

        // 开关关闭：不再产生事件
        ai_model::set_ai_memory_enabled(&rt.conn, false).unwrap();
        let silent = service::create_note(
            &mut rt.conn,
            &rt.paths.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: "静默".to_string(),
                content: None,
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap();
        record_created(&rt, &silent);
        let (events_after, _) = memory::read_events(&path);
        assert_eq!(events_after.len(), 4);
    }
}
