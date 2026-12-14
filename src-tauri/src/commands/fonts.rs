//! 系统字体枚举，供正文排版设置使用。

#[tauri::command]
pub async fn list_system_fonts() -> Result<Vec<String>, crate::error::AppError> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut database = fontdb::Database::new();
        database.load_system_fonts();
        let mut families: Vec<String> = database
            .faces()
            .flat_map(|face| face.families.iter().map(|(name, _)| name.trim().to_owned()))
            .filter(|name| !name.is_empty())
            .collect();
        families.sort_unstable();
        families.dedup();
        families
    })
    .await
    .map_err(|error| crate::error::AppError::Storage(format!("读取系统字体失败: {error}")))
}
