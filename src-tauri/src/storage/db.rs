//! SQLite 连接与顺序迁移（design.md §3/§4）。

use std::path::Path;

use rusqlite::Connection;

use super::schema::{
    SCHEMA_V1, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4,
    SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9,
};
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

/// 迁移清单：`(版本号, 脚本)`，按版本升序。
fn migrations() -> &'static [(i64, &'static str)] {
    &[
        (1, SCHEMA_V1),
        (2, SCHEMA_V2),
        (3, SCHEMA_V3),
        (4, SCHEMA_V4),
        (5, SCHEMA_V5),
        (6, SCHEMA_V6),
        (7, SCHEMA_V7),
        (8, SCHEMA_V8),
        (9, SCHEMA_V9),
        (10, SCHEMA_V10),
        (11, SCHEMA_V11),
        (12, SCHEMA_V12),
        (13, SCHEMA_V13),
    ]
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
        assert_eq!(version, 13);

        let table_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN \
                 ('notes','tags','note_tags','properties','note_property_values','note_links',\
                 'saved_views','pending_file_operations','resources','note_revisions','schema_version',\
                 'app_settings','canvas_items','canvases','canvas_strokes',\
                 'pipelines','pipeline_runs','note_resource_links')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(table_count, 18);
    }

    #[test]
    fn migration_v2_upgrades_existing_v1_database() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);")
            .unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();

        let v1: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v1, 1);

        run_migrations(&conn).unwrap();
        run_migrations(&conn).unwrap();

        let v_latest: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v_latest, 13);

        let resources_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'resources')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(resources_exists);

        let canvas_items_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canvas_items')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(canvas_items_exists);

        let canvases_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canvases')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(canvases_exists);

        let (default_tags_json, default_status): (String, String) = conn
            .query_row(
                "SELECT tags_json, status FROM canvases WHERE id = '00000000-0000-4000-8000-000000000001'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(default_tags_json, "[]");
        assert_eq!(default_status, "draft");

        let revisions_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_revisions')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(revisions_exists);
    }

    #[test]
    fn migration_v3_creates_note_revisions_and_cascades() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        run_migrations(&conn).unwrap();

        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('n1', 'card', 't', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO note_revisions (note_id, version, summary, detail, title_snapshot, char_count, created_at) \
             VALUES ('n1', 1, '创建卡片', '初始版本', 't', 10, 'x')",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM notes WHERE id = 'n1'", [])
            .unwrap();

        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM note_revisions", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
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
            .execute(
                "INSERT INTO note_tags (note_id, tag_id) VALUES ('missing', 1)",
                [],
            )
            .unwrap_err();
        assert_eq!(
            bad.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );

        // 删除笔记级联清理关联
        conn.execute("DELETE FROM notes WHERE id = 'a'", [])
            .unwrap();
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM note_tags", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn migration_v4_allows_table_kind_and_preserves_existing_data() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);")
            .unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.execute_batch(SCHEMA_V2).unwrap();
        conn.execute_batch(SCHEMA_V3).unwrap();

        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('c1', 'card', '既有卡片', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute("INSERT INTO tags (name) VALUES ('t1')", [])
            .unwrap();
        conn.execute(
            "INSERT INTO note_tags (note_id, tag_id) VALUES ('c1', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO note_links (source_id, target_id) VALUES ('c1', 'missing')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO note_revisions (note_id, version, summary, detail, title_snapshot, char_count, created_at) \
             VALUES ('c1', 1, '创建卡片', '初始', '既有卡片', 5, 'x')",
            [],
        )
        .unwrap();

        run_migrations(&conn).unwrap();
        let ver: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, 13);

        // 允许插入同级 table 类型，同时拒绝非法类型
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('t1', 'table', '测试表格', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();
        let bad = conn
            .execute(
                "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
                 VALUES ('bad', 'invalid', 'x', 'draft', 1, 'x', 'x')",
                [],
            )
            .unwrap_err();
        assert_eq!(
            bad.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );

        // 已有行及子表外键级联仍然完整有效
        let tag_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM note_tags WHERE note_id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tag_count, 1);

        conn.execute("DELETE FROM notes WHERE id = 'c1'", [])
            .unwrap();
        let left_tags: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM note_tags WHERE note_id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let left_revs: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM note_revisions WHERE note_id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left_tags, 0);
        assert_eq!(left_revs, 0);
    }

    // 迁移 v7 专测（多画布 D2）：v6 形状库手工造数据 → 升级 →
    // 存量画布项全部归入默认画布且几何原样保留，零丢失；
    // 唯一索引按画布分桶、canvas_id 外键 CASCADE 同步生效。
    #[test]
    fn migration_v7_migrates_canvas_items_to_default_canvas_without_loss() {
        use crate::storage::schema::DEFAULT_CANVAS_ID;

        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);")
            .unwrap();
        for script in [
            SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6,
        ] {
            conn.execute_batch(script).unwrap();
        }

        // v6 形状库：一张笔记 + 画布上的一张引用卡片与一个组框（canvas_id 恒 0）
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('n1', 'card', '存量卡片', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO canvas_items (id, canvas_id, item_type, note_id, title, \
             x, y, width, height, z, created_at, updated_at) \
             VALUES ('i1', 0, 'note', 'n1', '存量卡片', 1.5, -2.5, 320, 200, 3, 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO canvas_items (id, canvas_id, item_type, title, \
             x, y, width, height, z, color, created_at, updated_at) \
             VALUES ('g1', 0, 'group', '存量组', 0, 0, 280, 160, 0, 'blue', 'x', 'x')",
            [],
        )
        .unwrap();

        run_migrations(&conn).unwrap();

        let ver: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, 13);

        // 默认画布存在，名为「画布」，id 与常量一致（校验脚本字面量未漂移）
        let (default_id, default_name): (String, String) = conn
            .query_row("SELECT id, name FROM canvases", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap();
        assert_eq!(default_name, "画布");
        assert_eq!(default_id, DEFAULT_CANVAS_ID);

        // 存量项全部归入默认画布，几何 / 类型原样保留
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM canvas_items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 2);
        let (canvas_of_i1, x1, z1): (String, f64, f64) = conn
            .query_row(
                "SELECT canvas_id, x, z FROM canvas_items WHERE id = 'i1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(canvas_of_i1, DEFAULT_CANVAS_ID);
        assert_eq!((x1, z1), (1.5, 3.0));
        let canvas_of_g1: String = conn
            .query_row(
                "SELECT canvas_id FROM canvas_items WHERE id = 'g1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(canvas_of_g1, DEFAULT_CANVAS_ID);

        // 唯一索引按画布分桶：同笔记可进新画布一份，同画布重复被拒
        conn.execute(
            "INSERT INTO canvases (id, name, created_at, updated_at) \
             VALUES ('c2', '第二张', 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO canvas_items (id, canvas_id, item_type, note_id, title, created_at, updated_at) \
             VALUES ('i2', 'c2', 'note', 'n1', '存量卡片', 'x', 'x')",
            [],
        )
        .unwrap();
        let dup = conn
            .execute(
                "INSERT INTO canvas_items (id, canvas_id, item_type, note_id, title, created_at, updated_at) \
                 VALUES ('i3', 'c2', 'note', 'n1', '重复', 'x', 'x')",
                [],
            )
            .unwrap_err();
        assert_eq!(
            dup.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );

        // canvas_id 外键 CASCADE：删画布级联清空其项，默认画布不受影响
        conn.execute("DELETE FROM canvases WHERE id = 'c2'", [])
            .unwrap();
        let left_on_c2: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM canvas_items WHERE canvas_id = 'c2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let total_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM canvas_items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left_on_c2, 0);
        assert_eq!(total_after, 2);
    }

    // 迁移 v8 专测（白板手绘层 R1 / design.md §3）：v7 形状库 → v8 增量建表，
    // 既有画布与画布项零丢失；kind CHECK / canvas_id 外键 / 删画布级联清空笔画生效。
    #[test]
    fn migration_v8_adds_canvas_strokes_and_upgrades_v7_losslessly() {
        use crate::storage::schema::DEFAULT_CANVAS_ID;

        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);")
            .unwrap();
        for script in [
            SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7,
        ] {
            conn.execute_batch(script).unwrap();
        }

        // v7 形状库：一条笔记 + 默认画布上的一张引用卡片 + 一张额外画布
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('n1', 'card', '存量卡片', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO canvas_items (id, canvas_id, item_type, note_id, title, created_at, updated_at) \
             VALUES ('i1', ?1, 'note', 'n1', '存量卡片', 'x', 'x')",
            rusqlite::params![DEFAULT_CANVAS_ID],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO canvases (id, name, created_at, updated_at) \
             VALUES ('c2', '第二张', 'x', 'x')",
            [],
        )
        .unwrap();

        run_migrations(&conn).unwrap();
        run_migrations(&conn).unwrap(); // 幂等

        let ver: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, 13);

        // 表与索引存在
        let table_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' \
                 AND name = 'canvas_strokes')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(table_exists);
        let index_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' \
                 AND name = 'idx_canvas_strokes_canvas')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(index_exists);

        // v7 数据无损：画布 2 张、画布项 1 条原样保留
        let canvases: i64 = conn
            .query_row("SELECT COUNT(*) FROM canvases", [], |r| r.get(0))
            .unwrap();
        let items: i64 = conn
            .query_row("SELECT COUNT(*) FROM canvas_items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(canvases, 2);
        assert_eq!(items, 1);

        // 插入 path / text 笔画正常（列默认值生效）
        conn.execute(
            "INSERT INTO canvas_strokes \
             (id, canvas_id, kind, points_json, created_at, updated_at) \
             VALUES ('s1', ?1, 'path', '[[1.5,-2.5],[3.0,4.0]]', 'x', 'x')",
            rusqlite::params![DEFAULT_CANVAS_ID],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO canvas_strokes \
             (id, canvas_id, kind, color, width, text, created_at, updated_at) \
             VALUES ('s2', 'c2', 'text', '#0f766e', 16, '你好', 'x', 'x')",
            [],
        )
        .unwrap();
        let (color, width, z): (String, f64, f64) = conn
            .query_row(
                "SELECT color, width, z FROM canvas_strokes WHERE id = 's1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!((color.as_str(), width, z), ("#1f2937", 2.0, 0.0));

        // kind CHECK 约束：非法类型拒绝
        let bad_kind = conn
            .execute(
                "INSERT INTO canvas_strokes (id, canvas_id, kind, created_at, updated_at) \
                 VALUES ('bad', ?1, 'line', 'x', 'x')",
                rusqlite::params![DEFAULT_CANVAS_ID],
            )
            .unwrap_err();
        assert_eq!(
            bad_kind.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );

        // canvas_id 外键：未知画布拒绝
        let bad_fk = conn
            .execute(
                "INSERT INTO canvas_strokes (id, canvas_id, kind, created_at, updated_at) \
                 VALUES ('bad2', 'ghost', 'path', 'x', 'x')",
                [],
            )
            .unwrap_err();
        assert_eq!(
            bad_fk.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );

        // 删画布级联清空其笔画，默认画布不受影响
        conn.execute("DELETE FROM canvases WHERE id = 'c2'", [])
            .unwrap();
        let left_c2: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM canvas_strokes WHERE canvas_id = 'c2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let left_default: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM canvas_strokes WHERE canvas_id = ?1",
                rusqlite::params![DEFAULT_CANVAS_ID],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left_c2, 0);
        assert_eq!(left_default, 1);
    }

    // 迁移 v9 专测（流程管道 PRD D8）：v8 形状库 → v9 增量建两表，
    // 既有数据零丢失；name UNIQUE / status CHECK / pipeline_id 无外键（删管道历史仍列）生效。
    #[test]
    fn migration_v9_adds_pipeline_tables_and_upgrades_v8_losslessly() {
        use crate::storage::schema::DEFAULT_CANVAS_ID;

        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);")
            .unwrap();
        for script in [
            SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8,
        ] {
            conn.execute_batch(script).unwrap();
        }

        // v8 形状库：一条笔记 + 默认画布上一张引用卡片
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('n1', 'card', '存量卡片', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO canvas_items (id, canvas_id, item_type, note_id, title, created_at, updated_at) \
             VALUES ('i1', ?1, 'note', 'n1', '存量卡片', 'x', 'x')",
            rusqlite::params![DEFAULT_CANVAS_ID],
        )
        .unwrap();

        run_migrations(&conn).unwrap();
        run_migrations(&conn).unwrap(); // 幂等

        let ver: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, 13);

        // 两表与索引存在
        for name in ["pipelines", "pipeline_runs"] {
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                    rusqlite::params![name],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(exists, "{name} 表应存在");
        }
        let index_exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'index' \
                 AND name = 'idx_pipeline_runs_created_at')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(index_exists);

        // v8 数据无损
        let items: i64 = conn
            .query_row("SELECT COUNT(*) FROM canvas_items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(items, 1);

        // pipelines 正常插入；name UNIQUE 生效
        conn.execute(
            "INSERT INTO pipelines (id, name, steps_json, created_at, updated_at) \
             VALUES ('p1', '读书管道', '[]', 'x', 'x')",
            [],
        )
        .unwrap();
        let dup_name = conn
            .execute(
                "INSERT INTO pipelines (id, name, steps_json, created_at, updated_at) \
                 VALUES ('p2', '读书管道', '[]', 'x', 'x')",
                [],
            )
            .unwrap_err();
        assert_eq!(
            dup_name.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );

        // pipeline_runs：合法状态插入；非法状态被 CHECK 拒绝
        conn.execute(
            "INSERT INTO pipeline_runs \
             (id, pipeline_id, pipeline_name, status, total_files, created_at) \
             VALUES ('r1', 'p1', '读书管道', 'running', 3, 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE pipeline_runs SET status = 'done', ok_files = 3, finished_at = 'y' \
             WHERE id = 'r1'",
            [],
        )
        .unwrap();
        let bad_status = conn
            .execute(
                "INSERT INTO pipeline_runs \
                 (id, pipeline_id, pipeline_name, status, created_at) \
                 VALUES ('bad', 'p1', '读书管道', 'cancelled', 'x')",
                [],
            )
            .unwrap_err();
        assert_eq!(
            bad_status.sqlite_error_code(),
            Some(rusqlite::ErrorCode::ConstraintViolation)
        );

        // pipeline_id 无外键：指向不存在的管道也允许插入（删管道后历史仍列）
        conn.execute(
            "INSERT INTO pipeline_runs \
             (id, pipeline_id, pipeline_name, status, created_at) \
             VALUES ('r2', 'ghost', '快照名', 'failed', 'x')",
            [],
        )
        .unwrap();
        conn.execute("DELETE FROM pipelines WHERE id = 'p1'", [])
            .unwrap();
        let runs_left: i64 = conn
            .query_row("SELECT COUNT(*) FROM pipeline_runs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(runs_left, 2, "删管道后运行历史仍保留");
    }

    #[test]
    fn migration_v11_adds_resource_tags_and_note_resource_links() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);")
            .unwrap();
        for script in [
            SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8,
            SCHEMA_V9, SCHEMA_V10,
        ] {
            conn.execute_batch(script).unwrap();
        }

        // v10 存量资料与笔记
        conn.execute(
            "INSERT INTO resources \
             (id, name, stored_name, extension, mime_type, size_bytes, sha256, category, description, created_at, updated_at) \
             VALUES ('r1', 'paper.pdf', 'r1.pdf', 'pdf', 'application/pdf', 12, 'abc', 'document', '', 'x', 'x')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('n1', 'card', '笔记一', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();

        run_migrations(&conn).unwrap();
        run_migrations(&conn).unwrap(); // 幂等

        let ver: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, 13);

        let tags_json: String = conn
            .query_row("SELECT tags_json FROM resources WHERE id = 'r1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(tags_json, "[]");

        conn.execute(
            "INSERT INTO note_resource_links (source_id, resource_id) VALUES ('n1', 'r1')",
            [],
        )
        .unwrap();

        // 删除资料后保留链接记录（便于显示资料已删除的失效链接）
        conn.execute("DELETE FROM resources WHERE id = 'r1'", [])
            .unwrap();
        let after_del_res: i64 = conn
            .query_row("SELECT COUNT(*) FROM note_resource_links", [], |r| r.get(0))
            .unwrap();
        assert_eq!(after_del_res, 1);

        // 删除笔记后级联清理链接记录
        conn.execute("DELETE FROM notes WHERE id = 'n1'", [])
            .unwrap();
        let after_del_note: i64 = conn
            .query_row("SELECT COUNT(*) FROM note_resource_links", [], |r| r.get(0))
            .unwrap();
        assert_eq!(after_del_note, 0);
    }

    #[test]
    fn migration_v12_adds_note_properties_json() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);")
            .unwrap();
        for script in [
            SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8,
            SCHEMA_V9, SCHEMA_V10, SCHEMA_V11,
        ] {
            conn.execute_batch(script).unwrap();
        }
        conn.execute(
            "INSERT INTO notes (id, kind, title, status, save_version, created_at, updated_at) \
             VALUES ('n1', 'long', '存量笔记', 'draft', 1, 'x', 'x')",
            [],
        )
        .unwrap();

        run_migrations(&conn).unwrap();
        run_migrations(&conn).unwrap(); // 幂等

        let ver: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, 13);

        let props_json: String = conn
            .query_row(
                "SELECT properties_json FROM notes WHERE id = 'n1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(props_json, "[]");
    }
}
