//! Per-prompt files under the synchronized templates directory.
use crate::{
    error::{AppError, AppResult},
    storage::files,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PromptTemplate {
    pub id: String,
    pub name: String,
    pub content: String,
}

fn path(dir: &Path, id: &str) -> AppResult<PathBuf> {
    let uuid = id.strip_prefix("conflict-").unwrap_or(id);
    if uuid::Uuid::parse_str(uuid).is_err() || id.contains('/') || id.contains('\\') {
        return Err(AppError::InvalidInput("提示词模板 ID 无效".into()));
    }
    Ok(dir.join(format!("{id}.md")))
}

pub fn list(dir: &Path) -> AppResult<Vec<PromptTemplate>> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut result = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let file = entry.path();
        if !file.is_file() || file.extension().and_then(|s| s.to_str()) != Some("md") {
            continue;
        }
        let id = file
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or_else(|| AppError::Storage("提示词文件名无效".into()))?;
        path(dir, id)?;
        let mut item: PromptTemplate = serde_json::from_slice(&fs::read(&file)?)
            .map_err(|e| AppError::Storage(format!("读取提示词模板失败: {e}")))?;
        item.id = id.to_string();
        result.push(item);
    }
    result.sort_by(|a, b| a.name.cmp(&b.name).then(a.id.cmp(&b.id)));
    Ok(result)
}

pub fn save(dir: &Path, item: &PromptTemplate, only_if_missing: bool) -> AppResult<()> {
    let target = path(dir, &item.id)?;
    if item.name.trim().is_empty() || item.content.trim().is_empty() {
        return Err(AppError::InvalidInput("模板名称和内容不能为空".into()));
    }
    if only_if_missing && target.exists() {
        return Ok(());
    }
    fs::create_dir_all(dir)?;
    let tmp = target.with_extension("md.tmp");
    let json = serde_json::to_vec(item).map_err(|e| AppError::Storage(e.to_string()))?;
    files::write_tmp_bytes_fsync(&tmp, &json)?;
    files::replace_file(&tmp, &target)?;
    Ok(())
}

pub fn delete(dir: &Path, id: &str) -> AppResult<()> {
    match fs::remove_file(path(dir, id)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn save_list_migrate_and_delete() {
        let dir = tempfile::tempdir().unwrap();
        let item = PromptTemplate {
            id: uuid::Uuid::new_v4().to_string(),
            name: "摘要".into(),
            content: "{{主题}}".into(),
        };
        save(dir.path(), &item, false).unwrap();
        let mut older = item.clone();
        older.content = "旧内容".into();
        save(dir.path(), &older, true).unwrap();
        assert_eq!(list(dir.path()).unwrap()[0].content, "{{主题}}");
        assert!(delete(dir.path(), "../escape").is_err());
        delete(dir.path(), &item.id).unwrap();
        assert!(list(dir.path()).unwrap().is_empty());
    }
}
