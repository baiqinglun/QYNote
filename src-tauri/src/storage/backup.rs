//! Consistent library snapshots. Callers hold both the sync gate and the library mutex.
//! A backup is published only after its SQLite snapshot and all files have been flushed.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::{DateTime, Local, Utc};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{files, library::LibraryRuntime};
use crate::error::{AppError, AppResult};

const MARKER: &str = "qynote-backup.json";
const PAYLOAD: &str = "library";
const DB: &str = "qynote.db";
const KEEP_DAILY: usize = 7;
type Inventory = BTreeMap<PathBuf, String>;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: u32,
    automatic: bool,
    created_at: DateTime<Utc>,
    files: Inventory,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEntry {
    id: String,
    created_at: DateTime<Utc>,
    automatic: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupList {
    directory: String,
    entries: Vec<BackupEntry>,
}

fn reject(message: &str) -> AppError {
    AppError::InvalidInput(message.to_owned())
}

fn directory(rt: &LibraryRuntime) -> AppResult<PathBuf> {
    let data = rt
        .config_path
        .parent()
        .ok_or_else(|| reject("找不到应用数据目录"))?;
    let key = files::sha256_hex(rt.paths.root.canonicalize()?.as_os_str().as_encoded_bytes());
    Ok(data.join("QYNoteBackups").join(&key[..24]))
}

fn metadata(path: &Path) -> AppResult<fs::Metadata> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(reject("备份不支持目录联接或重解析点"));
        }
    }
    if !meta.is_dir() && !meta.is_file() {
        return Err(reject("备份不支持符号链接或特殊文件"));
    }
    Ok(meta)
}

fn read_manifest(path: &Path) -> AppResult<Manifest> {
    metadata(path)?;
    metadata(&path.join(MARKER))?;
    let manifest: Manifest = serde_json::from_slice(&fs::read(path.join(MARKER))?)
        .map_err(|_| reject("无法读取备份清单"))?;
    if manifest.format != 1 || !manifest.files.contains_key(Path::new(DB)) {
        return Err(reject("不是有效的 QYNote 备份"));
    }
    Ok(manifest)
}

pub fn list(rt: &LibraryRuntime) -> AppResult<BackupList> {
    let dir = directory(rt)?;
    let mut entries = Vec::new();
    if dir.try_exists()? {
        metadata(&dir)?;
        for item in fs::read_dir(&dir)? {
            let path = item?.path();
            if !path
                .file_name()
                .is_some_and(|v| v.to_string_lossy().starts_with("QYNote-"))
            {
                continue;
            }
            if let Ok(manifest) = read_manifest(&path) {
                entries.push(BackupEntry {
                    id: path.to_string_lossy().into_owned(),
                    created_at: manifest.created_at,
                    automatic: manifest.automatic,
                });
            }
        }
    }
    entries.sort_by_key(|entry| std::cmp::Reverse(entry.created_at));
    Ok(BackupList {
        directory: dir.to_string_lossy().into_owned(),
        entries,
    })
}

fn hash_file(path: &Path) -> AppResult<String> {
    let mut digest = Sha256::new();
    std::io::copy(&mut fs::File::open(path)?, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}

/// Enumerate only real directory entries. Never use paths supplied by the manifest
/// as copy destinations. An absent destination performs a read-only integrity check.
fn walk(
    source: &Path,
    relative: &Path,
    target: Option<&Path>,
    live: bool,
    inventory: &mut Inventory,
) -> AppResult<()> {
    for item in fs::read_dir(source.join(relative))? {
        let item = item?;
        let name = item.file_name();
        let child = relative.join(&name);
        if live
            && relative.as_os_str().is_empty()
            && matches!(
                name.to_str(),
                Some("qynote.db" | "qynote.db-shm" | "qynote.db-wal" | "qynote.db-journal")
            )
        {
            continue;
        }
        if metadata(&item.path())?.is_dir() {
            if let Some(dst) = target {
                fs::create_dir(dst.join(&child))?;
            }
            inventory.insert(child.clone(), String::new());
            walk(source, &child, target, live, inventory)?;
        } else {
            let digest = match target {
                Some(dst) => {
                    files::copy_file_to_tmp_fsync_and_sha256(&item.path(), &dst.join(&child))?.1
                }
                None => hash_file(&item.path())?,
            };
            inventory.insert(child, digest);
        }
    }
    Ok(())
}

/// Destination must already exist and be outside the source and active library.
fn publish(
    rt: &LibraryRuntime,
    destination: &Path,
    source: &Path,
    prefix: &str,
    build: impl FnOnce(&Path) -> AppResult<()>,
) -> AppResult<String> {
    if !destination.is_absolute() || !destination.is_dir() {
        return Err(reject("请选择已有的目标文件夹"));
    }
    let dest = destination.canonicalize()?;
    if dest.starts_with(rt.paths.root.canonicalize()?) || dest.starts_with(source.canonicalize()?) {
        return Err(reject("请选择当前库和备份源以外的文件夹"));
    }
    let id = Uuid::new_v4();
    let staging = destination.join(format!(".qynote-{id}.partial"));
    let result = destination.join(format!(
        "QYNote-{prefix}-{}-{id}",
        Local::now().format("%Y%m%d-%H%M%S")
    ));
    fs::create_dir(&staging)?;
    if let Err(err) = build(&staging).and_then(|_| Ok(fs::rename(&staging, &result)?)) {
        // Only this invocation's newly created, unpublished work directory.
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }
    Ok(result.to_string_lossy().into_owned())
}

fn check_db(path: &Path) -> AppResult<Connection> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    let integrity: String = conn.query_row("PRAGMA quick_check", [], |r| r.get(0))?;
    if integrity != "ok" {
        return Err(reject("备份数据库完整性检查失败"));
    }
    Ok(conn)
}

pub fn create(
    rt: &LibraryRuntime,
    destination: Option<&Path>,
    automatic: bool,
) -> AppResult<String> {
    let pending: bool = rt.conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pending_file_operations)",
        [],
        |r| r.get(0),
    )?;
    if pending {
        return Err(reject("仍有笔记等待恢复，请处理后再备份"));
    }
    let dir = match destination {
        Some(path) => path.to_owned(),
        None => {
            let dir = directory(rt)?;
            fs::create_dir_all(&dir)?;
            metadata(&dir)?;
            dir
        }
    };
    publish(
        rt,
        &dir,
        &rt.paths.root,
        if automatic { "daily" } else { "backup" },
        |stage| {
            let payload = stage.join(PAYLOAD);
            fs::create_dir(&payload)?;
            let db = payload.join(DB);
            rt.conn
                .execute("VACUUM INTO ?1", [db.to_string_lossy().as_ref()])?;
            check_db(&db)?;
            fs::File::options().write(true).open(&db)?.sync_all()?;
            let mut inventory = Inventory::new();
            inventory.insert(DB.into(), hash_file(&db)?);
            walk(
                &rt.paths.root,
                Path::new(""),
                Some(&payload),
                true,
                &mut inventory,
            )?;
            let manifest = Manifest {
                format: 1,
                automatic,
                created_at: Utc::now(),
                files: inventory,
            };
            let json =
                serde_json::to_vec(&manifest).map_err(|err| AppError::Storage(err.to_string()))?;
            files::write_tmp_bytes_fsync(&stage.join(MARKER), &json)?;
            Ok(())
        },
    )
}

pub fn restore(rt: &LibraryRuntime, source: &Path, destination: &Path) -> AppResult<String> {
    if !source.is_absolute() {
        return Err(reject("请选择备份文件夹"));
    }
    let manifest = read_manifest(source)?;
    let payload = source.join(PAYLOAD);
    metadata(&payload)?;
    publish(rt, destination, source, "restored", |stage| {
        let mut inventory = Inventory::new();
        walk(&payload, Path::new(""), Some(stage), false, &mut inventory)?;
        if inventory != manifest.files {
            return Err(reject("备份文件缺失或校验失败，已取消恢复"));
        }
        // Mutate only the independent new copy. An old backup must not automatically
        // push obsolete data to cloud storage or trigger unattended jobs on opening.
        let conn = check_db(&stage.join(DB))?;
        conn.execute_batch(
            "PRAGMA trusted_schema=OFF;
             UPDATE app_settings SET value=json_set(value,'$.autoSyncMinutes',0) WHERE key='sync_config';
             UPDATE trigger_schedules SET enabled=0;",
        )?;
        Ok(())
    })
}

fn prune_unchanged(path: &Path) -> AppResult<()> {
    let manifest = read_manifest(path)?;
    if !manifest.automatic || fs::read_dir(path)?.count() != 2 {
        return Ok(());
    }
    let payload = path.join(PAYLOAD);
    metadata(&payload)?;
    let mut inventory = Inventory::new();
    walk(&payload, Path::new(""), None, false, &mut inventory)?;
    if inventory == manifest.files {
        fs::remove_dir_all(path)?;
    }
    Ok(())
}

pub fn daily(rt: &LibraryRuntime) -> AppResult<()> {
    let backups = list(rt)?;
    let today = Local::now().date_naive();
    if backups
        .entries
        .iter()
        .any(|b| b.automatic && b.created_at.with_timezone(&Local).date_naive() == today)
    {
        return Ok(());
    }
    create(rt, None, true)?;
    for old in backups
        .entries
        .iter()
        .filter(|b| b.automatic)
        .skip(KEEP_DAILY - 1)
    {
        let path = Path::new(&old.id);
        if path
            .file_name()
            .is_some_and(|n| n.to_string_lossy().starts_with("QYNote-daily-"))
            && !rt
                .paths
                .root
                .canonicalize()?
                .starts_with(path.canonicalize()?)
        {
            prune_unchanged(path)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_round_trip_checks_all_files_and_suspends_cloud_writes() {
        let temp = tempfile::tempdir().unwrap();
        let (rt, _) = LibraryRuntime::init(temp.path()).unwrap();
        rt.conn
            .execute_batch(
                "INSERT INTO app_settings VALUES ('sync_config','{\"autoSyncMinutes\":10}','now');",
            )
            .unwrap();
        fs::create_dir_all(&rt.paths.drawio_dir).unwrap();
        let file = rt.paths.drawio_dir.join("图.drawio");
        fs::write(&file, "before").unwrap();
        let src = PathBuf::from(create(&rt, Some(temp.path()), false).unwrap());
        fs::write(&file, "after").unwrap();
        let restored = PathBuf::from(restore(&rt, &src, temp.path()).unwrap());
        assert_eq!(
            fs::read_to_string(restored.join("drawio/图.drawio")).unwrap(),
            "before"
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), "after");
        let conn = check_db(&restored.join(DB)).unwrap();
        assert_eq!(
            crate::sync::config::load_sync_config(&conn).auto_sync_minutes,
            0
        );
        assert_eq!(
            crate::sync::config::load_sync_config(&rt.conn).auto_sync_minutes,
            10
        );
        fs::write(src.join(PAYLOAD).join("drawio/图.drawio"), "corrupt").unwrap();
        assert!(restore(&rt, &src, temp.path()).is_err());
        assert!(restore(&rt, &src, &rt.paths.root).is_err());
        assert!(create(&rt, Some(&rt.paths.root), false).is_err());
    }

    #[test]
    fn daily_is_idempotent_and_pruning_retains_manual_or_modified_snapshots() {
        let temp = tempfile::tempdir().unwrap();
        let (rt, _) = LibraryRuntime::init(temp.path()).unwrap();
        let manual = PathBuf::from(create(&rt, None, false).unwrap());
        daily(&rt).unwrap();
        daily(&rt).unwrap();
        let entries = list(&rt).unwrap().entries;
        assert_eq!(entries.len(), 2);
        let auto = PathBuf::from(&entries.iter().find(|b| b.automatic).unwrap().id);
        fs::write(auto.join(PAYLOAD).join("extra"), "keep").unwrap();
        prune_unchanged(&auto).unwrap();
        prune_unchanged(&manual).unwrap();
        assert!(manual.is_dir() && auto.is_dir());
    }
}
