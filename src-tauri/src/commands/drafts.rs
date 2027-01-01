//! Device-local crash copies. A new editor session never reuses an old draft.
use std::{fs, io::Write, path::{Path, PathBuf}};
use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;
use crate::{error::{AppError, AppResult}, storage::{files, library::LibraryState}, notes::model::{NoteKind, NoteProperty, NoteStatus}};

#[derive(Deserialize, Serialize)]
#[serde(rename_all="camelCase")]
pub struct Draft {
    key: String,
    note_id: String,
    title: String,
    content: String,
    kind: NoteKind,
    status: NoteStatus,
    tags: Vec<String>,
    properties: Vec<NoteProperty>,
    saved_at: String,
}

fn draft_path(root: &Path, key: &str) -> AppResult<PathBuf> {
    let id = Uuid::parse_str(key).map_err(|_|AppError::InvalidInput("草稿编号无效".into()))?;
    Ok(root.join(".drafts").join(format!("{id}.json")))
}

fn store(root: &Path, key: &str, draft: Option<Draft>) -> AppResult<()> {
    let path = draft_path(root, key)?;
    if let Some(value) = draft {
        if value.key != key {
            return Err(AppError::InvalidInput("草稿编号不匹配".into()));
        }
        fs::create_dir_all(root.join(".drafts"))?;
        let tmp = path.with_extension("tmp");
        let data = serde_json::to_vec(&value).map_err(|e|AppError::Storage(e.to_string()))?;
        files::write_tmp_bytes_fsync(&tmp, &data)?;
        files::replace_file(&tmp, &path)?;
    } else if path.try_exists()? {
        fs::remove_file(path)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn store_draft(library: State<'_, LibraryState>, library_id:String, key:String, draft:Option<Draft>) -> AppResult<()> {
    let rt = super::notes::lock_library(&library)?;
    if library_id != super::notes::library_id(&rt) {
        return Err(AppError::Storage("项目文件夹已切换".into()));
    }
    store(&rt.paths.root, &key, draft)
}

#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub struct DraftList {
    library_id: String,
    items: Vec<Draft>,
    unreadable: usize,
}

#[tauri::command]
pub async fn list_drafts(library: State<'_, LibraryState>) -> AppResult<DraftList> {
    let rt = super::notes::lock_library(&library)?;
    let dir = rt.paths.root.join(".drafts");
    let mut result = DraftList { library_id: super::notes::library_id(&rt), items: vec![], unreadable: 0 };
    if dir.try_exists()? {
        for entry in fs::read_dir(dir)? {
            let entry=entry?;
            let path=entry.path();
            if !entry.file_type()?.is_file() || path.extension().and_then(|x|x.to_str())!=Some("json"){continue;}
            match fs::read(&path).ok().and_then(|bytes|serde_json::from_slice::<Draft>(&bytes).ok()) {
                Some(draft) if draft_path(&rt.paths.root,&draft.key).ok().as_ref()==Some(&path)=>result.items.push(draft),
                _=>result.unreadable+=1,
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn export_draft(folder:String,draft:Draft) -> AppResult<String> {
    let dir=Path::new(&folder);
    if !dir.is_absolute() || !dir.is_dir(){return Err(AppError::InvalidInput("请选择导出目录".into()));}
    let path=dir.join(format!("QYNote-draft-{}.json",Uuid::new_v4()));
    let bytes=serde_json::to_vec_pretty(&draft).map_err(|e|AppError::Storage(e.to_string()))?;
    let mut file=fs::OpenOptions::new().create_new(true).write(true).open(&path)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn draft_roundtrip_and_path_guard() {
        let root=tempfile::tempdir().unwrap();
        let id=Uuid::new_v4().to_string();
        assert!(draft_path(root.path(),"../x").is_err());
        let draft=Draft {key:id.clone(),note_id:id.clone(),title:String::new(),content:"unsaved".into(),kind:NoteKind::Card,status:NoteStatus::Draft,tags:vec![],properties:vec![],saved_at:String::new()};
        store(root.path(),&id,Some(draft)).unwrap();
        let path=draft_path(root.path(),&id).unwrap();
        assert_eq!(serde_json::from_slice::<Draft>(&fs::read(&path).unwrap()).unwrap().content,"unsaved");
        store(root.path(),&id,None).unwrap();
        assert!(!path.exists());
    }
}
