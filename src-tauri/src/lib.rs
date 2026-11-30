//! Tauri 应用入口：Builder、managed state、setup（建目录 → 迁移 → 恢复）。

mod commands;
mod error;
mod jobs;
mod knowledge;
mod notes;
mod storage;

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use rusqlite::Connection;
use tauri::Manager;

use notes::model::RecoveryReport;
use storage::db;

/// 单库单连接，写串行（ARCHITECTURE.md §3「每个库串行处理写入」）。
pub struct Db(pub Mutex<Connection>);

/// 库目录布局：root 下 `notes/` 正文目录与 `qynote.db`。
#[derive(Clone)]
pub struct LibraryPaths {
    pub root: PathBuf,
    pub notes_dir: PathBuf,
    pub db_path: PathBuf,
}

/// 启动恢复结果，供 `get_recovery_report` 查询（design.md §6）。
pub struct RecoveryState(pub Mutex<RecoveryReport>);

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            // 库根：app_data_dir()/QYNote（design.md §4）
            let data_dir = app.path().app_data_dir()?;
            let root = data_dir.join("QYNote");
            let notes_dir = root.join("notes");
            let db_path = root.join("qynote.db");
            fs::create_dir_all(&notes_dir)?;

            // 打开连接并跑迁移
            let conn = db::open_connection(&db_path)?;
            db::run_migrations(&conn)?;

            // 启动恢复：同步执行（库小、量少），结果存入 state。
            // 恢复失败不阻断启动，错误进入报告由前端展示。
            let mut conn = conn;
            let report =
                notes::service::recover_pending_operations(&mut conn, &notes_dir).unwrap_or_else(
                    |err| RecoveryReport {
                        errors: vec![format!("启动恢复失败: {err}")],
                        ..RecoveryReport::default()
                    },
                );

            app.manage(Db(Mutex::new(conn)));
            app.manage(LibraryPaths {
                root,
                notes_dir,
                db_path,
            });
            app.manage(RecoveryState(Mutex::new(report)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::notes::create_note,
            commands::notes::list_notes,
            commands::notes::get_note,
            commands::notes::save_note,
            commands::notes::delete_note,
            commands::notes::get_recovery_report,
        ])
        .run(tauri::generate_context!())
        .expect("QYNote 启动失败");
}
