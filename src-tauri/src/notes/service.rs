//! 笔记业务服务：CRUD + 安全保存协议 + 重启恢复。
//!
//! 保存协议（design.md §5）：
//! 1. 冲突检测（`base_version` != `save_version` → `VersionConflict`，不碰文件）
//! 2. 写临时文件（同目录 `.md.tmp`，flush + fsync）
//! 3. 登记 `pending_file_operations`（独立提交，先持久化意图）
//! 4. 替换正式文件（见 `files::replace_file`）
//! 5. 单事务提交元数据（`commit_metadata_tx`）
//! 6. 清理 pending 记录
//!
//! 步骤 4 及之后失败时有意保留 pending 记录：文件与数据库的落差由重启恢复
//! 按哈希三分支收敛（design.md §6），保证 R4「任一步失败都能收敛到一致」。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Command;
use std::str::FromStr;

use chrono::{SecondsFormat, Utc};
use pulldown_cmark::{Event, Options, Parser, TagEnd};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};

use super::model::{
    CreateNoteInput, ImportNoteFailure, ImportNotesInput, ImportNotesResult, NoteChangelog,
    NoteDetail, NoteGridItem, NoteKind, NoteLinksResult, NoteProperty, NoteRevisionItem,
    NoteStatus, NoteSummary, OutgoingLinkItem, OutgoingResourceLinkItem, RecoveryConflict,
    RecoveryReport, RenameTagOutcome, SaveCommit, SaveInput, SaveResult, TagUsage,
    UpdateRevisionSummaryInput,
};
use crate::error::{AppError, AppResult};
use crate::resources::model::{ResourceCategory, ResourceItem};
use crate::resources::service::parse_tags_json;
use crate::storage::{files, links};

/// 当前时间：UTC ISO-8601（RFC3339、微秒、Z 后缀）。
/// 全库统一 UTC 口径（spec `shared/timestamp.md` 的 UTC 原则；design.md §3）。
pub(crate) fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Micros, true)
}

/// note id 必须为 UUID 形态才允许参与文件路径拼接（`<notes_dir>/<id>.md`）：
/// 显式拒绝 `../`、绝对路径等片段，防止路径穿越（当前库内 id 均由
/// `create_note` 生成，此处是纵深防御，不依赖上游约束）。
fn require_valid_note_id(id: &str) -> AppResult<()> {
    if uuid::Uuid::parse_str(id).is_ok() {
        Ok(())
    } else {
        Err(AppError::InvalidInput(format!(
            "笔记 id 不是合法 UUID: {id}"
        )))
    }
}

/// 标签规范化：去首尾空白、去空项、按出现顺序去重。
fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for tag in tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// 规范化属性类型（仅允许 text / url / date / number / checkbox，其余回退 text）。
fn normalize_property_type(raw: &str) -> &'static str {
    match raw.trim() {
        "url" => "url",
        "date" => "date",
        "number" => "number",
        "checkbox" => "checkbox",
        _ => "text",
    }
}

/// 自定义属性规范化：trim 键/值、丢弃空键、按首次出现顺序去重（重复键取非空值更新）。
pub(crate) fn normalize_properties(props: &[NoteProperty]) -> Vec<NoteProperty> {
    let mut index_by_key: HashMap<String, usize> = HashMap::new();
    let mut out: Vec<NoteProperty> = Vec::new();
    for prop in props {
        let key = prop.key.trim().to_string();
        if key.is_empty() {
            continue;
        }
        let prop_type = normalize_property_type(&prop.prop_type).to_string();
        let value = if prop_type == "checkbox" {
            match prop.value.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" => "true".to_string(),
                _ => "false".to_string(),
            }
        } else {
            prop.value.trim().to_string()
        };
        if let Some(&idx) = index_by_key.get(&key) {
            if !value.is_empty() || prop_type == "checkbox" {
                out[idx].prop_type = prop_type;
                out[idx].value = value;
            }
        } else {
            index_by_key.insert(key.clone(), out.len());
            out.push(NoteProperty {
                key,
                prop_type,
                value,
            });
        }
    }
    out
}

/// 从 `notes.properties_json` 宽松解析属性列表（损坏数据回退空数组）。
pub(crate) fn parse_properties_json(raw: &str) -> Vec<NoteProperty> {
    let parsed: Vec<NoteProperty> = serde_json::from_str(raw).unwrap_or_default();
    normalize_properties(&parsed)
}

/// 规范化并序列化为 JSON 字符串，供写库/同步使用。
pub(crate) fn serialize_properties_json(props: &[NoteProperty]) -> String {
    let normalized = normalize_properties(props);
    serde_json::to_string(&normalized).unwrap_or_else(|_| "[]".to_string())
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/// 新建笔记：先单事务写 DB 行（save_version = 1），再原子写正文文件；
/// 文件写失败则删除 DB 行，保持两边一致。
pub fn create_note(
    conn: &mut Connection,
    notes_dir: &Path,
    input: CreateNoteInput,
) -> AppResult<NoteDetail> {
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::InvalidInput("标题不能为空".to_string()));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_rfc3339();
    let content = input.content.unwrap_or_default();
    let tags = normalize_tags(&input.tags);
    let properties = normalize_properties(&input.properties);
    let properties_json = serialize_properties_json(&properties);
    let initial_links = links::extract_links_by_kind(input.kind == NoteKind::Table, &content);
    let initial_resource_links =
        links::extract_resource_links_by_kind(input.kind == NoteKind::Table, &content);
    let char_count = count_non_whitespace_chars(&content);
    let init_summary = match input.kind {
        NoteKind::Card => "创建卡片".to_string(),
        NoteKind::Long => "创建长笔记".to_string(),
        NoteKind::Table => "创建表格".to_string(),
    };
    let init_detail = build_initial_detail(&title, char_count, &tags);

    std::fs::create_dir_all(notes_dir)?;

    {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at, properties_json) \
             VALUES (?1, ?2, ?3, 'draft', 1, ?4, ?4, ?5)",
            params![id, input.kind.as_str(), title, now, properties_json],
        )?;
        insert_tags(&tx, &id, &tags)?;
        if input.kind == NoteKind::Table {
            let shared_tags = extract_table_tags(&content);
            register_shared_tags(&tx, &shared_tags)?;
        }
        insert_links(&tx, &id, &initial_links)?;
        insert_resource_links(&tx, &id, &initial_resource_links)?;
        insert_revision(
            &tx,
            &id,
            1,
            &init_summary,
            &init_detail,
            &title,
            char_count,
            &now,
        )?;
        tx.commit()?;
    }

    let target = files::note_file_path(notes_dir, &id);
    let tmp = files::tmp_file_path(notes_dir, &id);
    if let Err(err) = write_and_replace(&tmp, &target, &content) {
        let _ = std::fs::remove_file(&tmp);
        let _ = conn.execute("DELETE FROM notes WHERE id = ?1", params![id]);
        return Err(AppError::Io(err));
    }
    sync_changelog_file(conn, notes_dir, &id)?;

    Ok(NoteDetail {
        summary: NoteSummary {
            id,
            kind: input.kind,
            title,
            status: NoteStatus::Draft,
            save_version: 1,
            created_at: now.clone(),
            updated_at: now,
        },
        content,
        tags,
        properties,
    })
}

/// 单次批量导入最大条数上限。
const MAX_IMPORT_BATCH: usize = 500;

/// 批量导入卡片或长笔记：单条失败隔离，返回成功摘要列表与失败明细。
pub fn import_notes(
    conn: &mut Connection,
    notes_dir: &Path,
    input: ImportNotesInput,
) -> AppResult<ImportNotesResult> {
    if input.items.is_empty() {
        return Err(AppError::InvalidInput("导入列表不能为空".to_string()));
    }
    if input.items.len() > MAX_IMPORT_BATCH {
        return Err(AppError::InvalidInput(format!(
            "单次最多批量导入 {MAX_IMPORT_BATCH} 条笔记"
        )));
    }

    let mut imported = Vec::with_capacity(input.items.len());
    let mut failed = Vec::new();
    for (index, item) in input.items.into_iter().enumerate() {
        let title_snapshot = item.title.trim().to_string();
        match create_note(conn, notes_dir, item) {
            Ok(detail) => imported.push(detail.summary),
            Err(err) => failed.push(ImportNoteFailure {
                index,
                title: title_snapshot,
                reason: err.to_string(),
            }),
        }
    }

    Ok(ImportNotesResult { imported, failed })
}

/// 读取单条笔记：元数据 + 正文 + 标签 + 属性；正文文件缺失时按空内容返回。
pub fn get_note(conn: &Connection, notes_dir: &Path, id: &str) -> AppResult<NoteDetail> {
    require_valid_note_id(id)?;
    let summary =
        query_summary(conn, Some(id))?.ok_or_else(|| AppError::NoteNotFound(id.to_string()))?;
    let path = files::note_file_path(notes_dir, id);
    let content = match files::read_file(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(AppError::Io(err)),
    };
    let tags = query_tags(conn, id)?;
    let properties = query_properties(conn, id)?;
    Ok(NoteDetail {
        summary,
        content,
        tags,
        properties,
    })
}

/// 列表：按 `updated_at` 倒序；`kind` 过滤可选。
pub fn list_notes(conn: &Connection, kind: Option<NoteKind>) -> AppResult<Vec<NoteSummary>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, title, status, save_version, created_at, updated_at \
         FROM notes WHERE (?1 IS NULL OR kind = ?1) ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map(params![kind.map(|k| k.as_str())], map_summary_tuple)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(summary_from_tuple(row?)?);
    }
    Ok(out)
}

/// 时间窗内的笔记动态（collect-period 收集用，任务 12-07 §5.2）：
/// `(title, updated_at)` 升序。`updated_at` 为 UTC RFC3339 微秒串，字典序 =
/// 时间序（schema v1 注释约定），故 `BETWEEN` 字符串比较即时间范围过滤；
/// 边界由 `jobs::model::local_window_utc_bounds` 换算（本地自然日 → UTC）。
pub fn list_notes_in_window(
    conn: &Connection,
    start_utc: &str,
    end_utc: &str,
) -> AppResult<Vec<(String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT title, updated_at FROM notes \
         WHERE updated_at BETWEEN ?1 AND ?2 \
         ORDER BY updated_at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![start_utc, end_utc], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// 网格列表：包含纯文本正文摘录、标签与自定义属性列表，按 `updated_at` 倒序。
pub fn list_note_cards(
    conn: &Connection,
    notes_dir: &Path,
    kind: Option<NoteKind>,
) -> AppResult<Vec<NoteGridItem>> {
    let summaries = list_notes(conn, kind)?;
    let mut tags_map = query_all_note_tags(conn)?;
    let mut props_map = query_all_note_properties(conn)?;
    let mut out = Vec::with_capacity(summaries.len());
    for summary in summaries {
        let content = if uuid::Uuid::parse_str(&summary.id).is_ok() {
            let path = files::note_file_path(notes_dir, &summary.id);
            match files::read_file(&path) {
                Ok(text) => text,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
                Err(err) => return Err(AppError::Io(err)),
            }
        } else {
            String::new()
        };
        let excerpt = if summary.kind == NoteKind::Table {
            make_table_excerpt(&content, 140)
        } else {
            make_excerpt(&content, 140)
        };
        let tags = tags_map.remove(&summary.id).unwrap_or_default();
        let properties = props_map.remove(&summary.id).unwrap_or_default();
        out.push(NoteGridItem {
            summary,
            excerpt,
            tags,
            properties,
        });
    }
    Ok(out)
}

/// 删除笔记：删 DB 行（级联清理关联）→ 删正文与临时文件 → 清理其 pending 记录。
///
/// 画布联动（R2）：删除前先快照标题到引用它的画布项（`stale_title`）并将
/// `note_id` 置 NULL——必须在 notes 行删除之前执行，行删除触发外键
/// `ON DELETE SET NULL` 后就再也无法定位需要失效的画布项了。
/// 画布上没有引用项时该调用是幂等空操作。
pub fn delete_note(conn: &mut Connection, notes_dir: &Path, id: &str) -> AppResult<()> {
    require_valid_note_id(id)?;
    let stale_title = match conn.query_row(
        "SELECT title FROM notes WHERE id = ?1",
        params![id],
        |row| row.get::<_, String>(0),
    ) {
        Ok(title) => Some(title),
        Err(rusqlite::Error::QueryReturnedNoRows) => None,
        Err(err) => return Err(err.into()),
    };
    if let Some(title) = stale_title {
        crate::canvas::service::mark_stale(conn, id, &title)?;
    }
    let changed = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
        tx.commit()?;
        changed
    };
    if changed == 0 {
        return Err(AppError::NoteNotFound(id.to_string()));
    }
    let target = files::note_file_path(notes_dir, id);
    if target.exists() {
        std::fs::remove_file(&target)?;
    }
    let tmp = files::tmp_file_path(notes_dir, id);
    if tmp.exists() {
        std::fs::remove_file(&tmp)?;
    }
    let info_file = files::info_file_path(notes_dir, id);
    if info_file.exists() {
        std::fs::remove_file(&info_file)?;
    }
    let info_tmp = files::info_tmp_file_path(notes_dir, id);
    if info_tmp.exists() {
        std::fs::remove_file(&info_tmp)?;
    }
    conn.execute(
        "DELETE FROM pending_file_operations WHERE note_id = ?1",
        params![id],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 保存协议
// ---------------------------------------------------------------------------

/// 保存笔记（六步协议，见模块文档）。返回新版本与保存时间。
pub fn save_note(
    conn: &mut Connection,
    notes_dir: &Path,
    input: SaveInput,
) -> AppResult<SaveResult> {
    let id = input.id.trim().to_string();
    if id.is_empty() {
        return Err(AppError::InvalidInput("笔记 id 不能为空".to_string()));
    }
    require_valid_note_id(&id)?;
    let title = input.title.trim().to_string();
    if title.is_empty() {
        return Err(AppError::InvalidInput("标题不能为空".to_string()));
    }

    // 步骤 1：冲突检测（同时确认笔记存在，读取旧元数据用于版本变更对比）
    let (current_version, old_title, old_kind_raw, old_status_raw): (i64, String, String, String) =
        conn.query_row(
            "SELECT save_version, title, kind, status FROM notes WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => AppError::NoteNotFound(id.clone()),
            other => AppError::from(other),
        })?;
    if current_version != input.base_version {
        return Err(AppError::VersionConflict { current_version });
    }
    let old_kind = parse_kind(&old_kind_raw)?;
    let old_status = parse_status(&old_status_raw)?;
    let status = input.status.unwrap_or(old_status);

    let target = files::note_file_path(notes_dir, &id);
    let tmp = files::tmp_file_path(notes_dir, &id);
    let pending: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pending_file_operations WHERE note_id = ?1)",
        params![id],
        |row| row.get(0),
    )?;
    if pending && tmp.exists() {
        return Err(AppError::Storage(format!(
            "笔记存在待恢复的临时文件，请先复制并处理：{}",
            tmp.display()
        )));
    }
    let old_content = match files::read_file(&target) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(AppError::Io(err)),
    };
    let old_tags = query_tags(conn, &id)?;
    let normalized_tags = normalize_tags(&input.tags);
    let (change_summary, change_detail, char_count) = if input.bump_version {
        build_change_info(
            &old_title,
            old_kind,
            old_status,
            &old_tags,
            &old_content,
            &title,
            input.kind,
            status,
            &normalized_tags,
            &input.content,
            input.change_summary.as_deref(),
        )
    } else {
        (
            String::new(),
            String::new(),
            count_non_whitespace_chars(&input.content),
        )
    };

    let new_hash = files::sha256_hex(input.content.as_bytes());
    let previous_hash = files::file_hash_hex(&target)?.unwrap_or_else(|| files::sha256_hex(&[]));

    let shared_tags = if input.kind == NoteKind::Table {
        extract_table_tags(&input.content)
    } else {
        Vec::new()
    };
    let next_properties = match input.properties.as_deref() {
        Some(props) => normalize_properties(props),
        None => query_properties(conn, &id)?,
    };

    let commit = SaveCommit {
        title,
        kind: input.kind,
        status,
        tags: normalized_tags,
        content_hash: new_hash.clone(),
        links: links::extract_links_by_kind(input.kind == NoteKind::Table, &input.content),
        resource_links: links::extract_resource_links_by_kind(
            input.kind == NoteKind::Table,
            &input.content,
        ),
        change_summary,
        change_detail,
        char_count,
        bump_version: input.bump_version,
        shared_tags,
        properties: next_properties,
    };

    // 步骤 2：写临时文件并 fsync
    files::write_tmp_fsync(&tmp, &input.content)?;

    // 步骤 3：登记待完成记录（独立提交，先持久化意图）
    let pending_id = insert_pending_operation(
        conn,
        &id,
        input.base_version,
        &new_hash,
        &previous_hash,
        &commit,
    )?;

    // 步骤 4-6。失败时保留 pending 记录，交由恢复流程收敛（见模块文档）。
    let new_version = if input.bump_version {
        input.base_version + 1
    } else {
        input.base_version
    };
    match finish_save(
        conn,
        notes_dir,
        &target,
        &tmp,
        &id,
        &commit,
        new_version,
        pending_id,
    ) {
        Ok(saved_at) => Ok(SaveResult {
            id,
            save_version: new_version,
            saved_at,
        }),
        Err(err) => Err(err),
    }
}

/// 保存协议步骤 4-6：替换正式文件 → 单事务提交元数据 → 清理 pending 记录 → （若更替版本则）刷新版本说明文件。
fn finish_save(
    conn: &mut Connection,
    notes_dir: &Path,
    target: &Path,
    tmp: &Path,
    note_id: &str,
    commit: &SaveCommit,
    new_version: i64,
    pending_id: i64,
) -> AppResult<String> {
    // 步骤 4：替换（Windows 覆盖语义见 files::replace_file）
    files::replace_file(tmp, target)?;
    // 步骤 5：单事务提交元数据
    let saved_at = now_rfc3339();
    commit_metadata_tx(conn, note_id, commit, new_version, &saved_at)?;
    // 步骤 6：清理 pending 记录。删除失败不视为保存失败：元数据已提交，
    // 残留记录在下次启动恢复时幂等重放（版本值不变）。
    let _ = conn.execute(
        "DELETE FROM pending_file_operations WHERE id = ?1",
        params![pending_id],
    );
    if commit.bump_version {
        let _ = sync_changelog_file(conn, notes_dir, note_id);
    }
    Ok(saved_at)
}

/// 单事务提交笔记元数据：notes 行（含 save_version=新版本、updated_at）、
/// note_tags 全量替换、note_links 全量替换。
///
/// 保存路径（`finish_save` 步骤 5）与恢复补提交路径（分支一）共用本函数，
/// 保证两条路径产出完全一致（design.md §6；spec transaction-consistency-guide
/// 的「多路径共用单一实现」原则）。
pub(crate) fn commit_metadata_tx(
    conn: &mut Connection,
    note_id: &str,
    commit: &SaveCommit,
    new_version: i64,
    updated_at: &str,
) -> AppResult<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let properties_json = serialize_properties_json(&commit.properties);
    let changed = tx.execute(
        "UPDATE notes SET title = ?1, kind = ?2, status = ?3, save_version = ?4, updated_at = ?5, properties_json = ?6 \
         WHERE id = ?7",
        params![
            commit.title,
            commit.kind.as_str(),
            commit.status.as_str(),
            new_version,
            updated_at,
            properties_json,
            note_id
        ],
    )?;
    if changed == 0 {
        return Err(AppError::NoteNotFound(note_id.to_string()));
    }
    insert_tags(&tx, note_id, &commit.tags)?;
    register_shared_tags(&tx, &commit.shared_tags)?;
    insert_links(&tx, note_id, &commit.links)?;
    insert_resource_links(&tx, note_id, &commit.resource_links)?;
    if commit.bump_version {
        let rev_summary = if commit.change_summary.trim().is_empty() {
            format!("保存版本 v{new_version}")
        } else {
            commit.change_summary.clone()
        };
        insert_revision(
            &tx,
            note_id,
            new_version,
            &rev_summary,
            &commit.change_detail,
            &commit.title,
            commit.char_count,
            updated_at,
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// 登记待完成记录，返回行 id。
pub(crate) fn insert_pending_operation(
    conn: &Connection,
    note_id: &str,
    expected_version: i64,
    new_hash: &str,
    previous_hash: &str,
    commit: &SaveCommit,
) -> AppResult<i64> {
    let meta = serde_json::to_string(commit)
        .map_err(|err| AppError::Storage(format!("序列化待提交元数据失败: {err}")))?;
    conn.execute(
        "INSERT INTO pending_file_operations \
         (note_id, expected_version, new_file_hash, previous_file_hash, pending_metadata_json, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![note_id, expected_version, new_hash, previous_hash, meta, now_rfc3339()],
    )?;
    Ok(conn.last_insert_rowid())
}

// ---------------------------------------------------------------------------
// 启动恢复
// ---------------------------------------------------------------------------

/// 遍历 `pending_file_operations`，按当前正式文件哈希三分支处理（design.md §6）：
///
/// - `h == new_file_hash` → **补提交**：重放元数据事务（版本 = expected+1），删 pending；
/// - `h == previous_file_hash` 且无临时文件 → **回滚**：清理 pending；
/// - 临时文件仍存在 → 保留文件和 pending，报告哈希及路径供人工恢复；
/// - 其他 → **冲突**：保留现状与 pending 记录，写入报告待人工处置。
pub fn recover_pending_operations(
    conn: &mut Connection,
    notes_dir: &Path,
) -> AppResult<RecoveryReport> {
    let mut report = RecoveryReport::default();
    let pendings: Vec<(i64, String, i64, String, String, String)> = {
        let mut stmt = conn.prepare(
            "SELECT id, note_id, expected_version, new_file_hash, previous_file_hash, pending_metadata_json \
             FROM pending_file_operations ORDER BY id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };

    for (pending_id, note_id, expected_version, new_hash, previous_hash, meta_json) in pendings {
        // 防御：pending 记录中的 note_id 同样必须为 UUID 才允许参与路径拼接；
        // 非法则保留记录并写入报告，不中断其余恢复。
        if let Err(err) = require_valid_note_id(&note_id) {
            report.errors.push(format!("跳过非法待完成记录: {err}"));
            continue;
        }
        let target = files::note_file_path(notes_dir, &note_id);
        let actual_hash = files::file_hash_hex(&target)?;
        let tmp = files::tmp_file_path(notes_dir, &note_id);
        let temporary_hash = files::file_hash_hex(&tmp)?;

        let meta: Option<SaveCommit> = match serde_json::from_str(&meta_json) {
            Ok(meta) => Some(meta),
            Err(err) => {
                report
                    .errors
                    .push(format!("笔记 {note_id} 的待提交元数据无法解析: {err}"));
                None
            }
        };

        match (actual_hash.as_deref(), meta) {
            (Some(actual), Some(meta)) if actual == new_hash => {
                // 分支一：文件已是新内容 → 补提交（与保存路径共用 commit_metadata_tx）
                let target_version = if meta.bump_version {
                    expected_version + 1
                } else {
                    expected_version
                };
                match commit_metadata_tx(conn, &note_id, &meta, target_version, &now_rfc3339()) {
                    Ok(()) => {
                        let _ = conn.execute(
                            "DELETE FROM pending_file_operations WHERE id = ?1",
                            params![pending_id],
                        );
                        if meta.bump_version {
                            let _ = sync_changelog_file(conn, notes_dir, &note_id);
                        }
                        report.committed.push(note_id.clone());
                    }
                    Err(AppError::NoteNotFound(_)) => {
                        // 元数据目标笔记已不存在：按回滚处理
                        rollback_pending(notes_dir, conn, pending_id, &note_id, &mut report);
                    }
                    Err(err) => {
                        report
                            .errors
                            .push(format!("笔记 {note_id} 补提交失败: {err}"));
                    }
                }
            }
            (Some(actual), _) if actual == previous_hash && temporary_hash.is_none() => {
                // 分支二：文件仍是旧内容（正式文件未替换）→ 回滚
                rollback_pending(notes_dir, conn, pending_id, &note_id, &mut report);
            }
            (actual, _) => {
                // 分支三：无法判定 → 保留现状与 pending 记录，报告冲突
                report.conflicts.push(RecoveryConflict {
                    note_id: note_id.clone(),
                    expected_new_hash: new_hash.clone(),
                    expected_previous_hash: previous_hash.clone(),
                    actual_hash: actual.unwrap_or_default().to_string(),
                    target_path: target.to_string_lossy().into_owned(),
                    temporary_path: tmp.to_string_lossy().into_owned(),
                    temporary_hash,
                });
            }
        }
    }

    report.ran_at = Some(now_rfc3339());
    Ok(report)
}

/// 回滚一条 pending 记录：删除临时文件与记录本身；失败写入报告 errors。
fn rollback_pending(
    notes_dir: &Path,
    conn: &Connection,
    pending_id: i64,
    note_id: &str,
    report: &mut RecoveryReport,
) {
    let tmp = files::tmp_file_path(notes_dir, note_id);
    if let Err(err) = std::fs::remove_file(&tmp) {
        if err.kind() != std::io::ErrorKind::NotFound {
            report
                .errors
                .push(format!("笔记 {note_id} 回滚时无法删除临时文件: {err}"));
            return;
        }
    }
    if let Err(err) = conn.execute(
        "DELETE FROM pending_file_operations WHERE id = ?1",
        params![pending_id],
    ) {
        report
            .errors
            .push(format!("笔记 {note_id} 回滚时无法清理待完成记录: {err}"));
        return;
    }
    report.rolled_back.push(note_id.to_string());
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

fn write_and_replace(tmp: &Path, target: &Path, content: &str) -> std::io::Result<()> {
    files::write_tmp_fsync(tmp, content)?;
    files::replace_file(tmp, target)
}

/// note_tags 全量替换：先清后插，标签按名 upsert（INSERT OR IGNORE 后 SELECT）。
fn insert_tags(tx: &Transaction, note_id: &str, tags: &[String]) -> AppResult<()> {
    tx.execute("DELETE FROM note_tags WHERE note_id = ?1", params![note_id])?;
    for tag in tags {
        tx.execute(
            "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
            params![tag],
        )?;
        let tag_id: i64 =
            tx.query_row("SELECT id FROM tags WHERE name = ?1", params![tag], |row| {
                row.get(0)
            })?;
        tx.execute(
            "INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?1, ?2)",
            params![note_id, tag_id],
        )?;
    }
    Ok(())
}

/// 仅向全局共享 `tags` 词表登记标签，不挂载到具体笔记的 `note_tags` 关联表。
fn register_shared_tags(tx: &Transaction, tags: &[String]) -> AppResult<()> {
    for tag in tags {
        tx.execute(
            "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
            params![tag],
        )?;
    }
    Ok(())
}

/// 提取表格 `tags` 列中的所有公用标签名（去重、规范化）。
fn extract_table_tags(content: &str) -> Vec<String> {
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(content) else {
        return Vec::new();
    };
    let Some(cols) = doc.get("columns").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let tag_col_ids: HashSet<&str> = cols
        .iter()
        .filter(|c| c.get("type").and_then(|v| v.as_str()) == Some("tags"))
        .filter_map(|c| c.get("id").and_then(|v| v.as_str()))
        .collect();
    if tag_col_ids.is_empty() {
        return Vec::new();
    }
    let Some(rows) = doc.get("rows").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let mut raw_tags = Vec::new();
    for row in rows {
        let Some(cells) = row.get("cells").and_then(|v| v.as_object()) else {
            continue;
        };
        for col_id in &tag_col_ids {
            let Some(val) = cells.get(*col_id) else {
                continue;
            };
            match val {
                serde_json::Value::Array(arr) => {
                    for item in arr {
                        if let Some(s) = item.as_str() {
                            raw_tags.push(s.trim().trim_start_matches('#').to_string());
                        }
                    }
                }
                serde_json::Value::String(s) => {
                    raw_tags.push(s.trim().trim_start_matches('#').to_string());
                }
                _ => {}
            }
        }
    }
    normalize_tags(&raw_tags)
}

/// 查询全库公用标签列表（按使用频次降序、名称升序）。
pub fn list_tags(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT t.name FROM tags t \
         LEFT JOIN note_tags nt ON nt.tag_id = t.id \
         GROUP BY t.id, t.name \
         ORDER BY COUNT(nt.note_id) DESC, t.name ASC",
    )?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut tags = Vec::new();
    for row in rows {
        tags.push(row?);
    }
    Ok(tags)
}

/// 查询全库标签及使用计数（频次降序、名称升序）。
/// 仅统计笔记域（`note_tags`）；未挂任何笔记的孤立标签计 0。
pub fn list_tags_with_count(conn: &Connection) -> AppResult<Vec<TagUsage>> {
    let mut stmt = conn.prepare(
        "SELECT t.name, COUNT(nt.note_id) AS cnt FROM tags t \
         LEFT JOIN note_tags nt ON nt.tag_id = t.id \
         GROUP BY t.id, t.name \
         ORDER BY cnt DESC, t.name ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(TagUsage {
            name: row.get(0)?,
            count: row.get(1)?,
        })
    })?;
    let mut usages = Vec::new();
    for row in rows {
        usages.push(row?);
    }
    Ok(usages)
}

/// 创建尚未关联笔记的标签；名称保持与笔记标签一致的去空白、大小写敏感规则。
pub fn create_tag(conn: &Connection, name: &str) -> AppResult<()> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput("标签名不能为空".to_string()));
    }
    let inserted = conn.execute(
        "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
        params![name],
    )?;
    if inserted == 0 {
        return Err(AppError::InvalidInput(format!("标签已存在: {name}")));
    }
    Ok(())
}

/// 标签行不存在时的统一错误（AppError 现有 NotFound 变体，见 error.rs）。
fn tag_not_found(name: &str) -> AppError {
    AppError::NoteNotFound(format!("标签不存在: {name}"))
}

/// 按名称取标签 id；不存在 → NotFound。
fn require_tag_id(conn: &Connection, name: &str) -> AppResult<i64> {
    conn.query_row(
        "SELECT id FROM tags WHERE name = ?1",
        params![name],
        |row| row.get(0),
    )
    .map_err(|err| match err {
        rusqlite::Error::QueryReturnedNoRows => tag_not_found(name),
        other => other.into(),
    })
}

/// 重命名标签（PRD 12-02 D2/D5）：
/// - 新名 trim 后非空且不与旧名相同，否则 InvalidInput；
/// - 旧标签不存在 → NotFound；
/// - 目标名已存在 → **合并**：`UPDATE OR IGNORE note_tags`（PK 去重，同持两标签的
///   笔记只保留新标签）后删除旧标签行（CASCADE 清残余）；否则仅改名。
///
/// `affected_notes` 恒为原持有旧标签的笔记数（去重前计数），供前端提示。
pub fn rename_tag(conn: &mut Connection, old: &str, new: &str) -> AppResult<RenameTagOutcome> {
    let old = old.trim();
    let new = new.trim();
    if old.is_empty() {
        return Err(AppError::InvalidInput("原标签名不能为空".to_string()));
    }
    if new.is_empty() {
        return Err(AppError::InvalidInput("新标签名不能为空".to_string()));
    }
    if new == old {
        return Err(AppError::InvalidInput(format!(
            "新标签名与原标签名相同: {old}"
        )));
    }

    let old_id = require_tag_id(conn, old)?;
    // note_tags PK 为 (note_id, tag_id)，同一标签下每篇笔记恰一行
    let affected_notes: i64 = conn.query_row(
        "SELECT COUNT(*) FROM note_tags WHERE tag_id = ?1",
        params![old_id],
        |row| row.get(0),
    )?;

    let merged = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing_id: Option<i64> =
            match tx.query_row("SELECT id FROM tags WHERE name = ?1", params![new], |row| {
                row.get(0)
            }) {
                Ok(id) => Some(id),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(err) => return Err(err.into()),
            };
        let merged = existing_id.is_some();
        if let Some(new_id) = existing_id {
            // 合并：已同时持有两标签的行被 OR IGNORE 跳过，其余迁移到新标签
            tx.execute(
                "UPDATE OR IGNORE note_tags SET tag_id = ?1 WHERE tag_id = ?2",
                params![new_id, old_id],
            )?;
            tx.execute("DELETE FROM tags WHERE id = ?1", params![old_id])?;
        } else {
            tx.execute(
                "UPDATE tags SET name = ?1 WHERE id = ?2",
                params![new, old_id],
            )?;
        }
        tx.commit()?;
        merged
    };
    Ok(RenameTagOutcome {
        merged,
        affected_notes,
    })
}

/// 删除标签：等价于从全部笔记移除该标签（`note_tags` 随 CASCADE 清理）。
/// 返回删除前持有该标签的笔记数；标签不存在 → NotFound。
pub fn delete_tag(conn: &Connection, name: &str) -> AppResult<i64> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::InvalidInput("标签名不能为空".to_string()));
    }
    let (tag_id, affected_notes): (i64, i64) = conn
        .query_row(
            "SELECT t.id, COUNT(nt.note_id) FROM tags t \
             LEFT JOIN note_tags nt ON nt.tag_id = t.id \
             WHERE t.name = ?1 GROUP BY t.id",
            params![name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => tag_not_found(name),
            other => other.into(),
        })?;
    conn.execute("DELETE FROM tags WHERE id = ?1", params![tag_id])?;
    Ok(affected_notes)
}

/// note_links 全量替换：先清后插；只接受目标 uuid 已存在于库中的链接
/// （目标删除后的旧链接记录不受 FK 约束，由里程碑2 展示失效链接）。
fn insert_links(tx: &Transaction, note_id: &str, targets: &[String]) -> AppResult<()> {
    tx.execute(
        "DELETE FROM note_links WHERE source_id = ?1",
        params![note_id],
    )?;
    for target in targets {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1)",
            params![target],
            |row| row.get(0),
        )?;
        if exists {
            tx.execute(
                "INSERT OR IGNORE INTO note_links (source_id, target_id) VALUES (?1, ?2)",
                params![note_id, target],
            )?;
        }
    }
    Ok(())
}

/// note_resource_links 全量替换：先清后插；只接受目标 uuid 已存在于 resources 表的链接。
fn insert_resource_links(tx: &Transaction, note_id: &str, targets: &[String]) -> AppResult<()> {
    tx.execute(
        "DELETE FROM note_resource_links WHERE source_id = ?1",
        params![note_id],
    )?;
    for target in targets {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM resources WHERE id = ?1)",
            params![target],
            |row| row.get(0),
        )?;
        if exists {
            tx.execute(
                "INSERT OR IGNORE INTO note_resource_links (source_id, resource_id) VALUES (?1, ?2)",
                params![note_id, target],
            )?;
        }
    }
    Ok(())
}

type SummaryTuple = (String, String, String, String, i64, String, String);

fn map_summary_tuple(row: &rusqlite::Row<'_>) -> rusqlite::Result<SummaryTuple> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
    ))
}

fn summary_from_tuple(tuple: SummaryTuple) -> AppResult<NoteSummary> {
    let (id, kind, title, status, save_version, created_at, updated_at) = tuple;
    Ok(NoteSummary {
        id,
        kind: parse_kind(&kind)?,
        title,
        status: parse_status(&status)?,
        save_version,
        created_at,
        updated_at,
    })
}

fn parse_kind(value: &str) -> AppResult<NoteKind> {
    NoteKind::from_str(value)
        .map_err(|err| AppError::Storage(format!("数据库中的笔记类型非法: {err}")))
}

fn parse_status(value: &str) -> AppResult<NoteStatus> {
    NoteStatus::from_str(value)
        .map_err(|err| AppError::Storage(format!("数据库中的状态非法: {err}")))
}

fn query_summary(conn: &Connection, id: Option<&str>) -> AppResult<Option<NoteSummary>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, title, status, save_version, created_at, updated_at \
         FROM notes WHERE (?1 IS NULL OR id = ?1) LIMIT 1",
    )?;
    let mut rows = stmt.query_map(params![id], map_summary_tuple)?;
    match rows.next() {
        Some(row) => Ok(Some(summary_from_tuple(row?)?)),
        None => Ok(None),
    }
}

fn query_tags(conn: &Connection, note_id: &str) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
         WHERE nt.note_id = ?1 ORDER BY t.name",
    )?;
    let rows = stmt.query_map(params![note_id], |row| row.get::<_, String>(0))?;
    let mut tags = Vec::new();
    for row in rows {
        tags.push(row?);
    }
    Ok(tags)
}

pub(crate) fn query_all_note_tags(conn: &Connection) -> AppResult<HashMap<String, Vec<String>>> {
    let mut stmt = conn.prepare(
        "SELECT nt.note_id, t.name FROM note_tags nt \
         JOIN tags t ON nt.tag_id = t.id ORDER BY t.name",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (note_id, tag) = row?;
        map.entry(note_id).or_default().push(tag);
    }
    Ok(map)
}

fn query_properties(conn: &Connection, note_id: &str) -> AppResult<Vec<NoteProperty>> {
    let raw: String = conn.query_row(
        "SELECT properties_json FROM notes WHERE id = ?1",
        params![note_id],
        |row| row.get(0),
    )?;
    Ok(parse_properties_json(&raw))
}

pub(crate) fn query_all_note_properties(
    conn: &Connection,
) -> AppResult<HashMap<String, Vec<NoteProperty>>> {
    let mut stmt = conn.prepare("SELECT id, properties_json FROM notes")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut map: HashMap<String, Vec<NoteProperty>> = HashMap::new();
    for row in rows {
        let (note_id, raw) = row?;
        map.insert(note_id, parse_properties_json(&raw));
    }
    Ok(map)
}

/// 查询全库笔记已使用的自定义属性键（按使用频次降序、键名升序），供属性编辑器自动补全。
pub fn list_property_keys(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT properties_json FROM notes")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut counts: HashMap<String, usize> = HashMap::new();
    for row in rows {
        let props = parse_properties_json(&row?);
        for prop in props {
            *counts.entry(prop.key).or_insert(0) += 1;
        }
    }
    let mut items: Vec<(String, usize)> = counts.into_iter().collect();
    items.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Ok(items.into_iter().map(|(k, _)| k).collect())
}

/// 用 pulldown-cmark 提取纯文本摘录，折叠空白并按字符截断。
pub(crate) fn make_excerpt(content: &str, max_chars: usize) -> String {
    if content.trim().is_empty() || max_chars == 0 {
        return String::new();
    }
    let parser = Parser::new_ext(
        content,
        Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS,
    );
    let mut raw = String::new();
    for event in parser {
        match event {
            Event::Text(text) | Event::Code(text) => {
                raw.push_str(&text);
            }
            Event::SoftBreak | Event::HardBreak => {
                raw.push(' ');
            }
            Event::End(
                TagEnd::Paragraph
                | TagEnd::Heading(_)
                | TagEnd::BlockQuote(_)
                | TagEnd::CodeBlock
                | TagEnd::Item
                | TagEnd::TableCell,
            ) => {
                raw.push(' ');
            }
            _ => {}
        }
    }

    let mut normalized = String::new();
    let mut prev_space = true;
    let mut count = 0;
    let mut truncated = false;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                if count >= max_chars {
                    truncated = true;
                    break;
                }
                normalized.push(' ');
                count += 1;
                prev_space = true;
            }
        } else {
            if count >= max_chars {
                truncated = true;
                break;
            }
            normalized.push(ch);
            count += 1;
            prev_space = false;
        }
    }

    let trimmed = normalized.trim_end().to_string();
    if truncated {
        format!("{trimmed}…")
    } else {
        trimmed
    }
}

/// 解析结构化表格 JSON，统计列数、行数并生成可读摘录。
fn parse_table_summary_parts(content: &str) -> Option<(usize, usize, Vec<String>, Vec<String>)> {
    let doc = serde_json::from_str::<serde_json::Value>(content).ok()?;
    let cols = doc.get("columns").and_then(|v| v.as_array())?;
    let rows = doc.get("rows").and_then(|v| v.as_array())?;

    let col_names: Vec<String> = cols
        .iter()
        .filter_map(|c| c.get("name").and_then(|n| n.as_str()).map(str::trim))
        .filter(|s| !s.is_empty())
        .take(4)
        .map(ToString::to_string)
        .collect();

    let mut cell_samples = Vec::new();
    for row in rows.iter().take(3) {
        let Some(cells) = row.get("cells").and_then(|v| v.as_object()) else {
            continue;
        };
        for col in cols {
            let col_type = col.get("type").and_then(|v| v.as_str()).unwrap_or("text");
            if col_type == "relation" || col_type == "checkbox" {
                continue;
            }
            let Some(col_id) = col.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let Some(val) = cells.get(col_id) else {
                continue;
            };
            let sample = match val {
                serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
                serde_json::Value::Number(n) => Some(n.to_string()),
                serde_json::Value::Array(arr) if col_type == "tags" => {
                    let tags: Vec<String> = arr
                        .iter()
                        .filter_map(|item| item.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|s| format!("#{s}"))
                        .collect();
                    if tags.is_empty() {
                        None
                    } else {
                        Some(tags.join(" "))
                    }
                }
                _ => None,
            };
            if let Some(text) = sample {
                cell_samples.push(text);
                if cell_samples.len() >= 4 {
                    break;
                }
            }
        }
        if cell_samples.len() >= 4 {
            break;
        }
    }

    Some((cols.len(), rows.len(), col_names, cell_samples))
}

pub(crate) fn make_table_excerpt(content: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let Some((col_count, row_count, col_names, samples)) = parse_table_summary_parts(content)
    else {
        return "空白表格".to_string();
    };
    let mut text = format!("{col_count} 列 · {row_count} 行");
    if !col_names.is_empty() {
        text.push_str(" · ");
        text.push_str(&col_names.join(" / "));
    }
    if !samples.is_empty() {
        text.push_str(" — ");
        text.push_str(&samples.join(" · "));
    }
    let total_chars = text.chars().count();
    if total_chars > max_chars {
        let truncated: String = text.chars().take(max_chars).collect();
        format!("{truncated}…")
    } else {
        text
    }
}

// ---------------------------------------------------------------------------
// 正反链查询与伴生版本说明文件（`.info.md`）
// ---------------------------------------------------------------------------

/// 查询单条笔记的正向链接（含已失效目标）与反向链接列表。
pub fn list_note_links(conn: &Connection, id: &str) -> AppResult<NoteLinksResult> {
    require_valid_note_id(id)?;
    let _ = query_summary(conn, Some(id))?.ok_or_else(|| AppError::NoteNotFound(id.to_string()))?;

    let outgoing = {
        let mut stmt = conn.prepare(
            "SELECT nl.target_id, n.id, n.kind, n.title, n.status, n.save_version, n.created_at, n.updated_at \
             FROM note_links nl \
             LEFT JOIN notes n ON n.id = nl.target_id \
             WHERE nl.source_id = ?1 \
             ORDER BY COALESCE(n.updated_at, '') DESC, nl.target_id ASC",
        )?;
        let rows = stmt.query_map(params![id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
            ))
        })?;
        let mut list = Vec::new();
        for row in rows {
            let (target_id, nid, kind, title, status, save_version, created_at, updated_at) = row?;
            let note = match (
                nid,
                kind,
                title,
                status,
                save_version,
                created_at,
                updated_at,
            ) {
                (
                    Some(nid),
                    Some(kind),
                    Some(title),
                    Some(status),
                    Some(save_version),
                    Some(created_at),
                    Some(updated_at),
                ) => Some(summary_from_tuple((
                    nid,
                    kind,
                    title,
                    status,
                    save_version,
                    created_at,
                    updated_at,
                ))?),
                _ => None,
            };
            let is_broken = note.is_none();
            list.push(OutgoingLinkItem {
                target_id,
                note,
                is_broken,
            });
        }
        list
    };

    let outgoing_resources = {
        let mut stmt = conn.prepare(
            "SELECT nrl.resource_id, r.id, r.name, r.extension, r.mime_type, r.size_bytes, r.sha256, \
             r.category, r.description, r.tags_json, r.created_at, r.updated_at, r.url \
             FROM note_resource_links nrl \
             LEFT JOIN resources r ON r.id = nrl.resource_id \
             WHERE nrl.source_id = ?1 \
             ORDER BY COALESCE(r.updated_at, '') DESC, nrl.resource_id ASC",
        )?;
        let rows = stmt.query_map(params![id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, Option<String>>(6)?,
                row.get::<_, Option<String>>(7)?,
                row.get::<_, Option<String>>(8)?,
                row.get::<_, Option<String>>(9)?,
                row.get::<_, Option<String>>(10)?,
                row.get::<_, Option<String>>(11)?,
                row.get::<_, Option<String>>(12)?,
            ))
        })?;
        let mut list = Vec::new();
        for row in rows {
            let (
                resource_id,
                rid,
                name,
                extension,
                mime_type,
                size_bytes,
                sha256,
                category_raw,
                description,
                tags_raw,
                created_at,
                updated_at,
                url,
            ) = row?;
            let resource = match (
                rid,
                name,
                extension,
                mime_type,
                size_bytes,
                sha256,
                category_raw,
                description,
                tags_raw,
                created_at,
                updated_at,
                url,
            ) {
                (
                    Some(rid),
                    Some(name),
                    Some(extension),
                    Some(mime_type),
                    Some(size_bytes),
                    Some(sha256),
                    Some(category_raw),
                    Some(description),
                    Some(tags_raw),
                    Some(created_at),
                    Some(updated_at),
                    Some(url),
                ) => {
                    let category = ResourceCategory::from_str(&category_raw).map_err(|err| {
                        AppError::Storage(format!("数据库中的资料分类非法: {err}"))
                    })?;
                    Some(ResourceItem {
                        id: rid,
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
                        source_path: None,
                        url,
                    })
                }
                _ => None,
            };
            let is_broken = resource.is_none();
            list.push(OutgoingResourceLinkItem {
                resource_id,
                resource,
                is_broken,
            });
        }
        list
    };

    let backlinks = {
        let mut stmt = conn.prepare(
            "SELECT n.id, n.kind, n.title, n.status, n.save_version, n.created_at, n.updated_at \
             FROM note_links nl \
             JOIN notes n ON n.id = nl.source_id \
             WHERE nl.target_id = ?1 \
             ORDER BY n.updated_at DESC",
        )?;
        let rows = stmt.query_map(params![id], map_summary_tuple)?;
        let mut list = Vec::new();
        for row in rows {
            list.push(summary_from_tuple(row?)?);
        }
        list
    };

    Ok(NoteLinksResult {
        outgoing,
        outgoing_resources,
        backlinks,
    })
}

/// 获取笔记的伴生版本说明文件与修改记录列表（旧笔记缺失记录时自动补初始化并落盘）。
pub fn get_note_changelog(
    conn: &mut Connection,
    notes_dir: &Path,
    id: &str,
) -> AppResult<NoteChangelog> {
    require_valid_note_id(id)?;
    let summary =
        query_summary(conn, Some(id))?.ok_or_else(|| AppError::NoteNotFound(id.to_string()))?;

    let mut revisions = query_revisions(conn, id)?;
    if revisions.is_empty() {
        let content_path = files::note_file_path(notes_dir, id);
        let content = match files::read_file(&content_path) {
            Ok(text) => text,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(err) => return Err(AppError::Io(err)),
        };
        let tags = query_tags(conn, id)?;
        let char_count = count_non_whitespace_chars(&content);
        let detail = build_initial_detail(&summary.title, char_count, &tags);
        {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            insert_revision(
                &tx,
                id,
                summary.save_version,
                "基线版本说明",
                &detail,
                &summary.title,
                char_count,
                &summary.updated_at,
            )?;
            tx.commit()?;
        }
        revisions = query_revisions(conn, id)?;
    }

    let info_path = files::info_file_path(notes_dir, id);
    let markdown = if !info_path.exists() {
        sync_changelog_file(conn, notes_dir, id)?
    } else {
        match files::read_file(&info_path) {
            Ok(text) => text,
            Err(_) => sync_changelog_file(conn, notes_dir, id)?,
        }
    };

    Ok(NoteChangelog {
        note_id: id.to_string(),
        file_name: format!("{id}.info.md"),
        file_path: info_path.to_string_lossy().into_owned(),
        markdown,
        revisions,
    })
}

/// 修改某条历史版本的主要说明文案并同步重写 `<uuid>.info.md`。
pub fn update_revision_summary(
    conn: &mut Connection,
    notes_dir: &Path,
    input: UpdateRevisionSummaryInput,
) -> AppResult<NoteChangelog> {
    require_valid_note_id(&input.note_id)?;
    let summary = input.summary.trim().to_string();
    if summary.is_empty() {
        return Err(AppError::InvalidInput("修改说明不能为空".to_string()));
    }

    let changed = {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE note_revisions SET summary = ?1 WHERE note_id = ?2 AND version = ?3",
            params![summary, input.note_id, input.version],
        )?;
        tx.commit()?;
        changed
    };
    if changed == 0 {
        return Err(AppError::NoteNotFound(format!(
            "{}@v{}",
            input.note_id, input.version
        )));
    }

    sync_changelog_file(conn, notes_dir, &input.note_id)?;
    get_note_changelog(conn, notes_dir, &input.note_id)
}

/// 用系统默认程序打开笔记的版本说明文件。
pub fn open_note_changelog(conn: &mut Connection, notes_dir: &Path, id: &str) -> AppResult<()> {
    let changelog = get_note_changelog(conn, notes_dir, id)?;
    let path = Path::new(&changelog.file_path);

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

/// 在系统文件管理器中定位笔记的版本说明文件。
pub fn reveal_note_changelog(conn: &mut Connection, notes_dir: &Path, id: &str) -> AppResult<()> {
    let changelog = get_note_changelog(conn, notes_dir, id)?;
    let path = Path::new(&changelog.file_path);

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(format!("/select,{}", path.display()))
            .spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg("-R").arg(path).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = path.parent().unwrap_or(notes_dir);
        Command::new("xdg-open").arg(parent).spawn()?;
    }
    Ok(())
}

fn count_non_whitespace_chars(content: &str) -> i64 {
    content.chars().filter(|c| !c.is_whitespace()).count() as i64
}

fn kind_display(kind: NoteKind) -> &'static str {
    match kind {
        NoteKind::Card => "卡片",
        NoteKind::Long => "长笔记",
        NoteKind::Table => "表格",
    }
}

fn status_display(status: NoteStatus) -> &'static str {
    match status {
        NoteStatus::Draft => "草稿",
        NoteStatus::Archived => "已归档",
    }
}

fn build_initial_detail(title: &str, char_count: i64, tags: &[String]) -> String {
    let mut parts = vec![
        format!("初始标题「{title}」"),
        format!("正文 {char_count} 字"),
    ];
    if !tags.is_empty() {
        parts.push(format!("标签：{}", tags.join("、")));
    }
    parts.join("；")
}

fn first_changed_line_excerpt(old_content: &str, new_content: &str) -> Option<String> {
    let old_lines: HashSet<&str> = old_content
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    for line in new_content.lines() {
        let trimmed = line.trim();
        if !trimmed.is_empty() && !old_lines.contains(trimmed) {
            let excerpt: String = trimmed.chars().take(36).collect();
            let suffix = if trimmed.chars().count() > 36 {
                "…"
            } else {
                ""
            };
            return Some(format!("{excerpt}{suffix}"));
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn build_change_info(
    old_title: &str,
    old_kind: NoteKind,
    old_status: NoteStatus,
    old_tags: &[String],
    old_content: &str,
    new_title: &str,
    new_kind: NoteKind,
    new_status: NoteStatus,
    new_tags: &[String],
    new_content: &str,
    custom_summary: Option<&str>,
) -> (String, String, i64) {
    let mut summary_parts: Vec<String> = Vec::new();
    let mut detail_parts: Vec<String> = Vec::new();

    if old_title != new_title {
        summary_parts.push("修改标题".to_string());
        detail_parts.push(format!("标题由「{old_title}」改为「{new_title}」"));
    }
    if old_kind != new_kind {
        let label = format!("转为{}", kind_display(new_kind));
        summary_parts.push(label.clone());
        detail_parts.push(label);
    }
    if old_status != new_status {
        let label = format!("状态变为{}", status_display(new_status));
        summary_parts.push(label.clone());
        detail_parts.push(label);
    }

    let old_tag_set: HashSet<&str> = old_tags.iter().map(String::as_str).collect();
    let new_tag_set: HashSet<&str> = new_tags.iter().map(String::as_str).collect();
    let added_tags: Vec<&str> = new_tags
        .iter()
        .map(String::as_str)
        .filter(|t| !old_tag_set.contains(t))
        .collect();
    let removed_tags: Vec<&str> = old_tags
        .iter()
        .map(String::as_str)
        .filter(|t| !new_tag_set.contains(t))
        .collect();
    if !added_tags.is_empty() || !removed_tags.is_empty() {
        summary_parts.push("更新标签".to_string());
        if !added_tags.is_empty() {
            detail_parts.push(format!("新增标签：{}", added_tags.join("、")));
        }
        if !removed_tags.is_empty() {
            detail_parts.push(format!("移除标签：{}", removed_tags.join("、")));
        }
    }

    let old_chars = count_non_whitespace_chars(old_content);
    let new_chars = count_non_whitespace_chars(new_content);
    if old_content != new_content {
        if new_kind == NoteKind::Table {
            if let Some((cols, rows, _, _)) = parse_table_summary_parts(new_content) {
                let label = format!("更新表格（{cols} 列 · {rows} 行）");
                summary_parts.push(label.clone());
                detail_parts.push(label);
            } else {
                summary_parts.push("更新表格内容".to_string());
                detail_parts.push("更新表格内容".to_string());
            }
        } else {
            let diff = new_chars - old_chars;
            if diff > 0 {
                summary_parts.push(format!("补充正文 +{diff} 字"));
                detail_parts.push(format!("正文新增 {diff} 字（共 {new_chars} 字）"));
            } else if diff < 0 {
                let removed = -diff;
                summary_parts.push(format!("精简正文 -{removed} 字"));
                detail_parts.push(format!("正文精简 {removed} 字（共 {new_chars} 字）"));
            } else {
                summary_parts.push("调整正文排版".to_string());
                detail_parts.push(format!("调整正文内容（共 {new_chars} 字）"));
            }
            if let Some(excerpt) = first_changed_line_excerpt(old_content, new_content) {
                detail_parts.push(format!("主要新增：「{excerpt}」"));
            }
        }
    }

    if detail_parts.is_empty() {
        detail_parts.push(format!("确认保存当前内容（共 {new_chars} 字）"));
    }

    let auto_summary = if summary_parts.is_empty() {
        "保存当前版本".to_string()
    } else {
        summary_parts.join("，")
    };
    let final_summary = custom_summary
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or(auto_summary);

    (final_summary, detail_parts.join("；"), new_chars)
}

#[allow(clippy::too_many_arguments)]
fn insert_revision(
    tx: &Transaction,
    note_id: &str,
    version: i64,
    summary: &str,
    detail: &str,
    title_snapshot: &str,
    char_count: i64,
    created_at: &str,
) -> AppResult<()> {
    tx.execute(
        "INSERT INTO note_revisions \
         (note_id, version, summary, detail, title_snapshot, char_count, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT(note_id, version) DO UPDATE SET \
           summary = excluded.summary, \
           detail = excluded.detail, \
           title_snapshot = excluded.title_snapshot, \
           char_count = excluded.char_count, \
           created_at = excluded.created_at",
        params![
            note_id,
            version,
            summary,
            detail,
            title_snapshot,
            char_count,
            created_at
        ],
    )?;
    Ok(())
}

fn query_revisions(conn: &Connection, note_id: &str) -> AppResult<Vec<NoteRevisionItem>> {
    let mut stmt = conn.prepare(
        "SELECT version, summary, detail, title_snapshot, char_count, created_at \
         FROM note_revisions WHERE note_id = ?1 ORDER BY version DESC",
    )?;
    let rows = stmt.query_map(params![note_id], |row| {
        Ok(NoteRevisionItem {
            version: row.get(0)?,
            summary: row.get(1)?,
            detail: row.get(2)?,
            title_snapshot: row.get(3)?,
            char_count: row.get(4)?,
            created_at: row.get(5)?,
        })
    })?;
    let mut list = Vec::new();
    for row in rows {
        list.push(row?);
    }
    Ok(list)
}

fn render_changelog_markdown(summary: &NoteSummary, revisions: &[NoteRevisionItem]) -> String {
    let mut out = format!(
        "# 版本说明：{}\n\n\
         - 笔记 ID：`{}`\n\
         - 当前类型：{}\n\
         - 当前状态：{}\n\
         - 当前版本：v{}\n\
         - 创建时间：{}\n\
         - 最后更新：{}\n\n\
         ## 修改记录\n",
        summary.title,
        summary.id,
        kind_display(summary.kind),
        status_display(summary.status),
        summary.save_version,
        summary.created_at,
        summary.updated_at,
    );

    if revisions.is_empty() {
        out.push_str("\n暂无修改记录。\n");
        return out;
    }

    for rev in revisions {
        out.push_str(&format!(
            "\n### v{} · {}\n\
             - **主要内容**：{}\n\
             - **变更详情**：{}\n\
             - **当时标题**：{}\n\
             - **正文字数**：{} 字\n",
            rev.version,
            rev.created_at,
            rev.summary,
            if rev.detail.is_empty() {
                "无额外明细"
            } else {
                &rev.detail
            },
            rev.title_snapshot,
            rev.char_count,
        ));
    }
    out
}

/// 将笔记的 `note_revisions` 同步写入伴生文件 `notes/<uuid>.info.md`。
fn sync_changelog_file(conn: &Connection, notes_dir: &Path, note_id: &str) -> AppResult<String> {
    require_valid_note_id(note_id)?;
    let summary = query_summary(conn, Some(note_id))?
        .ok_or_else(|| AppError::NoteNotFound(note_id.to_string()))?;
    let revisions = query_revisions(conn, note_id)?;
    let markdown = render_changelog_markdown(&summary, &revisions);

    std::fs::create_dir_all(notes_dir)?;
    let target = files::info_file_path(notes_dir, note_id);
    let tmp = files::info_tmp_file_path(notes_dir, note_id);
    write_and_replace(&tmp, &target, &markdown)?;
    Ok(markdown)
}

// ---------------------------------------------------------------------------
// 测试（design.md §9 的 5 组用例）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;
    use std::path::PathBuf;

    const TARGET_A: &str = "0f0e0d0c-0b0a-4938-8273-6f6e65000001";
    const TARGET_B: &str = "0f0e0d0c-0b0a-4938-8273-6f6e65000002";

    struct TestEnv {
        _dir: tempfile::TempDir,
        conn: Connection,
        notes_dir: PathBuf,
    }

    fn setup() -> TestEnv {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_connection(&dir.path().join("qynote.db")).unwrap();
        db::run_migrations(&conn).unwrap();
        let notes_dir = dir.path().join("notes");
        std::fs::create_dir_all(&notes_dir).unwrap();
        TestEnv {
            _dir: dir,
            conn,
            notes_dir,
        }
    }

    fn create_card(env: &mut TestEnv, title: &str, content: &str) -> NoteDetail {
        service_create_card(env, title, content, &[])
    }

    fn service_create_card(
        env: &mut TestEnv,
        title: &str,
        content: &str,
        tags: &[&str],
    ) -> NoteDetail {
        create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: title.to_string(),
                content: Some(content.to_string()),
                tags: tags.iter().map(|t| t.to_string()).collect(),
                properties: vec![],
            },
        )
        .unwrap()
    }

    fn save_input(note: &NoteDetail, content: &str) -> SaveInput {
        SaveInput {
            id: note.summary.id.clone(),
            base_version: note.summary.save_version,
            title: note.summary.title.clone(),
            kind: note.summary.kind,
            status: Some(note.summary.status),
            content: content.to_string(),
            tags: note.tags.clone(),
            properties: Some(note.properties.clone()),
            change_summary: None,
            bump_version: true,
        }
    }

    fn db_links(env: &TestEnv, note_id: &str) -> Vec<String> {
        let mut stmt = env
            .conn
            .prepare("SELECT target_id FROM note_links WHERE source_id = ?1 ORDER BY target_id")
            .unwrap();
        let rows = stmt
            .query_map(params![note_id], |row| row.get::<_, String>(0))
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    fn db_tags(env: &TestEnv, note_id: &str) -> Vec<String> {
        let mut stmt = env
            .conn
            .prepare(
                "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
                 WHERE nt.note_id = ?1 ORDER BY t.name",
            )
            .unwrap();
        let rows = stmt
            .query_map(params![note_id], |row| row.get::<_, String>(0))
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    fn db_row(env: &TestEnv, note_id: &str) -> (String, String, i64) {
        env.conn
            .query_row(
                "SELECT title, kind, save_version FROM notes WHERE id = ?1",
                params![note_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap()
    }

    fn pending_count(env: &TestEnv) -> i64 {
        env.conn
            .query_row("SELECT COUNT(*) FROM pending_file_operations", [], |r| {
                r.get(0)
            })
            .unwrap()
    }

    // 1. 保存协议正常路径：文件内容、版本递增、links/tags 写入
    #[test]
    fn save_note_normal_path_updates_file_version_links_tags() {
        let mut env = setup();
        let other = create_card(&mut env, "被链接的笔记", "");
        let note = create_card(&mut env, "初稿", "第一版正文");

        let content = format!("# 新正文\n\n[引](./{}.md) 第一段\n", other.summary.id);
        let mut input = save_input(&note, &content);
        input.tags = vec!["rust".to_string(), " 笔记 ".to_string(), "rust".to_string()];
        let result = save_note(&mut env.conn, &env.notes_dir, input).unwrap();

        assert_eq!(result.id, note.summary.id);
        assert_eq!(result.save_version, 2);
        assert!(!result.saved_at.is_empty());

        // 文件内容落盘
        let file = files::note_file_path(&env.notes_dir, &note.summary.id);
        assert_eq!(files::read_file(&file).unwrap(), content);

        // DB：版本递增、标签规范化、链接指向存在的目标
        assert_eq!(
            db_row(&env, &note.summary.id),
            ("初稿".to_string(), "card".to_string(), 2)
        );
        assert_eq!(
            db_tags(&env, &note.summary.id),
            vec!["rust".to_string(), "笔记".to_string()]
        );
        assert_eq!(
            db_links(&env, &note.summary.id),
            vec![other.summary.id.clone()]
        );
        assert_eq!(pending_count(&env), 0);

        // 无残留临时文件
        assert!(!files::tmp_file_path(&env.notes_dir, &note.summary.id).exists());
    }

    // 2. 版本冲突：过期 base_version 被拒，文件与 DB 均未改变
    #[test]
    fn save_note_rejects_stale_version_without_touching_file_or_db() {
        let mut env = setup();
        let note = create_card(&mut env, "原始标题", "原始内容");

        // 先正常保存一次到 v2
        let v2 = save_input(&note, "第二版内容");
        save_note(&mut env.conn, &env.notes_dir, v2).unwrap();

        // 用过期的 base_version=1 再保存 → 冲突
        let stale = SaveInput {
            id: note.summary.id.clone(),
            base_version: 1,
            title: "冲突写入".to_string(),
            kind: NoteKind::Card,
            status: Some(NoteStatus::Draft),
            content: "冲突内容".to_string(),
            tags: vec![],
            properties: None,
            change_summary: None,
            bump_version: true,
        };
        let err = save_note(&mut env.conn, &env.notes_dir, stale).unwrap_err();
        match err {
            AppError::VersionConflict { current_version } => assert_eq!(current_version, 2),
            other => panic!("期望 VersionConflict，实际: {other:?}"),
        }

        // 文件与 DB 均未改变
        let file = files::note_file_path(&env.notes_dir, &note.summary.id);
        assert_eq!(files::read_file(&file).unwrap(), "第二版内容");
        assert_eq!(
            db_row(&env, &note.summary.id),
            ("原始标题".to_string(), "card".to_string(), 2)
        );
        assert_eq!(pending_count(&env), 0);
    }

    // 附加：Windows 覆盖路径——对已存在正式文件再次保存
    #[test]
    fn save_note_replaces_existing_file_repeatedly() {
        let mut env = setup();
        let created = create_card(&mut env, "t", "v1");

        // 第一次保存：v1 → v2
        save_note(&mut env.conn, &env.notes_dir, save_input(&created, "v2")).unwrap();
        // 重新读取最新版本后再保存：v2 → v3（第二次覆盖已有正式文件）
        let latest = get_note(&env.conn, &env.notes_dir, &created.summary.id).unwrap();
        assert_eq!(latest.summary.save_version, 2);
        save_note(&mut env.conn, &env.notes_dir, save_input(&latest, "v3")).unwrap();

        let file = files::note_file_path(&env.notes_dir, &created.summary.id);
        assert_eq!(files::read_file(&file).unwrap(), "v3");
        assert_eq!(db_row(&env, &created.summary.id).2, 3);
        assert!(!files::tmp_file_path(&env.notes_dir, &created.summary.id).exists());
    }

    // 4. 链接提取：增删链接后 note_links 集合同步；只保留库内存在的目标
    #[test]
    fn save_note_link_set_follows_content_changes() {
        let mut env = setup();
        let target_a = create_card(&mut env, "目标A", "");
        let target_b = create_card(&mut env, "目标B", "");
        let note = create_card(&mut env, "源笔记", "");

        // 增加：A 存在、B 存在、不存在 uuid、外部链接、重复 A
        let with_links = format!(
            "[a](./{}.md) [b](./{}.md) [ghost](./{}.md) [web](https://example.com) [a2](./{}.md)",
            target_a.summary.id, target_b.summary.id, TARGET_A, target_a.summary.id
        );
        save_note(
            &mut env.conn,
            &env.notes_dir,
            save_input(&note, &with_links),
        )
        .unwrap();
        let mut expected = vec![target_a.summary.id.clone(), target_b.summary.id.clone()];
        expected.sort();
        assert_eq!(db_links(&env, &note.summary.id), expected);

        // 删除：去掉全部链接 → 集合清空（重新读取最新版本后再保存）
        let latest = get_note(&env.conn, &env.notes_dir, &note.summary.id).unwrap();
        save_note(
            &mut env.conn,
            &env.notes_dir,
            save_input(&latest, "没有链接了"),
        )
        .unwrap();
        assert!(db_links(&env, &note.summary.id).is_empty());
    }

    // 3. 恢复三分支之一：文件已替换、事务未提交 → 重启补提交且版本正确
    #[test]
    fn recover_branch_new_hash_commits_metadata() {
        let mut env = setup();
        let note = create_card(&mut env, "旧标题", "旧内容");

        // 构造中间态：文件已替换为新内容，事务未提交（模拟替换后进程中断）
        let new_content = format!("# 新内容\n\n[链](./{}.md)\n", TARGET_B);
        let file = files::note_file_path(&env.notes_dir, &note.summary.id);
        files::write_tmp_fsync(
            &files::tmp_file_path(&env.notes_dir, &note.summary.id),
            &new_content,
        )
        .unwrap();
        files::replace_file(
            &files::tmp_file_path(&env.notes_dir, &note.summary.id),
            &file,
        )
        .unwrap();
        let commit = SaveCommit {
            title: "新标题".to_string(),
            kind: NoteKind::Long,
            status: NoteStatus::Draft,
            tags: vec!["恢复".to_string()],
            content_hash: files::sha256_hex(new_content.as_bytes()),
            links: links::extract_note_links(&new_content),
            resource_links: vec![],
            change_summary: "恢复保存".to_string(),
            change_detail: String::new(),
            char_count: 10,
            bump_version: true,
            shared_tags: vec![],
            properties: vec![],
        };
        insert_pending_operation(
            &env.conn,
            &note.summary.id,
            1,
            &commit.content_hash,
            &files::sha256_hex("旧内容".as_bytes()),
            &commit,
        )
        .unwrap();

        let report = recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();
        assert_eq!(report.committed, vec![note.summary.id.clone()]);
        assert!(report.rolled_back.is_empty());
        assert!(report.conflicts.is_empty());
        assert!(report.ran_at.is_some());

        // 元数据补提交：版本 = expected + 1 = 2，title/kind/tags/links 全部落库
        assert_eq!(
            db_row(&env, &note.summary.id),
            ("新标题".to_string(), "long".to_string(), 2)
        );
        assert_eq!(db_tags(&env, &note.summary.id), vec!["恢复".to_string()]);
        // 目标 uuid 不在库中 → 链接被过滤
        assert!(db_links(&env, &note.summary.id).is_empty());
        assert_eq!(pending_count(&env), 0);
    }

    // 3. 恢复三分支之二：临时文件已写、正式文件未替换 → 重启回滚
    #[test]
    fn recover_preserves_uncommitted_temporary_file() {
        let mut env = setup();
        let note = create_card(&mut env, "标题", "旧内容");
        let note_id = note.summary.id.clone();

        // 构造中间态：tmp 已写新内容，正式文件仍是旧内容，pending 已登记
        let tmp = files::tmp_file_path(&env.notes_dir, &note_id);
        files::write_tmp_fsync(&tmp, "未替换的新内容").unwrap();
        let commit = SaveCommit {
            title: "标题".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec![],
            content_hash: files::sha256_hex("未替换的新内容".as_bytes()),
            links: vec![],
            resource_links: vec![],
            change_summary: String::new(),
            change_detail: String::new(),
            char_count: 0,
            bump_version: true,
            shared_tags: vec![],
            properties: vec![],
        };
        insert_pending_operation(
            &env.conn,
            &note_id,
            1,
            &commit.content_hash,
            &files::sha256_hex("旧内容".as_bytes()),
            &commit,
        )
        .unwrap();

        let report = recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();
        assert!(report.rolled_back.is_empty());
        assert!(report.committed.is_empty());
        assert_eq!(report.conflicts.len(), 1);
        assert_eq!(
            report.conflicts[0].temporary_hash.as_deref(),
            Some(commit.content_hash.as_str())
        );

        // 后续保存也不能覆盖待恢复的临时文件。
        let mut retry = save_input(&note, "后续编辑");
        retry.base_version = 1;
        assert!(save_note(&mut env.conn, &env.notes_dir, retry).is_err());
        assert_eq!(files::read_file(&tmp).unwrap(), "未替换的新内容");
        let file = files::note_file_path(&env.notes_dir, &note_id);
        assert_eq!(files::read_file(&file).unwrap(), "旧内容");
        assert_eq!(db_row(&env, &note_id).2, 1);
        assert_eq!(pending_count(&env), 1);
    }

    // 3. 恢复三分支之三：哈希与新旧均不符 → 保留文件并报告冲突
    #[test]
    fn recover_branch_unknown_hash_reports_conflict_and_keeps_state() {
        let mut env = setup();
        let note = create_card(&mut env, "标题", "旧内容");
        let note_id = note.summary.id.clone();

        // 篡改正式文件为第三种内容（既非新哈希也非旧哈希）
        let file = files::note_file_path(&env.notes_dir, &note_id);
        files::write_tmp_fsync(
            &files::tmp_file_path(&env.notes_dir, &note_id),
            "被外部修改的内容",
        )
        .unwrap();
        files::replace_file(&files::tmp_file_path(&env.notes_dir, &note_id), &file).unwrap();

        let commit = SaveCommit {
            title: "标题".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec![],
            content_hash: files::sha256_hex("预期的新内容".as_bytes()),
            links: vec![],
            resource_links: vec![],
            change_summary: String::new(),
            change_detail: String::new(),
            char_count: 0,
            bump_version: true,
            shared_tags: vec![],
            properties: vec![],
        };
        insert_pending_operation(
            &env.conn,
            &note_id,
            1,
            &commit.content_hash,
            &files::sha256_hex("旧内容".as_bytes()),
            &commit,
        )
        .unwrap();

        let report = recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();
        assert_eq!(report.conflicts.len(), 1);
        let conflict = &report.conflicts[0];
        assert_eq!(conflict.note_id, note_id);
        assert_eq!(
            conflict.actual_hash,
            files::sha256_hex("被外部修改的内容".as_bytes())
        );
        assert_eq!(conflict.expected_new_hash, commit.content_hash);

        // 保留现状：文件未被改动回滚，DB 版本不变，pending 记录保留待人工处置
        assert_eq!(files::read_file(&file).unwrap(), "被外部修改的内容");
        assert_eq!(db_row(&env, &note_id).2, 1);
        assert_eq!(pending_count(&env), 1);
    }

    // 5. commit_metadata_tx 复用断言：保存路径与恢复补提交路径产出一致
    #[test]
    fn save_path_and_recovery_path_produce_identical_metadata() {
        let mut env = setup();

        // 路径一：正常保存
        let a = create_card(&mut env, "对照", "");
        let content_a = format!("[x](./{}.md)\n", TARGET_A);
        let mut input = save_input(&a, &content_a);
        input.tags = vec!["t1".to_string(), "t2".to_string()];
        save_note(&mut env.conn, &env.notes_dir, input).unwrap();

        // 路径二：构造「文件已替换、事务未提交」后走恢复补提交
        let b = create_card(&mut env, "对照", "");
        let content_b = format!("[x](./{}.md)\n", TARGET_A);
        let file_b = files::note_file_path(&env.notes_dir, &b.summary.id);
        std::fs::write(&file_b, &content_b).unwrap();
        let commit = SaveCommit {
            title: "对照".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec!["t1".to_string(), "t2".to_string()],
            content_hash: files::sha256_hex(content_b.as_bytes()),
            links: links::extract_note_links(&content_b),
            resource_links: vec![],
            change_summary: "对照保存".to_string(),
            change_detail: String::new(),
            char_count: 10,
            bump_version: true,
            shared_tags: vec![],
            properties: vec![],
        };
        insert_pending_operation(
            &env.conn,
            &b.summary.id,
            1,
            &commit.content_hash,
            &files::sha256_hex(b""),
            &commit,
        )
        .unwrap();
        recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();

        // 除时间戳外全部一致：title/kind/version/status/tags/links
        assert_eq!(db_row(&env, &a.summary.id), db_row(&env, &b.summary.id));
        assert_eq!(db_tags(&env, &a.summary.id), db_tags(&env, &b.summary.id));
        assert_eq!(db_links(&env, &a.summary.id), db_links(&env, &b.summary.id));
        let status_a: String = env
            .conn
            .query_row(
                "SELECT status FROM notes WHERE id = ?1",
                params![a.summary.id],
                |r| r.get(0),
            )
            .unwrap();
        let status_b: String = env
            .conn
            .query_row(
                "SELECT status FROM notes WHERE id = ?1",
                params![b.summary.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(status_a, status_b);
    }

    // 创建 / 读取 / 删除 / kind 转换
    #[test]
    fn create_get_delete_roundtrip() {
        let mut env = setup();
        let note = create_card(&mut env, "生命周期", "# 初始\n");

        // 文件落盘
        let file = files::note_file_path(&env.notes_dir, &note.summary.id);
        assert_eq!(files::read_file(&file).unwrap(), "# 初始\n");
        assert_eq!(note.summary.save_version, 1);

        // 重新打开：元数据 + 内容 + 标签一致
        let reloaded = get_note(&env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(reloaded.content, "# 初始\n");
        assert_eq!(reloaded.summary.title, "生命周期");
        assert_eq!(reloaded.summary.kind, NoteKind::Card);

        // 列表可见
        let list = list_notes(&env.conn, None).unwrap();
        assert_eq!(list.len(), 1);
        let cards = list_notes(&env.conn, Some(NoteKind::Long)).unwrap();
        assert!(cards.is_empty());

        // 删除：文件与 DB 行均消失
        delete_note(&mut env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert!(!file.exists());
        assert!(get_note(&env.conn, &env.notes_dir, &note.summary.id).is_err());
        assert!(list_notes(&env.conn, None).unwrap().is_empty());
    }

    // AC2：卡片转长笔记，文件路径（UUID）不变
    #[test]
    fn save_note_kind_change_keeps_file_path() {
        let mut env = setup();
        let note = create_card(&mut env, "会转型的笔记", "");
        let original_path = files::note_file_path(&env.notes_dir, &note.summary.id);

        let mut input = save_input(&note, "正文");
        input.kind = NoteKind::Long;
        save_note(&mut env.conn, &env.notes_dir, input).unwrap();

        assert!(original_path.exists());
        assert_eq!(
            db_row(&env, &note.summary.id),
            ("会转型的笔记".to_string(), "long".to_string(), 2)
        );
    }

    // R5 边界：正式文件缺失（None 哈希）→ 冲突分支保留 pending
    #[test]
    fn recover_branch_missing_file_reports_conflict() {
        let mut env = setup();
        let note = create_card(&mut env, "标题", "旧内容");
        let note_id = note.summary.id.clone();

        // 删除正式文件，pending 指向的新旧哈希都无法与「文件不存在」匹配
        std::fs::remove_file(files::note_file_path(&env.notes_dir, &note_id)).unwrap();
        let commit = SaveCommit {
            title: "标题".to_string(),
            kind: NoteKind::Card,
            status: NoteStatus::Draft,
            tags: vec![],
            content_hash: files::sha256_hex("新".as_bytes()),
            links: vec![],
            resource_links: vec![],
            change_summary: String::new(),
            change_detail: String::new(),
            char_count: 0,
            bump_version: true,
            shared_tags: vec![],
            properties: vec![],
        };
        insert_pending_operation(
            &env.conn,
            &note_id,
            1,
            &commit.content_hash,
            &files::sha256_hex("旧内容".as_bytes()),
            &commit,
        )
        .unwrap();

        let report = recover_pending_operations(&mut env.conn, &env.notes_dir).unwrap();
        assert_eq!(report.conflicts.len(), 1);
        assert_eq!(report.conflicts[0].actual_hash, "");
        assert_eq!(pending_count(&env), 1);
    }

    // 标签 upsert 复用：同名 tag 不重复建行
    #[test]
    fn tags_are_upserted_by_name_across_notes() {
        let mut env = setup();
        let a = create_card(&mut env, "A", "");
        let b = create_card(&mut env, "B", "");
        let mut input_a = save_input(&a, "内容");
        input_a.tags = vec!["共享".to_string()];
        save_note(&mut env.conn, &env.notes_dir, input_a).unwrap();
        let mut input_b = save_input(&b, "内容");
        input_b.tags = vec!["共享".to_string()];
        save_note(&mut env.conn, &env.notes_dir, input_b).unwrap();

        let tag_rows: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM tags WHERE name = '共享'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(tag_rows, 1);
        assert_eq!(db_tags(&env, &a.summary.id), vec!["共享".to_string()]);
        assert_eq!(db_tags(&env, &b.summary.id), vec!["共享".to_string()]);
    }

    // 安全：非 UUID 形态的 id（含路径穿越片段）在触碰文件路径前被拒绝
    #[test]
    fn non_uuid_ids_are_rejected_before_path_construction() {
        let mut env = setup();
        let evil = "../escape";
        assert!(matches!(
            get_note(&env.conn, &env.notes_dir, evil),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            delete_note(&mut env.conn, &env.notes_dir, evil),
            Err(AppError::InvalidInput(_))
        ));
        let input = SaveInput {
            id: evil.to_string(),
            base_version: 1,
            title: "t".to_string(),
            kind: NoteKind::Card,
            status: None,
            content: "c".to_string(),
            tags: vec![],
            properties: None,
            change_summary: None,
            bump_version: true,
        };
        assert!(matches!(
            save_note(&mut env.conn, &env.notes_dir, input),
            Err(AppError::InvalidInput(_))
        ));
        // 穿越目标未被创建，notes 目录内容不受影响
        assert!(!env.notes_dir.join("escape.md").exists());
    }

    #[test]
    fn list_note_cards_returns_excerpts_and_tags() {
        let mut env = setup();
        let long_body = format!(
            "# 认知负荷\n\n**核心观点**与[参考卡片](./{TARGET_A}.md)一起出现，{}",
            "摘要".repeat(90)
        );
        let note = service_create_card(&mut env, "测试网格卡片", &long_body, &["认知", "阅读"]);
        let empty = create_card(&mut env, "空内容卡片", "");

        let cards = list_note_cards(&env.conn, &env.notes_dir, None).unwrap();
        assert_eq!(cards.len(), 2);

        let rich_card = cards
            .iter()
            .find(|c| c.summary.id == note.summary.id)
            .unwrap();
        assert_eq!(rich_card.tags, vec!["认知".to_string(), "阅读".to_string()]);
        assert!(rich_card
            .excerpt
            .contains("认知负荷 核心观点与参考卡片一起出现"));
        assert!(rich_card.excerpt.ends_with('…'));

        let empty_card = cards
            .iter()
            .find(|c| c.summary.id == empty.summary.id)
            .unwrap();
        assert!(empty_card.excerpt.is_empty());
        assert!(empty_card.tags.is_empty());
    }

    #[test]
    fn import_notes_batch_and_partial_failure_isolation() {
        let mut env = setup();
        assert!(matches!(
            import_notes(
                &mut env.conn,
                &env.notes_dir,
                ImportNotesInput { items: vec![] }
            ),
            Err(AppError::InvalidInput(_))
        ));

        let result = import_notes(
            &mut env.conn,
            &env.notes_dir,
            ImportNotesInput {
                items: vec![
                    CreateNoteInput {
                        kind: NoteKind::Card,
                        title: "导入卡片 A".to_string(),
                        content: Some("卡片正文".to_string()),
                        tags: vec!["批量".to_string(), "卡片".to_string()],
                        properties: vec![],
                    },
                    CreateNoteInput {
                        kind: NoteKind::Card,
                        title: "   ".to_string(),
                        content: Some("无标题应失败".to_string()),
                        tags: vec![],
                        properties: vec![],
                    },
                    CreateNoteInput {
                        kind: NoteKind::Long,
                        title: "导入长笔记 B".to_string(),
                        content: Some("# 长笔记\n\n详细内容".to_string()),
                        tags: vec!["批量".to_string()],
                        properties: vec![],
                    },
                ],
            },
        )
        .unwrap();

        assert_eq!(result.imported.len(), 2);
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].index, 1);

        let all = list_notes(&env.conn, None).unwrap();
        assert_eq!(all.len(), 2);
        let first_id = &result.imported[0].id;
        assert_eq!(
            db_tags(&env, first_id),
            vec!["卡片".to_string(), "批量".to_string()]
        );
    }

    #[test]
    fn list_note_links_returns_outgoing_backlinks_and_broken_targets() {
        let mut env = setup();
        let target = create_card(&mut env, "目标笔记", "被引用");
        let source = create_card(
            &mut env,
            "来源笔记",
            &format!("引用了 [目标](./{}.md)", target.summary.id),
        );

        let src_links = list_note_links(&env.conn, &source.summary.id).unwrap();
        assert_eq!(src_links.outgoing.len(), 1);
        assert!(!src_links.outgoing[0].is_broken);
        assert_eq!(
            src_links.outgoing[0].note.as_ref().unwrap().id,
            target.summary.id
        );
        assert!(src_links.backlinks.is_empty());

        let dst_links = list_note_links(&env.conn, &target.summary.id).unwrap();
        assert!(dst_links.outgoing.is_empty());
        assert_eq!(dst_links.backlinks.len(), 1);
        assert_eq!(dst_links.backlinks[0].id, source.summary.id);

        // 删除目标后，来源的正向链接仍保留并标记为失效
        delete_note(&mut env.conn, &env.notes_dir, &target.summary.id).unwrap();
        let after_delete = list_note_links(&env.conn, &source.summary.id).unwrap();
        assert_eq!(after_delete.outgoing.len(), 1);
        assert!(after_delete.outgoing[0].is_broken);
        assert!(after_delete.outgoing[0].note.is_none());

        assert!(matches!(
            list_note_links(&env.conn, "../escape"),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn changelog_info_file_tracks_create_save_update_and_delete() {
        let mut env = setup();
        let note = service_create_card(&mut env, "初始标题", "第一段正文", &["标签一"]);
        let info_path = files::info_file_path(&env.notes_dir, &note.summary.id);
        assert!(info_path.exists());

        let initial = get_note_changelog(&mut env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(initial.revisions.len(), 1);
        assert_eq!(initial.revisions[0].version, 1);
        assert_eq!(initial.revisions[0].summary, "创建卡片");
        assert!(initial.markdown.contains("创建卡片"));

        // 保存新版本（带自定义修改说明）
        let mut input = save_input(&note, "第一段正文\n第二段新增内容");
        input.title = "修改后标题".to_string();
        input.change_summary = Some("补充第二段并修改标题".to_string());
        save_note(&mut env.conn, &env.notes_dir, input).unwrap();

        let after_save =
            get_note_changelog(&mut env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(after_save.revisions.len(), 2);
        assert_eq!(after_save.revisions[0].version, 2);
        assert_eq!(after_save.revisions[0].summary, "补充第二段并修改标题");
        assert!(after_save.revisions[0].detail.contains("修改后标题"));
        assert!(files::read_file(&info_path)
            .unwrap()
            .contains("补充第二段并修改标题"));

        // 更新某条版本说明
        let updated = update_revision_summary(
            &mut env.conn,
            &env.notes_dir,
            UpdateRevisionSummaryInput {
                note_id: note.summary.id.clone(),
                version: 2,
                summary: "修订后的说明".to_string(),
            },
        )
        .unwrap();
        assert_eq!(updated.revisions[0].summary, "修订后的说明");
        assert!(files::read_file(&info_path)
            .unwrap()
            .contains("修订后的说明"));

        // 删除笔记时同步清理 .info.md
        delete_note(&mut env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert!(!info_path.exists());

        assert!(matches!(
            get_note_changelog(&mut env.conn, &env.notes_dir, "../bad"),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn save_note_without_bump_keeps_version_and_changelog() {
        let mut env = setup();
        let note = create_card(&mut env, "初始标题", "第一段");
        let info_path = files::info_file_path(&env.notes_dir, &note.summary.id);
        let initial_info = files::read_file(&info_path).unwrap();

        // 普通保存（bump_version = false）：写入正文和标题，但不更替版本、不追加修订记录、不改写 .info.md
        let mut plain_input = save_input(&note, "第一段\n修改后的正文");
        plain_input.title = "普通保存标题".to_string();
        plain_input.change_summary = Some("不应写入说明".to_string());
        plain_input.bump_version = false;
        let plain_res = save_note(&mut env.conn, &env.notes_dir, plain_input).unwrap();
        assert_eq!(plain_res.save_version, 1);

        let reloaded = get_note(&env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(reloaded.summary.save_version, 1);
        assert_eq!(reloaded.summary.title, "普通保存标题");
        assert_eq!(reloaded.content, "第一段\n修改后的正文");

        let changelog_after_plain =
            get_note_changelog(&mut env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(changelog_after_plain.revisions.len(), 1);
        assert_eq!(changelog_after_plain.revisions[0].version, 1);
        assert_eq!(files::read_file(&info_path).unwrap(), initial_info);

        // 版本保存（bump_version = true）：版本递增为 v2，写入修订记录并刷新 .info.md
        let mut version_input = save_input(&reloaded, "第一段\n修改后的正文\n新增第三段");
        version_input.change_summary = Some("正式定稿第二版".to_string());
        version_input.bump_version = true;
        let ver_res = save_note(&mut env.conn, &env.notes_dir, version_input).unwrap();
        assert_eq!(ver_res.save_version, 2);

        let changelog_after_bump =
            get_note_changelog(&mut env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(changelog_after_bump.revisions.len(), 2);
        assert_eq!(changelog_after_bump.revisions[0].version, 2);
        assert_eq!(changelog_after_bump.revisions[0].summary, "正式定稿第二版");
        assert!(files::read_file(&info_path)
            .unwrap()
            .contains("正式定稿第二版"));
    }

    #[test]
    fn table_note_create_save_links_and_excerpt() {
        let mut env = setup();
        let target_card = create_card(&mut env, "目标知识点", "正文");
        let table_json = format!(
            r#"{{
              "version": 1,
              "columns": [
                {{"id": "c_title", "name": "名称", "type": "text"}},
                {{"id": "c_rel", "name": "关联笔记", "type": "relation"}}
              ],
              "rows": [
                {{"id": "r1", "cells": {{"c_title": "第一条记录", "c_rel": ["{}"]}}}}
              ]
            }}"#,
            target_card.summary.id
        );

        let table = create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Table,
                title: "实验追踪表".to_string(),
                content: Some(table_json),
                tags: vec!["数据表".to_string()],
                properties: vec![],
            },
        )
        .unwrap();
        assert_eq!(table.summary.kind, NoteKind::Table);

        // 表格 relation 列关联的笔记应同时出现在正反链索引中
        let table_links = list_note_links(&env.conn, &table.summary.id).unwrap();
        assert_eq!(table_links.outgoing.len(), 1);
        assert_eq!(table_links.outgoing[0].target_id, target_card.summary.id);
        assert!(!table_links.outgoing[0].is_broken);

        let card_links = list_note_links(&env.conn, &target_card.summary.id).unwrap();
        assert_eq!(card_links.backlinks.len(), 1);
        assert_eq!(card_links.backlinks[0].id, table.summary.id);

        // 网格列表返回的摘要应为可读表格摘要，而非原始 JSON
        let cards = list_note_cards(&env.conn, &env.notes_dir, Some(NoteKind::Table)).unwrap();
        assert_eq!(cards.len(), 1);
        assert!(cards[0].excerpt.contains("2 列 · 1 行"));
        assert!(cards[0].excerpt.contains("第一条记录"));
        assert!(!cards[0].excerpt.starts_with('{'));
    }

    #[test]
    fn shared_tags_listed_and_synced_from_table_columns() {
        let mut env = setup();
        let _card = create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: "卡片A".to_string(),
                content: Some("正文".to_string()),
                tags: vec!["研究".to_string(), "待办".to_string()],
                properties: vec![],
            },
        )
        .unwrap();

        let table_json = r##"{
          "version": 1,
          "columns": [
            {"id": "c_name", "name": "名称", "type": "text"},
            {"id": "c_tags", "name": "标签", "type": "tags"}
          ],
          "rows": [
            {"id": "r1", "cells": {"c_name": "条目1", "c_tags": ["研究", "#表格新建标签"]}}
          ]
        }"##;
        let table = create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Table,
                title: "项目表".to_string(),
                content: Some(table_json.to_string()),
                tags: vec!["总表".to_string()],
                properties: vec![],
            },
        )
        .unwrap();

        // list_tags 应同时包含卡片标签、表格自身标签与表格 tags 列内的公用标签
        let all_tags = list_tags(&env.conn).unwrap();
        assert!(all_tags.contains(&"研究".to_string()));
        assert!(all_tags.contains(&"待办".to_string()));
        assert!(all_tags.contains(&"总表".to_string()));
        assert!(all_tags.contains(&"表格新建标签".to_string()));

        // 表格单元格内的标签不会污染表格自身的 note_tags
        let table_own_tags = db_tags(&env, &table.summary.id);
        assert_eq!(table_own_tags, vec!["总表".to_string()]);

        // 通过 save_note 在表格 tags 列再增加一个新标签，也应立即进入公用词表
        let updated_json = r#"{
          "version": 1,
          "columns": [
            {"id": "c_name", "name": "名称", "type": "text"},
            {"id": "c_tags", "name": "标签", "type": "tags"}
          ],
          "rows": [
            {"id": "r1", "cells": {"c_name": "条目1", "c_tags": ["后续标签"]}}
          ]
        }"#;
        let mut save_req = save_input(&table, updated_json);
        save_req.tags = vec!["总表".to_string()];
        save_note(&mut env.conn, &env.notes_dir, save_req).unwrap();

        let refreshed_tags = list_tags(&env.conn).unwrap();
        assert!(refreshed_tags.contains(&"后续标签".to_string()));
    }

    #[test]
    fn notes_and_tables_track_resource_links_and_backlinks() {
        let mut env = setup();
        let res_dir = env._dir.path().join("resources");
        std::fs::create_dir_all(&res_dir).unwrap();

        let res = crate::resources::service::add_resource(
            &mut env.conn,
            &res_dir,
            crate::resources::model::AddResourceInput {
                name: "架构图.png".to_string(),
                mime_type: Some("image/png".to_string()),
                description: Some("核心结构".to_string()),
                tags: vec!["架构".to_string()],
                data_base64: crate::resources::service::encode_base64(&[0x89, 0x50, 0x4E, 0x47]),
            },
        )
        .unwrap();

        let note = create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Long,
                title: "系统设计".to_string(),
                content: Some(format!("参见 ![架构图](resource://{})\n", res.id)),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap();

        let table_json = format!(
            r#"{{
              "version": 1,
              "columns": [
                {{"id": "c_name", "name": "名称", "type": "text"}},
                {{"id": "c_rel", "name": "关联", "type": "relation"}}
              ],
              "rows": [
                {{"id": "r1", "cells": {{"c_name": "附件行", "c_rel": ["resource:{}"]}}}}
              ]
            }}"#,
            res.id
        );
        let table = create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Table,
                title: "资料台账".to_string(),
                content: Some(table_json),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap();

        let note_links = list_note_links(&env.conn, &note.summary.id).unwrap();
        assert_eq!(note_links.outgoing_resources.len(), 1);
        assert_eq!(note_links.outgoing_resources[0].resource_id, res.id);
        assert!(!note_links.outgoing_resources[0].is_broken);
        assert_eq!(
            note_links.outgoing_resources[0]
                .resource
                .as_ref()
                .unwrap()
                .tags,
            vec!["架构".to_string()]
        );

        let table_links = list_note_links(&env.conn, &table.summary.id).unwrap();
        assert_eq!(table_links.outgoing_resources.len(), 1);
        assert!(!table_links.outgoing_resources[0].is_broken);

        let backlinks =
            crate::resources::service::list_resource_backlinks(&env.conn, &res.id).unwrap();
        assert_eq!(backlinks.len(), 2);

        // 删除资料后正链保留并标记为失效
        crate::resources::service::delete_resource(&mut env.conn, &res_dir, &res.id).unwrap();
        let after_delete = list_note_links(&env.conn, &note.summary.id).unwrap();
        assert_eq!(after_delete.outgoing_resources.len(), 1);
        assert!(after_delete.outgoing_resources[0].is_broken);
        assert!(after_delete.outgoing_resources[0].resource.is_none());
    }

    #[test]
    fn note_properties_crud_preserves_and_lists_keys() {
        let mut env = setup();
        let note = create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Long,
                title: "属性测试".to_string(),
                content: Some("正文".to_string()),
                tags: vec!["文献".to_string()],
                properties: vec![
                    NoteProperty {
                        key: " 作者 ".to_string(),
                        prop_type: "text".to_string(),
                        value: " 张三 ".to_string(),
                    },
                    NoteProperty {
                        key: "".to_string(),
                        prop_type: "text".to_string(),
                        value: "忽略".to_string(),
                    },
                    NoteProperty {
                        key: "网址".to_string(),
                        prop_type: "url".to_string(),
                        value: "https://example.com".to_string(),
                    },
                ],
            },
        )
        .unwrap();

        assert_eq!(note.properties.len(), 2);
        assert_eq!(note.properties[0].key, "作者");
        assert_eq!(note.properties[0].value, "张三");
        assert_eq!(note.properties[1].prop_type, "url");

        // get_note 与 list_note_cards 均返回属性
        let loaded = get_note(&env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(loaded.properties, note.properties);
        let cards = list_note_cards(&env.conn, &env.notes_dir, None).unwrap();
        assert_eq!(cards[0].properties, note.properties);

        // save_note 传入 properties: None 时保留既有属性
        let mut keep_req = save_input(&loaded, "更新正文");
        keep_req.properties = None;
        save_note(&mut env.conn, &env.notes_dir, keep_req).unwrap();
        let after_keep = get_note(&env.conn, &env.notes_dir, &note.summary.id).unwrap();
        assert_eq!(after_keep.properties, note.properties);

        // list_property_keys 返回去重属性键
        let keys = list_property_keys(&env.conn).unwrap();
        assert!(keys.contains(&"作者".to_string()));
        assert!(keys.contains(&"网址".to_string()));
    }

    // -----------------------------------------------------------------------
    // 标签管理（PRD 12-02）：计数列表 / 重命名 / 合并 / 删除
    // -----------------------------------------------------------------------

    #[test]
    fn list_tags_with_count_orders_by_frequency_then_name() {
        let mut env = setup();
        service_create_card(&mut env, "甲", "", &["研究", "待办"]);
        service_create_card(&mut env, "乙", "", &["研究"]);
        service_create_card(&mut env, "丙", "", &["文献"]);
        // 孤立标签：笔记删除后 tags 行保留、note_tags 级联清空 → 计数 0
        let orphan = service_create_card(&mut env, "丁", "", &["孤立"]);
        delete_note(&mut env.conn, &env.notes_dir, &orphan.summary.id).unwrap();

        // 频次降序：研究(2) → 同频按名称升序：待办 < 文献（UTF-8 字节序）→ 孤立(0)
        let usages = list_tags_with_count(&env.conn).unwrap();
        let names: Vec<&str> = usages.iter().map(|u| u.name.as_str()).collect();
        assert_eq!(names, vec!["研究", "待办", "文献", "孤立"]);
        let counts: Vec<i64> = usages.iter().map(|u| u.count).collect();
        assert_eq!(counts, vec![2, 1, 1, 0]);
    }

    #[test]
    fn rename_tag_plain_path_updates_name_and_keeps_note_links() {
        let mut env = setup();
        let note = service_create_card(&mut env, "笔记", "", &["旧名"]);

        let outcome = rename_tag(&mut env.conn, "旧名", "新名").unwrap();
        assert!(!outcome.merged);
        assert_eq!(outcome.affected_notes, 1);

        // 仅名换：note_tags 关联不动，tags 表只剩新名
        assert_eq!(db_tags(&env, &note.summary.id), vec!["新名".to_string()]);
        let usages = list_tags_with_count(&env.conn).unwrap();
        assert_eq!(usages.len(), 1);
        assert_eq!(usages[0].name, "新名");
        assert_eq!(usages[0].count, 1);
    }

    #[test]
    fn rename_tag_merge_unifies_notes_and_dedupes_double_holders() {
        let mut env = setup();
        let only_alpha = service_create_card(&mut env, "仅甲", "", &["甲标签"]);
        let only_beta = service_create_card(&mut env, "仅乙", "", &["乙标签"]);
        // 同持两标签的笔记：合并后不得出现重复行
        let both = service_create_card(&mut env, "双持", "", &["甲标签", "乙标签"]);

        let outcome = rename_tag(&mut env.conn, "乙标签", "甲标签").unwrap();
        assert!(outcome.merged);
        // 原持有乙标签的笔记：仅乙 + 双持
        assert_eq!(outcome.affected_notes, 2);

        // 并集笔记全部只挂甲标签
        for note in [&only_alpha, &only_beta, &both] {
            assert_eq!(db_tags(&env, &note.summary.id), vec!["甲标签".to_string()]);
        }
        // 乙标签消失，甲标签计数为合并后的 3
        let usages = list_tags_with_count(&env.conn).unwrap();
        assert_eq!(usages.len(), 1);
        assert_eq!(usages[0].name, "甲标签");
        assert_eq!(usages[0].count, 3);
        // note_tags 无重复行：3 笔记 × 1 标签 = 3 行
        let rows: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM note_tags", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 3);
    }

    #[test]
    fn rename_tag_rejects_missing_and_invalid_names() {
        let mut env = setup();
        service_create_card(&mut env, "笔记", "", &["现有"]);

        // 旧标签不存在 → NotFound
        let missing = rename_tag(&mut env.conn, "缺失", "任意").unwrap_err();
        assert!(matches!(missing, AppError::NoteNotFound(ref n) if n == "标签不存在: 缺失"));

        // 新名与旧名相同（trim 后相等即拒绝）
        let same = rename_tag(&mut env.conn, "现有", "  现有  ").unwrap_err();
        assert!(matches!(same, AppError::InvalidInput(_)));

        // 新名空白 / 旧名空白 → InvalidInput
        assert!(matches!(
            rename_tag(&mut env.conn, "现有", "   "),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            rename_tag(&mut env.conn, "  ", "新名"),
            Err(AppError::InvalidInput(_))
        ));

        // 校验失败路径不产生任何写副作用
        let usages = list_tags_with_count(&env.conn).unwrap();
        assert_eq!(usages.len(), 1);
        assert_eq!(usages[0].name, "现有");
    }

    #[test]
    fn delete_tag_removes_note_links_reports_count_and_not_found() {
        let mut env = setup();
        let a = service_create_card(&mut env, "A", "", &["共享", "独占"]);
        let b = service_create_card(&mut env, "B", "", &["共享"]);

        let affected = delete_tag(&env.conn, "共享").unwrap();
        assert_eq!(affected, 2);
        // CASCADE：仅剩 a 的独占标签，b 的标签清空
        assert_eq!(db_tags(&env, &a.summary.id), vec!["独占".to_string()]);
        assert!(db_tags(&env, &b.summary.id).is_empty());

        // 再删一次 → NotFound
        let missing = delete_tag(&env.conn, "共享").unwrap_err();
        assert!(matches!(missing, AppError::NoteNotFound(ref n) if n == "标签不存在: 共享"));

        // 计数 0 的孤立标签可直接删除
        let orphan = service_create_card(&mut env, "C", "", &["将孤立"]);
        delete_note(&mut env.conn, &env.notes_dir, &orphan.summary.id).unwrap();
        let affected_zero = delete_tag(&env.conn, "将孤立").unwrap();
        assert_eq!(affected_zero, 0);

        // 空白名 → InvalidInput
        assert!(matches!(
            delete_tag(&env.conn, "  "),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn create_tag_validates_and_lists_unused_tags() {
        let env = setup();
        create_tag(&env.conn, "  新标签  ").unwrap();
        let tags = list_tags_with_count(&env.conn).unwrap();
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].name, "新标签");
        assert_eq!(tags[0].count, 0);
        assert!(matches!(
            create_tag(&env.conn, "  "),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            create_tag(&env.conn, "新标签"),
            Err(AppError::InvalidInput(_))
        ));
        assert_eq!(list_tags_with_count(&env.conn).unwrap().len(), 1);
    }

    // ---- 任务 12-07：时间窗笔记查询（UTC 字典序 BETWEEN） ----
    #[test]
    fn list_notes_in_window_filters_by_updated_at() {
        let mut env = setup();

        let in_a = create_card(&mut env, "窗口内甲", "x");
        let in_b = create_card(&mut env, "窗口内乙", "x");
        let out_early = create_card(&mut env, "窗口外早", "x");
        let out_late = create_card(&mut env, "窗口外晚", "x");

        // 直接控制 updated_at（UTC RFC3339 微秒串，字典序 = 时间序）
        {
            let conn = &env.conn;
            conn.execute(
                "UPDATE notes SET updated_at = '2026-12-06T02:00:00.000000Z' WHERE id = ?1",
                rusqlite::params![in_a.summary.id],
            )
            .unwrap();
            conn.execute(
                "UPDATE notes SET updated_at = '2026-12-06T15:00:00.000000Z' WHERE id = ?1",
                rusqlite::params![in_b.summary.id],
            )
            .unwrap();
            conn.execute(
                "UPDATE notes SET updated_at = '2026-12-01T00:00:00.000000Z' WHERE id = ?1",
                rusqlite::params![out_early.summary.id],
            )
            .unwrap();
            conn.execute(
                "UPDATE notes SET updated_at = '2026-12-08T00:00:00.000000Z' WHERE id = ?1",
                rusqlite::params![out_late.summary.id],
            )
            .unwrap();
        }

        // 窗口 2026-12-06（本地全天 → UTC 边界由 jobs::model 换算）
        let (start, end) = crate::jobs::model::local_window_utc_bounds("2026-12-06", "2026-12-06")
            .unwrap();
        let mut hits = list_notes_in_window(&env.conn, &start, &end).unwrap();
        assert_eq!(
            hits.iter().map(|(title, _)| title.as_str()).collect::<Vec<_>>(),
            vec!["窗口内甲", "窗口内乙"],
            "窗口命中且按 updated_at 升序"
        );
        assert!(
            hits[0].1 <= hits[1].1,
            "updated_at 升序（字典序 = 时间序）"
        );

        // 边界值命中：updated_at 恰为窗口起点
        {
            let conn = &env.conn;
            conn.execute(
                "UPDATE notes SET updated_at = ?1 WHERE id = ?2",
                rusqlite::params![start, in_a.summary.id],
            )
            .unwrap();
        }
        hits = list_notes_in_window(&env.conn, &start, &end).unwrap();
        assert_eq!(hits.len(), 2, "BETWEEN 含边界");

        // 空窗口 → 空
        let (s2, e2) = crate::jobs::model::local_window_utc_bounds("2020-01-01", "2020-01-01")
            .unwrap();
        assert!(list_notes_in_window(&env.conn, &s2, &e2)
            .unwrap()
            .is_empty());
    }
}
