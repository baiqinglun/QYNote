//! SQLite 连接与顺序迁移（design.md §3/§4）。

use std::path::Path;

use rusqlite::Connection;

use super::schema::SCHEMA_V1;
use crate::error::AppResult;

/// 打开（必要时创建）库数据库，并执行每连接 PRAGMA。
pub fn open_connection(db_path: &Path) -> AppResult<Connection> {
    let conn = Connection::open(db_path)?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    Ok(conn)
}

/// 顺序迁移：`schema_version` 记录当前版本，只执行尚未应用的迁移脚本。
pub fn run_migrations(conn: &Connection) -> AppResult<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);")?;
    let current: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_version",
        [],
        |row| row.get(0),
    )?;
    for (version, script) in migrations() {
        if *version > current {
            conn.execute_batch(script)?;
        }
    }
    Ok(())
}

/// 迁移清单：`(版本号, 脚本)`，按版本升序；本期只有 v1。
fn migrations() -> &'static [(i64, &'static str)] {
    &[(1, SCHEMA_V1)]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(dir: &Path) -> Connection {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn
    }

    #[test]
    fn migration_v1_creates_all_tables_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        run_migrations(&conn).unwrap();
        // 再次执行不报错（已应用过的迁移跳过）
        run_migrations(&conn).unwrap();

        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, 1);

        let table_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN \
                 ('notes','tags','note_tags','properties','note_property_values','note_links',\
                 'saved_views','pending_file_operations','schema_version')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(table_count, 9);
    }

    #[test]
    fn foreign_keys_cascade_and_reject_missing_targets() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        run_migrations(&conn).unwrap();

        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('a', 'card', 't', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO tags (name) VALUES ('rust')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO note_tags (note_id, tag_id) VALUES ('a', 1)",
            [],
        )
        .unwrap();

        // 指向不存在笔记的关联被 FK 拒绝
        let bad = conn
            .execute("INSERT INTO note_tags (note_id, tag_id) VALUES ('missing', 1)", [])
            .unwrap_err();
        assert_eq!(bad.sqlite_error_code(), Some(rusqlite::ErrorCode::ConstraintViolation));

        // 删除笔记级联清理关联
        conn.execute("DELETE FROM notes WHERE id = 'a'", []).unwrap();
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM note_tags", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }
}
