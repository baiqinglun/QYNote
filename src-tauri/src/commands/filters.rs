//! 已保存笔记筛选器配置命令：`app_settings(saved_filters)` 单键 JSON 数组读写，
//! 随项目文件夹切换迁移与恢复。

use rusqlite::Connection;
use serde_json::{json, Value};
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::storage::library::{LibraryRuntime, LibraryState};
use crate::sync::config::{get_setting, save_setting};

/// `app_settings` 中已保存筛选器的键。
pub const SAVED_FILTERS_SETTINGS_KEY: &str = "saved_filters";

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))
}

/// 从 `app_settings` 读取筛选器列表；缺失、损坏或非数组时回退空数组。
pub fn load_saved_filters(conn: &Connection) -> Value {
    get_setting(conn, SAVED_FILTERS_SETTINGS_KEY)
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|val| val.is_array())
        .unwrap_or_else(|| json!([]))
}

/// 持久化筛选器列表（校验为 JSON 数组后写入 `app_settings`）。
pub fn persist_saved_filters(conn: &Connection, filters: &Value) -> AppResult<Value> {
    if !filters.is_array() {
        return Err(AppError::InvalidInput("筛选器数据必须是数组".to_string()));
    }
    let serialized = serde_json::to_string(filters)
        .map_err(|err| AppError::Storage(format!("序列化筛选器配置失败: {err}")))?;
    save_setting(conn, SAVED_FILTERS_SETTINGS_KEY, &serialized)?;
    Ok(filters.clone())
}

#[tauri::command]
pub fn get_saved_filters(state: State<'_, LibraryState>) -> AppResult<Value> {
    let rt = lock_library(&state)?;
    Ok(load_saved_filters(&rt.conn))
}

#[tauri::command]
pub fn save_saved_filters(state: State<'_, LibraryState>, filters: Value) -> AppResult<Value> {
    let rt = lock_library(&state)?;
    persist_saved_filters(&rt.conn, &filters)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::db;

    fn setup(dir: &std::path::Path) -> Connection {
        let conn = Connection::open(dir.join("test.db")).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::run_migrations(&conn).unwrap();
        conn
    }

    #[test]
    fn load_returns_empty_array_when_absent_or_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());
        assert_eq!(load_saved_filters(&conn), json!([]));

        save_setting(&conn, SAVED_FILTERS_SETTINGS_KEY, "{not-json").unwrap();
        assert_eq!(load_saved_filters(&conn), json!([]));

        save_setting(&conn, SAVED_FILTERS_SETTINGS_KEY, r#"{"not":"array"}"#).unwrap();
        assert_eq!(load_saved_filters(&conn), json!([]));
    }

    #[test]
    fn persist_roundtrips_array_and_rejects_non_array() {
        let dir = tempfile::tempdir().unwrap();
        let conn = setup(dir.path());

        let err = persist_saved_filters(&conn, &json!({ "id": "bad" })).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));

        let sample = json!([
            {
                "id": "f1",
                "name": "近期卡片",
                "matchMode": "all",
                "rules": [{ "id": "r1", "field": "kind", "operator": "is", "value": "card" }]
            }
        ]);
        let saved = persist_saved_filters(&conn, &sample).unwrap();
        assert_eq!(saved, sample);
        assert_eq!(load_saved_filters(&conn), sample);
    }
}
