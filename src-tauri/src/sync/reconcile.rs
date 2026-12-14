//! 元数据调和（design.md §3.2）：把 manifest.meta 与 SQLite 对账。
//!
//! 下载 / 冲突解决 / 删除传播落盘后调用：单个事务批内
//! - 文件存在但 notes/resources 无行 → INSERT（save_version = 1，created_at = now）
//! - meta 与行数据不一致 → UPDATE title/kind/status（save_version 不变）+ 重建 note_tags
//! - 墓碑条目 → DELETE 行（外键级联清理 tags/links/revisions；画布项 note_id 置 NULL）
//! - 链接重建：复用 notes::service 口径 —— 只接受目标 uuid 已存在于库中的
//!   `note_links` 记录；在全部行写入后的第二遍统一执行，保证同批内
//!   后插入的链接目标也能命中。
//!
//! `qynote.db` 不上云：每端 db = 文件 + manifest.meta 的调和产物（PRD D2）。

use std::path::Path;
use std::str::FromStr;

use rusqlite::{params, Connection, TransactionBehavior};

use crate::error::{AppError, AppResult};
use crate::notes::model::{NoteKind, NoteStatus};
use crate::notes::service::{
    normalize_properties, now_rfc3339, parse_properties_json, serialize_properties_json,
};
use crate::sync::manifest::{EntryMeta, ManifestEntry};

/// 调和结果（camelCase，随同步报告展示）。
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileReport {
    pub notes_inserted: Vec<String>,
    pub notes_updated: Vec<String>,
    pub notes_deleted: Vec<String>,
    pub resources_inserted: Vec<String>,
    pub resources_updated: Vec<String>,
    pub resources_deleted: Vec<String>,
    pub errors: Vec<String>,
}

/// 从清单路径提取笔记 id：`notes/<uuid>.md`，冲突副本 `<uuid>.conflict-<ts>.md`
/// 取 uuid 前缀。
fn parse_note_id(path: &str) -> Option<String> {
    let name = path.strip_prefix("notes/")?;
    let name = name.strip_suffix(".md")?;
    let id = match name.split_once(".conflict-") {
        Some((prefix, _)) => prefix,
        None => name,
    };
    uuid::Uuid::parse_str(id).ok().map(|_| id.to_lowercase())
}

/// 从清单路径提取资料 stored_name 与 id。stored_name 以 `conflict-` 开头时
/// id 取前缀后的 uuid 段，否则取首段（`.` 前）。
fn parse_resource_id(path: &str) -> Option<(String, String)> {
    let stored_name = path.strip_prefix("resources/")?;
    if let Some(rest) = stored_name.strip_prefix("conflict-") {
        let id = rest.split('.').next()?;
        uuid::Uuid::parse_str(id)
            .ok()
            .map(|_| (stored_name.to_string(), id.to_lowercase()))
    } else {
        let id = stored_name.split('.').next()?;
        uuid::Uuid::parse_str(id)
            .ok()
            .map(|_| (stored_name.to_string(), id.to_lowercase()))
    }
}

/// 调和入口：在单个事务批内对账全部条目，返回报告（逐条错误隔离不中断批次）。
pub fn reconcile(
    conn: &mut Connection,
    entries: &[ManifestEntry],
    resources_dir: &Path,
) -> AppResult<ReconcileReport> {
    let mut report = ReconcileReport::default();
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    // ---- 第一遍：行级 INSERT / UPDATE / DELETE ----
    let mut notes_needing_index: Vec<(String, EntryMeta)> = Vec::new();

    for entry in entries {
        if entry.path.starts_with("notes/") {
            if entry.tombstone {
                match parse_note_id(&entry.path) {
                    Some(id) => {
                        let changed = tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
                        if changed > 0 {
                            report.notes_deleted.push(id);
                        }
                    }
                    None => report
                        .errors
                        .push(format!("墓碑路径无法解析笔记 id: {}", entry.path)),
                }
                continue;
            }
            let Some(meta) = &entry.meta else {
                continue; // 无元数据的裸文件不参与调和
            };
            let EntryMeta::Note {
                title,
                kind,
                status,
                tags,
                links,
                properties,
                ..
            } = meta
            else {
                continue;
            };
            let Some(id) = parse_note_id(&entry.path) else {
                report
                    .errors
                    .push(format!("路径无法解析笔记 id: {}", entry.path));
                continue;
            };
            let Ok(kind_value) = NoteKind::from_str(kind) else {
                report.errors.push(format!("笔记 {id} 的类型非法: {kind}"));
                continue;
            };
            let Ok(status_value) = NoteStatus::from_str(status) else {
                report
                    .errors
                    .push(format!("笔记 {id} 的状态非法: {status}"));
                continue;
            };

            let existing: Option<(String, String, String, String)> = tx
                .query_row(
                    "SELECT title, kind, status, properties_json FROM notes WHERE id = ?1",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .ok();
            let normalized_props = normalize_properties(properties);
            let props_json = serialize_properties_json(&normalized_props);
            match existing {
                None => {
                    let now = now_rfc3339();
                    tx.execute(
                        "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at, properties_json) \
                         VALUES (?1, ?2, ?3, ?4, 1, ?5, ?5, ?6)",
                        params![id, kind_value.as_str(), title.trim(), status_value.as_str(), now, props_json],
                    )?;
                    report.notes_inserted.push(id.clone());
                    notes_needing_index.push((
                        id,
                        EntryMeta::Note {
                            title: title.clone(),
                            kind: kind.clone(),
                            status: status.clone(),
                            tags: tags.clone(),
                            links: links.clone(),
                            char_count: 0,
                            properties: normalized_props,
                        },
                    ));
                }
                Some((old_title, old_kind, old_status, old_props_raw)) => {
                    let old_tags = query_note_tags(&tx, &id);
                    let tags_equal = old_tags.len() == tags.len()
                        && old_tags.iter().zip(tags.iter()).all(|(a, b)| a == b);
                    let old_props = parse_properties_json(&old_props_raw);
                    if old_title == title.trim()
                        && old_kind == kind_value.as_str()
                        && old_status == status_value.as_str()
                        && tags_equal
                        && old_props == normalized_props
                    {
                        continue; // 元数据一致，无需变更
                    }
                    tx.execute(
                        "UPDATE notes SET title = ?1, kind = ?2, status = ?3, updated_at = ?4, properties_json = ?5 \
                         WHERE id = ?6",
                        params![
                            title.trim(),
                            kind_value.as_str(),
                            status_value.as_str(),
                            now_rfc3339(),
                            props_json,
                            id
                        ],
                    )?;
                    report.notes_updated.push(id.clone());
                    notes_needing_index.push((
                        id,
                        EntryMeta::Note {
                            title: title.clone(),
                            kind: kind.clone(),
                            status: status.clone(),
                            tags: tags.clone(),
                            links: links.clone(),
                            char_count: 0,
                            properties: normalized_props,
                        },
                    ));
                }
            }
        } else if entry.path.starts_with("resources/") {
            if entry.tombstone {
                match parse_resource_id(&entry.path) {
                    Some((_, id)) => {
                        let changed =
                            tx.execute("DELETE FROM resources WHERE id = ?1", params![id])?;
                        if changed > 0 {
                            report.resources_deleted.push(id);
                        }
                    }
                    None => report
                        .errors
                        .push(format!("墓碑路径无法解析资料 id: {}", entry.path)),
                }
                continue;
            }
            let Some(meta) = &entry.meta else {
                continue;
            };
            let EntryMeta::Resource {
                name,
                category,
                description,
                mime_type,
                tags,
                url,
            } = meta
            else {
                continue;
            };
            let Some((stored_name, id)) = parse_resource_id(&entry.path) else {
                report
                    .errors
                    .push(format!("路径无法解析资料 id: {}", entry.path));
                continue;
            };

            let extension = stored_name
                .split_once('.')
                .map(|(_, ext)| ext.to_string())
                .unwrap_or_default();
            let size_bytes = std::fs::metadata(resources_dir.join(&stored_name))
                .map(|m| m.len() as i64)
                .unwrap_or(0);
            let normalized_tags = crate::resources::service::normalize_resource_tags(tags);
            let tags_json = serde_json::to_string(&normalized_tags)
                .map_err(|err| AppError::Storage(format!("序列化资料标签失败: {err}")))?;

            let existing: Option<(String, String, String, String, String, String)> = tx
                .query_row(
                    "SELECT name, category, description, mime_type, tags_json, url FROM resources WHERE id = ?1",
                    params![id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                        ))
                    },
                )
                .ok();
            match existing {
                None => {
                    let now = now_rfc3339();
                    tx.execute(
                        "INSERT INTO resources \
                         (id, name, stored_name, extension, mime_type, size_bytes, sha256, category, description, tags_json, created_at, updated_at, url) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)",
                        params![
                            id,
                            name.trim(),
                            stored_name,
                            extension,
                            mime_type,
                            size_bytes,
                            entry.sha256,
                            category,
                            description,
                            tags_json,
                            now,
                            url
                        ],
                    )?;
                    crate::resources::service::register_shared_tags(&tx, &normalized_tags)?;
                    report.resources_inserted.push(id);
                }
                Some((old_name, old_category, old_description, old_mime, old_tags_json, old_url)) => {
                    let old_tags = crate::resources::service::parse_tags_json(&old_tags_json);
                    if old_name == name.trim()
                        && old_category == *category
                        && old_description == *description
                        && old_mime == *mime_type
                        && old_tags == normalized_tags
                        && old_url == *url
                    {
                        continue;
                    }
                    tx.execute(
                        "UPDATE resources SET name = ?1, category = ?2, description = ?3, \
                         mime_type = ?4, tags_json = ?5, sha256 = ?6, size_bytes = ?7, url = ?8, updated_at = ?9 WHERE id = ?10",
                        params![
                            name.trim(),
                            category,
                            description,
                            mime_type,
                            tags_json,
                            entry.sha256,
                            size_bytes,
                            url,
                            now_rfc3339(),
                            id
                        ],
                    )?;
                    crate::resources::service::register_shared_tags(&tx, &normalized_tags)?;
                    report.resources_updated.push(id);
                }
            }
        }
    }

    // ---- 第二遍：全部行就位后重建 note_tags / note_links（复用 notes::service 口径）----
    for (id, meta) in &notes_needing_index {
        let EntryMeta::Note { tags, links, .. } = meta else {
            continue;
        };
        rebuild_note_tags(&tx, id, tags)?;
        rebuild_note_links(&tx, id, links);
    }

    tx.commit()?;
    Ok(report)
}

/// 查询笔记当前标签（按名排序，与 manifest 生成口径一致）。
fn query_note_tags(tx: &rusqlite::Transaction<'_>, note_id: &str) -> Vec<String> {
    let mut stmt = match tx.prepare(
        "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
         WHERE nt.note_id = ?1 ORDER BY t.name",
    ) {
        Ok(stmt) => stmt,
        Err(_) => return Vec::new(),
    };
    let rows = stmt.query_map(params![note_id], |row| row.get::<_, String>(0));
    match rows {
        Ok(rows) => rows.filter_map(|r| r.ok()).collect(),
        Err(_) => Vec::new(),
    }
}

/// note_tags 全量替换：先清后插，标签按名 upsert（与 notes::service 一致）。
fn rebuild_note_tags(
    tx: &rusqlite::Transaction<'_>,
    note_id: &str,
    tags: &[String],
) -> AppResult<()> {
    tx.execute("DELETE FROM note_tags WHERE note_id = ?1", params![note_id])?;
    for tag in tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            continue;
        }
        tx.execute(
            "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
            params![trimmed],
        )?;
        let tag_id: i64 = tx.query_row(
            "SELECT id FROM tags WHERE name = ?1",
            params![trimmed],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO note_tags (note_id, tag_id) VALUES (?1, ?2)",
            params![note_id, tag_id],
        )?;
    }
    Ok(())
}

/// note_links 全量替换：只保留目标 uuid 已存在于 notes 表的记录
/// （与 notes::service::insert_links 的口径一致；在第二遍执行，
/// 同批插入的链接目标此时已可见）。
fn rebuild_note_links(tx: &rusqlite::Transaction<'_>, note_id: &str, links: &[String]) {
    let _ = tx.execute(
        "DELETE FROM note_links WHERE source_id = ?1",
        params![note_id],
    );
    for target in links {
        let target = target.trim().to_lowercase();
        if uuid::Uuid::parse_str(&target).is_err() {
            continue;
        }
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM notes WHERE id = ?1)",
                params![target],
                |row| row.get(0),
            )
            .unwrap_or(false);
        if exists {
            let _ = tx.execute(
                "INSERT OR IGNORE INTO note_links (source_id, target_id) VALUES (?1, ?2)",
                params![note_id, target],
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;

    const NOTE_A: &str = "notes/11111111-2222-4333-8444-555555555555.md";
    const ID_A: &str = "11111111-2222-4333-8444-555555555555";
    const NOTE_B: &str = "notes/22222222-3333-4ccc-8ddd-444444444444.md";
    const ID_B: &str = "22222222-3333-4ccc-8ddd-444444444444";
    const RES_A: &str = "resources/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png";

    fn setup() -> (Connection, tempfile::TempDir) {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        let dir = tempfile::tempdir().unwrap();
        (conn, dir)
    }

    fn note_entry(path: &str, title: &str, tags: &[&str], links: &[&str]) -> ManifestEntry {
        ManifestEntry {
            path: path.to_string(),
            sha256: "abc".to_string(),
            mtime_ms: 1,
            size_bytes: None,
            tombstone: false,
            meta: Some(EntryMeta::Note {
                title: title.to_string(),
                kind: "card".to_string(),
                status: "draft".to_string(),
                tags: tags.iter().map(|t| t.to_string()).collect(),
                links: links.iter().map(|t| t.to_string()).collect(),
                char_count: 10,
                properties: vec![],
            }),
        }
    }

    fn tombstone(path: &str) -> ManifestEntry {
        ManifestEntry {
            path: path.to_string(),
            sha256: "abc".to_string(),
            mtime_ms: 1,
            size_bytes: None,
            tombstone: true,
            meta: None,
        }
    }

    fn resource_entry(path: &str, name: &str) -> ManifestEntry {
        resource_entry_with_url(path, name, "")
    }

    fn resource_entry_with_url(path: &str, name: &str, url: &str) -> ManifestEntry {
        ManifestEntry {
            path: path.to_string(),
            sha256: "hash".to_string(),
            mtime_ms: 1,
            size_bytes: None,
            tombstone: false,
            meta: Some(EntryMeta::Resource {
                name: name.to_string(),
                category: "image".to_string(),
                description: "备注".to_string(),
                mime_type: "image/png".to_string(),
                tags: vec![],
                url: url.to_string(),
            }),
        }
    }

    fn db_note_row(conn: &Connection, id: &str) -> Option<(String, String, String, i64)> {
        conn.query_row(
            "SELECT title, kind, status, save_version FROM notes WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .ok()
    }

    fn db_tags(conn: &Connection, id: &str) -> Vec<String> {
        let mut stmt = conn
            .prepare(
                "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
                 WHERE nt.note_id = ?1 ORDER BY t.name",
            )
            .unwrap();
        let rows = stmt
            .query_map(params![id], |r| r.get::<_, String>(0))
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    fn db_links(conn: &Connection, id: &str) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT target_id FROM note_links WHERE source_id = ?1 ORDER BY target_id")
            .unwrap();
        let rows = stmt
            .query_map(params![id], |r| r.get::<_, String>(0))
            .unwrap();
        rows.map(|r| r.unwrap()).collect()
    }

    #[test]
    fn inserts_missing_notes_and_rebuilds_tags_links() {
        let (mut conn, _dir) = setup();
        // 链接目标先存在
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES (?1, 'card', '目标笔记', 'draft', 1, 'x', 'x')",
            params![ID_B],
        )
        .unwrap();

        let entries = vec![note_entry(NOTE_A, "新来的", &["甲", "乙"], &[ID_B, ID_A])];
        let resources_dir = Path::new("unused");
        let report = reconcile(&mut conn, &entries, resources_dir).unwrap();

        assert_eq!(report.notes_inserted, vec![ID_A.to_string()]);
        assert!(report.errors.is_empty());
        assert_eq!(
            db_note_row(&conn, ID_A),
            Some((
                "新来的".to_string(),
                "card".to_string(),
                "draft".to_string(),
                1
            ))
        );
        assert_eq!(
            db_tags(&conn, ID_A),
            vec!["乙".to_string(), "甲".to_string()]
        );
        // 只保留库内存在的链接目标（口径与 notes::service 一致：自身链接合法保留）
        assert_eq!(
            db_links(&conn, ID_A),
            vec![ID_A.to_string(), ID_B.to_string()]
        );
    }

    #[test]
    fn link_to_target_inserted_later_in_same_batch_is_resolved() {
        let (mut conn, _dir) = setup();
        // 两条笔记同一批插入：A 链接 B（B 在 A 之后写入）
        let entries = vec![
            note_entry(NOTE_A, "源", &[], &[ID_B]),
            note_entry(NOTE_B, "目标", &[], &[]),
        ];
        let report = reconcile(&mut conn, &entries, Path::new("unused")).unwrap();
        assert_eq!(report.notes_inserted.len(), 2);
        assert_eq!(db_links(&conn, ID_A), vec![ID_B.to_string()]);
    }

    #[test]
    fn updates_changed_meta_and_preserves_save_version() {
        let (mut conn, _dir) = setup();
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES (?1, 'card', '旧标题', 'draft', 7, 'x', 'x')",
            params![ID_A],
        )
        .unwrap();
        conn.execute("INSERT INTO tags (id, name) VALUES (1, '旧标签')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO note_tags (note_id, tag_id) VALUES (?1, 1)",
            params![ID_A],
        )
        .unwrap();

        let entries = vec![note_entry(NOTE_A, "新标题", &["新标签"], &[])];
        let report = reconcile(&mut conn, &entries, Path::new("unused")).unwrap();
        assert_eq!(report.notes_updated, vec![ID_A.to_string()]);
        assert_eq!(
            db_note_row(&conn, ID_A),
            Some((
                "新标题".to_string(),
                "card".to_string(),
                "draft".to_string(),
                7
            ))
        );
        assert_eq!(db_tags(&conn, ID_A), vec!["新标签".to_string()]);

        // 一致的条目不再触发 UPDATE
        let report2 = reconcile(&mut conn, &entries, Path::new("unused")).unwrap();
        assert!(report2.notes_updated.is_empty());
        assert!(report2.notes_inserted.is_empty());
    }

    #[test]
    fn deletes_rows_for_tombstones_with_cascade() {
        let (mut conn, _dir) = setup();
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES (?1, 'card', '待删', 'draft', 1, 'x', 'x')",
            params![ID_A],
        )
        .unwrap();
        conn.execute("INSERT INTO tags (id, name) VALUES (1, 't')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO note_tags (note_id, tag_id) VALUES (?1, 1)",
            params![ID_A],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO note_revisions (note_id, version, summary, detail, title_snapshot, char_count, created_at) \
             VALUES (?1, 1, 's', '', '待删', 3, 'x')",
            params![ID_A],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO resources (id, name, stored_name, extension, mime_type, size_bytes, sha256, \
             category, description, created_at, updated_at) \
             VALUES (?1, '样例', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png', 'png', 'image/png', \
             4, 'aa', 'image', '', 'x', 'x')",
            params!["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"],
        )
        .unwrap();

        let entries = vec![tombstone(NOTE_A), tombstone(RES_A)];
        let report = reconcile(&mut conn, &entries, Path::new("unused")).unwrap();
        assert_eq!(report.notes_deleted, vec![ID_A.to_string()]);
        assert_eq!(
            report.resources_deleted,
            vec!["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".to_string()]
        );
        assert!(db_note_row(&conn, ID_A).is_none());
        assert_eq!(db_tags(&conn, ID_A), Vec::<String>::new());
        let revisions: i64 = conn
            .query_row("SELECT COUNT(*) FROM note_revisions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(revisions, 0);
        let resources: i64 = conn
            .query_row("SELECT COUNT(*) FROM resources", [], |r| r.get(0))
            .unwrap();
        assert_eq!(resources, 0);
    }

    #[test]
    fn upserts_resource_rows_with_size_from_disk() {
        let (mut conn, dir) = setup();
        let resources_dir = dir.path();
        let stored = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png";
        std::fs::write(resources_dir.join(stored), b"0123456789").unwrap();

        // 新插入（含 conflict- 前缀副本 id 提取）
        let entries = vec![resource_entry(RES_A, "样例")];
        let report = reconcile(&mut conn, &entries, resources_dir).unwrap();
        assert_eq!(
            report.resources_inserted,
            vec!["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".to_string()]
        );
        let (name, size, sha): (String, i64, String) = conn
            .query_row(
                "SELECT name, size_bytes, sha256 FROM resources WHERE id = ?1",
                params!["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(name, "样例");
        assert_eq!(size, 10);
        assert_eq!(sha, "hash");

        // 更新名称
        let entries = vec![resource_entry(RES_A, "改名")];
        let report = reconcile(&mut conn, &entries, resources_dir).unwrap();
        assert_eq!(
            report.resources_updated,
            vec!["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".to_string()]
        );

        // 一致时不动
        let report2 = reconcile(&mut conn, &entries, resources_dir).unwrap();
        assert!(report2.resources_updated.is_empty());
    }

    #[test]
    fn conflict_copy_resource_gets_fresh_row() {
        let (mut conn, dir) = setup();
        let resources_dir = dir.path();
        let copy_path = "resources/conflict-33333333-4444-4ddd-8eee-555555555555.png";
        std::fs::write(
            resources_dir.join("conflict-33333333-4444-4ddd-8eee-555555555555.png"),
            b"data",
        )
        .unwrap();
        let entries = vec![resource_entry(copy_path, "样例（冲突副本）")];
        let report = reconcile(&mut conn, &entries, resources_dir).unwrap();
        assert_eq!(
            report.resources_inserted,
            vec!["33333333-4444-4ddd-8eee-555555555555".to_string()]
        );
        let stored: String = conn
            .query_row(
                "SELECT stored_name FROM resources WHERE id = ?1",
                params!["33333333-4444-4ddd-8eee-555555555555"],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, "conflict-33333333-4444-4ddd-8eee-555555555555.png");
    }

    #[test]
    fn web_carrier_entry_builds_row_with_url_and_conflict_copy_tolerates() {
        let (mut conn, dir) = setup();
        let resources_dir = dir.path();
        let id = "77777777-8888-4ccc-8ddd-999999999999";
        let stored = format!("{id}.web");
        let carrier = br#"{"url":"https://cloud.example.com","version":1}"#;
        std::fs::write(resources_dir.join(&stored), carrier).unwrap();

        // web 载体条目 → 建行并写入 url
        let entries = vec![resource_entry_with_url(
            &format!("resources/{stored}"),
            "云端网页",
            "https://cloud.example.com",
        )];
        let report = reconcile(&mut conn, &entries, resources_dir).unwrap();
        assert_eq!(report.resources_inserted, vec![id.to_string()]);
        assert!(report.errors.is_empty());
        let (row_url, extension, size): (String, String, i64) = conn
            .query_row(
                "SELECT url, extension, size_bytes FROM resources WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(row_url, "https://cloud.example.com");
        assert_eq!(extension, "web");
        assert_eq!(size, carrier.len() as i64);

        // url 变化触发 UPDATE；一致则跳过
        let changed = vec![resource_entry_with_url(
            &format!("resources/{stored}"),
            "云端网页",
            "https://changed.example.com",
        )];
        let report = reconcile(&mut conn, &changed, resources_dir).unwrap();
        assert_eq!(report.resources_updated, vec![id.to_string()]);
        let again = reconcile(&mut conn, &changed, resources_dir).unwrap();
        assert!(again.resources_updated.is_empty());

        // conflict-*.web 副本：按现有容错路径解析建行，不 panic
        let copy_id = "88888888-9999-4ccc-8ddd-aaaaaaaaaaaa";
        let copy_path = format!("resources/conflict-{copy_id}.web");
        std::fs::write(resources_dir.join(&format!("conflict-{copy_id}.web")), b"{}").unwrap();
        let copies = vec![resource_entry_with_url(&copy_path, "网页（冲突副本）", "")];
        let report = reconcile(&mut conn, &copies, resources_dir).unwrap();
        assert_eq!(report.resources_inserted, vec![copy_id.to_string()]);
        assert!(report.errors.is_empty());
    }

    #[test]
    fn conflict_copy_note_extracts_uuid_prefix() {
        let (mut conn, _dir) = setup();
        let copy_path = "notes/33333333-4444-4ddd-8eee-555555555555.conflict-1700000000000.md";
        let entries = vec![note_entry(copy_path, "副本", &[], &[])];
        let report = reconcile(&mut conn, &entries, Path::new("unused")).unwrap();
        assert_eq!(
            report.notes_inserted,
            vec!["33333333-4444-4ddd-8eee-555555555555".to_string()]
        );
    }

    #[test]
    fn invalid_entries_are_isolated_into_errors() {
        let (mut conn, _dir) = setup();
        let mut bad_kind = note_entry(NOTE_A, "类型错", &[], &[]);
        if let Some(EntryMeta::Note { kind, .. }) = bad_kind.meta.as_mut() {
            *kind = "unknown".to_string();
        }
        let mut bad_path = note_entry("notes/not-a-uuid.md", "坏路径", &[], &[]);
        let _ = &mut bad_path;
        let good = note_entry(NOTE_B, "好的", &[], &[]);

        let report =
            reconcile(&mut conn, &[bad_kind, bad_path, good], Path::new("unused")).unwrap();
        assert_eq!(report.notes_inserted, vec![ID_B.to_string()]);
        assert_eq!(
            report.errors.len(),
            2,
            "坏类型与坏路径各自报告: {:?}",
            report.errors
        );
    }

    #[test]
    fn bare_files_without_meta_are_ignored() {
        let (mut conn, _dir) = setup();
        let bare = ManifestEntry {
            path: NOTE_A.to_string(),
            sha256: "abc".to_string(),
            mtime_ms: 1,
            size_bytes: None,
            tombstone: false,
            meta: None,
        };
        let report = reconcile(&mut conn, &[bare], Path::new("unused")).unwrap();
        assert!(report.notes_inserted.is_empty());
        assert!(report.errors.is_empty());
        assert!(db_note_row(&conn, ID_A).is_none());
    }

    #[test]
    fn flowcharts_entries_skip_db_reconcile() {
        // 流程图文档自包含（meta=None），调和阶段只做文件确认、不触碰 SQLite
        let (mut conn, _dir) = setup();
        let flow = ManifestEntry {
            path: "flowcharts/用户流程.md".to_string(),
            sha256: "abc".to_string(),
            mtime_ms: 1,
            size_bytes: None,
            tombstone: false,
            meta: None,
        };
        let report = reconcile(&mut conn, &[flow], Path::new("unused")).unwrap();
        assert!(report.notes_inserted.is_empty());
        assert!(report.resources_inserted.is_empty());
        assert!(report.errors.is_empty());
        let notes_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        let resources_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM resources", [], |r| r.get(0))
            .unwrap();
        assert_eq!((notes_rows, resources_rows), (0, 0));
    }

    #[test]
    fn templates_entries_skip_db_reconcile() {
        // 笔记模板自包含（meta=None），调和阶段不触碰 SQLite（与流程图同款）
        let (mut conn, _dir) = setup();
        let live = ManifestEntry {
            path: "templates/读书笔记模板.md".to_string(),
            sha256: "abc".to_string(),
            mtime_ms: 1,
            size_bytes: None,
            tombstone: false,
            meta: None,
        };
        let tombstoned = ManifestEntry {
            size_bytes: None,
            tombstone: true,
            ..live.clone()
        };
        let report = reconcile(&mut conn, &[live, tombstoned], Path::new("unused")).unwrap();
        assert!(report.notes_inserted.is_empty());
        assert!(report.resources_inserted.is_empty());
        assert!(report.notes_deleted.is_empty());
        assert!(report.resources_deleted.is_empty());
        assert!(report.errors.is_empty());
        let notes_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        let resources_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM resources", [], |r| r.get(0))
            .unwrap();
        assert_eq!((notes_rows, resources_rows), (0, 0));
    }
}
