//! 同步编排（design.md §3.4）：对比 → 上传 → 下载 → 调和 → 完成。
//!
//! - 进度经 `sync://progress` 事件推送（负载 camelCase，参照 `ai://stream` 模式）；
//! - 同一时刻仅允许一个同步（managed `SyncRunGuard` 原子标志，进行中再触发
//!   返回 `InvalidInput`）；
//! - 网络 IO 全程在 `LibraryState` 锁外；扫描、落盘与调和/基线写回短暂持锁；
//! - 下载落盘走 `write_tmp_bytes_fsync + files::replace_file` 原子替换；
//! - 任何阶段失败即中止：已落盘的合法变更保留（不回滚），本地基线与远端
//!   清单都不写（下次重同步自然收敛），错误上抛；
//! - 结束后更新本地基线并把报告写入 `app_settings(sync_last_run)`。
//!
//! `run_sync_core` 与 Tauri 无耦合（`SyncLocalOps` 抽象锁内操作、`S3Ops`
//! 抽象远端），全流程可注入内存假实现做单测。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::error::{AppError, AppResult};
use crate::notes::service::now_rfc3339;
use crate::storage::files;
use crate::storage::library::{LibraryPaths, LibraryState};

#[cfg(test)]
use super::config::ConflictStrategy;
use super::config::{self, SyncConfig, SYNC_LAST_RUN_SETTINGS_KEY};
use super::manifest::{
    build_merged_manifest, load_local_manifest, parse_remote_manifest, plan_sync,
    save_local_manifest, scan_local, validate_sync_path, ConflictWinner, CopySource, EntryMeta,
    Manifest, ManifestEntry, SyncPlan, LOCAL_MANIFEST_FILE, SYNC_DIR_NAME,
};
use super::reconcile::{self, ReconcileReport};
use super::s3::{S3Client, S3Ops};

/// 进度事件名。
pub const SYNC_PROGRESS_EVENT: &str = "sync://progress";

// ---------------------------------------------------------------------------
// 事件与报告结构
// ---------------------------------------------------------------------------

/// `sync://progress` 事件负载（camelCase）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    /// compare | upload | download | reconcile | done | error
    pub stage: String,
    pub detail: String,
    pub uploaded: usize,
    pub downloaded: usize,
    pub conflicts: usize,
    pub deleted: usize,
}

/// 单条冲突明细。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictItem {
    pub path: String,
    /// 保留副本策略下败者内容的新路径。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy_path: Option<String>,
    /// local | remote | deleted
    pub winner: String,
}

/// 同步完成报告（R3/R4）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub uploads: Vec<String>,
    pub downloads: Vec<String>,
    pub conflicts: Vec<ConflictItem>,
    pub deletes: Vec<String>,
    pub unchanged: usize,
    pub finished_at: String,
}

/// `app_settings(sync_last_run)` 的持久化形态。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncLastRunRecord {
    pub finished_at: String,
    pub report: SyncReport,
}

/// 读取上次同步记录（键缺失或损坏返回 `None`）。
pub fn load_last_run(conn: &rusqlite::Connection) -> Option<SyncLastRunRecord> {
    config::get_setting(conn, SYNC_LAST_RUN_SETTINGS_KEY)
        .and_then(|text| serde_json::from_str(&text).ok())
}

// ---------------------------------------------------------------------------
// 互斥
// ---------------------------------------------------------------------------

/// managed state：全局同步进行中标志。
pub struct SyncRunGuard(pub Arc<AtomicBool>);

impl SyncRunGuard {
    pub fn new() -> Self {
        Self(Arc::new(AtomicBool::new(false)))
    }

    pub fn is_running(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

impl Default for SyncRunGuard {
    fn default() -> Self {
        Self::new()
    }
}

/// RAII 运行标记：构造时已 CAS 置位，Drop 释放。
pub struct SyncRunningGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for SyncRunningGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

/// 尝试占用同步标志；已有同步进行中时返回 `InvalidInput`。
pub fn try_begin_sync(guard: &SyncRunGuard) -> AppResult<SyncRunningGuard> {
    guard
        .0
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .map_err(|_| AppError::InvalidInput("同步正在进行中，请稍后再试".to_string()))?;
    Ok(SyncRunningGuard {
        flag: Arc::clone(&guard.0),
    })
}

// ---------------------------------------------------------------------------
// 锁内操作抽象（prod：LibraryState；测试：裸 Connection + 目录）
// ---------------------------------------------------------------------------

/// 同步过程中需要短暂持 `LibraryState` 锁完成的本地操作。
pub trait SyncLocalOps {
    /// 读取本地基线清单并扫描当前文件系统态。
    fn load_baseline_and_scan(&mut self) -> AppResult<(Manifest, Manifest)>;
    /// 网络等待期间用户仍可编辑。只在校验本地内容并写入时持库锁。
    fn with_library<T>(
        &mut self,
        operation: impl FnOnce(&mut rusqlite::Connection, &LibraryPaths) -> AppResult<T>,
    ) -> AppResult<T>;
    /// 调和元数据 + 写本地基线 + 记录上次同步报告（同一锁窗口内完成）。
    fn finalize(
        &mut self,
        merged: &Manifest,
        reconcile_entries: &[ManifestEntry],
        report: &SyncReport,
    ) -> AppResult<ReconcileReport>;
}

fn local_manifest_path(paths: &LibraryPaths) -> PathBuf {
    paths.root.join(SYNC_DIR_NAME).join(LOCAL_MANIFEST_FILE)
}

fn lock_library(
    state: &LibraryState,
) -> AppResult<std::sync::MutexGuard<'_, crate::storage::library::LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("笔记库状态被占用".to_string()))
}

/// 生产实现：每次方法调用各自短暂持锁，跨 await 不持有。
struct AppLocalOps<'a> {
    state: &'a LibraryState,
    root: &'a Path,
}

impl AppLocalOps<'_> {
    fn lock_current(&self) -> AppResult<std::sync::MutexGuard<'_, crate::storage::library::LibraryRuntime>> {
        let runtime = lock_library(self.state)?;
        if runtime.paths.root != self.root {
            return Err(AppError::Storage("同步期间已切换笔记库，请重试".into()));
        }
        Ok(runtime)
    }
}

impl SyncLocalOps for AppLocalOps<'_> {
    fn with_library<T>(
        &mut self,
        operation: impl FnOnce(&mut rusqlite::Connection, &LibraryPaths) -> AppResult<T>,
    ) -> AppResult<T> {
        let mut runtime = self.lock_current()?;
        let runtime = &mut *runtime;
        operation(&mut runtime.conn, &runtime.paths)
    }

    fn load_baseline_and_scan(&mut self) -> AppResult<(Manifest, Manifest)> {
        let runtime = self.lock_current()?;
        let baseline = load_local_manifest(&local_manifest_path(&runtime.paths))?;
        let scan = scan_local(&runtime.paths, &runtime.conn)?;
        Ok((baseline, scan))
    }

    fn finalize(
        &mut self,
        merged: &Manifest,
        reconcile_entries: &[ManifestEntry],
        report: &SyncReport,
    ) -> AppResult<ReconcileReport> {
        let mut runtime = self.lock_current()?;
        let resources_dir = runtime.paths.resources_dir.clone();
        let reconcile_report =
            reconcile::reconcile(&mut runtime.conn, reconcile_entries, &resources_dir)?;
        save_local_manifest(&local_manifest_path(&runtime.paths), merged)?;
        let record = SyncLastRunRecord {
            finished_at: report.finished_at.clone(),
            report: report.clone(),
        };
        let json = serde_json::to_string(&record)
            .map_err(|err| AppError::Storage(format!("序列化同步报告失败: {err}")))?;
        config::save_setting(&runtime.conn, SYNC_LAST_RUN_SETTINGS_KEY, &json)?;
        if !reconcile_report.errors.is_empty() {
            log::warn!(
                "同步元数据调和存在未处理条目: {:?}",
                reconcile_report.errors
            );
        }
        Ok(reconcile_report)
    }
}

// ---------------------------------------------------------------------------
// 核心流程
// ---------------------------------------------------------------------------

fn object_key(config: &SyncConfig, path: &str) -> String {
    format!("{}{}", config.normalized_prefix(), path)
}

/// 原子写本地文件（下载 / 冲突副本落盘）：tmp + fsync + replace。
fn write_local_file(abs: &Path, bytes: &[u8]) -> AppResult<()> {
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = abs.with_extension("qynote-sync-tmp");
    files::write_tmp_bytes_fsync(&tmp, bytes)?;
    files::replace_file(&tmp, abs)?;
    Ok(())
}

/// 由库根 + 清单相对路径推导本地绝对路径（路径已过 `validate_sync_path`
/// 白名单，首段必为 notes/、resources/、flowcharts/ 或 templates/，不含 `..`）。
fn local_abs_path(root: &Path, rel_path: &str) -> PathBuf {
    root.join(rel_path.replace('/', std::path::MAIN_SEPARATOR_STR))
}

/// 检查和写入必须在同一个锁窗口内，避免同步覆盖扫描后刚保存的本地编辑。
fn apply_local_change(
    conn: &mut rusqlite::Connection,
    paths: &LibraryPaths,
    path: &str,
    expected_hash: Option<&str>,
    bytes: Option<&[u8]>,
) -> AppResult<()> {
    validate_sync_path(path)?;
    let abs = local_abs_path(&paths.root, path);
    if abs.is_symlink() || (path.starts_with("drawio/") && paths.drawio_dir.is_symlink()) {
        return Err(AppError::Storage(format!("同步路径不能是符号链接: {path}")));
    }
    if files::file_hash_hex(&abs)?.as_deref() != expected_hash {
        return Err(AppError::Storage(format!("同步期间文件已更改，请重试: {path}")));
    }
    if let Some(data) = bytes {
        return write_local_file(&abs, data);
    }

    // 云端墓碑也通过本地笔记删除协议，保留正文和版本。无 DB 行的文件按普通文件处理。
    if let Some(id) = path.strip_prefix("notes/").and_then(|name| name.strip_suffix(".md"))
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
    {
        match crate::notes::service::delete_note(conn, &paths.notes_dir, id) {
            Err(AppError::NoteNotFound(_)) => {}
            result => return result,
        }
    }
    match std::fs::remove_file(&abs) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err.into()),
        _ => Ok(()),
    }
}

/// 同步核心：阶段序列 对比 → 上传 → 下载 → 调和 → 完成。
///
/// `root` 为库根目录（本地文件读写都以其为基准）；生产调用方在锁内取得
/// `LibraryPaths` 克隆后传入，网络阶段不持锁。
/// 任何阶段失败即中止并上抛；此时本地基线与远端清单都不会写入
/// （远端清单的写回放在下载阶段全部成功之后）。
pub async fn run_sync_core<S: S3Ops, L: SyncLocalOps>(
    config: &SyncConfig,
    client: &S,
    root: &Path,
    local: &mut L,
    on_progress: &(dyn Fn(SyncProgress) + Send + Sync),
) -> AppResult<SyncReport> {
    let progress = |stage: &str, detail: String, plan: Option<&SyncPlan>| {
        let (uploaded, downloaded, conflicts, deleted) = match plan {
            Some(plan) => (
                plan.uploads.len(),
                plan.downloads.len(),
                plan.conflicts.len(),
                plan.local_deletes.len() + plan.converged.len(),
            ),
            None => (0, 0, 0, 0),
        };
        on_progress(SyncProgress {
            stage: stage.to_string(),
            detail,
            uploaded,
            downloaded,
            conflicts,
            deleted,
        });
    };

    // ---- 阶段 1：对比 ----
    progress("compare", "正在对比本地与云端变更…".to_string(), None);
    let (baseline, scan) = local.load_baseline_and_scan()?;
    let remote = fetch_remote_manifest(config, client).await?;
    let local_hashes: std::collections::HashMap<_, _> = scan.entries.iter()
        .map(|entry| (entry.path.as_str(), entry.sha256.as_str()))
        .collect();
    let now_ms = chrono::Utc::now().timestamp_millis();
    // 排除整条路径，避免把未参与同步的文件误判为删除。
    let mut excluded: HashSet<String> = scan
        .entries
        .iter()
        .chain(&remote.entries)
        .filter(|entry| entry.path.starts_with("resources/"))
        .filter(|entry| {
            let category = match &entry.meta {
                Some(EntryMeta::Resource { category, .. }) => category.as_str(),
                _ => "other",
            };
            let rule = config
                .resource_sync_rules
                .get(category)
                .or_else(|| config.resource_sync_rules.get("other"));
            match rule {
                Some(rule) if !rule.enabled => true,
                // web（网页收藏载体文件，仅几百字节）固定参与同步，不受大小上限约束（D13）
                Some(_) if category == "web" => false,
                Some(rule) if rule.max_size_mb > 0 && !entry.tombstone => {
                    entry.size_bytes.map_or(true, |size| {
                        size > u64::from(rule.max_size_mb) * 1024 * 1024
                    })
                }
                _ => false,
            }
        })
        .map(|entry| entry.path.clone())
        .collect();
    for entry in &baseline.entries {
        if !entry.path.starts_with("resources/") {
            continue;
        }
        let category = match &entry.meta {
            Some(EntryMeta::Resource { category, .. }) => category.as_str(),
            _ => "other",
        };
        let excluded_by_rule = config
            .resource_sync_rules
            .get(category)
            .or_else(|| config.resource_sync_rules.get("other"))
            .is_some_and(|rule| {
                !rule.enabled
                    || (category != "web"
                        && rule.max_size_mb > 0
                        && !entry.tombstone
                        && entry
                            .size_bytes
                            .is_some_and(|size| size > u64::from(rule.max_size_mb) * 1024 * 1024))
            });
        if excluded_by_rule {
            excluded.insert(entry.path.clone());
        }
    }
    let filtered = |manifest: &Manifest| Manifest {
        version: manifest.version,
        entries: manifest
            .entries
            .iter()
            .filter(|entry| !excluded.contains(&entry.path))
            .cloned()
            .collect(),
    };
    let plan = plan_sync(
        &filtered(&scan),
        &filtered(&baseline),
        &filtered(&remote),
        config.conflict_strategy,
        now_ms,
    );
    let merged = build_merged_manifest(&filtered(&baseline), &plan);
    // 远端清单和本地基线对排除项各自保留原状。
    let mut remote_merged = merged.clone();
    remote_merged.entries.extend(
        remote
            .entries
            .iter()
            .filter(|entry| excluded.contains(&entry.path))
            .cloned(),
    );
    let mut local_merged = merged;
    local_merged.entries.extend(
        baseline
            .entries
            .iter()
            .filter(|entry| excluded.contains(&entry.path))
            .cloned(),
    );
    progress(
        "compare",
        format!(
            "对比完成：上传 {}、下载 {}、冲突 {}、删除 {}",
            plan.uploads.len(),
            plan.downloads.len(),
            plan.conflicts.len(),
            plan.local_deletes.len() + plan.converged.len()
        ),
        Some(&plan),
    );

    // ---- 阶段 2：上传（本地变更文件 + 本地内容的冲突副本）----
    progress(
        "upload",
        format!("正在上传 {} 个变更…", plan.uploads.len()),
        Some(&plan),
    );
    // 远端内容的冲突副本必须先于本端上传处理：本端一旦 PUT 原路径对象，
    // 远端败者内容就被覆盖、再也取不到（内容不丢的关键次序）。
    let copies = plan.conflicts.iter()
        .filter_map(|conflict| conflict.copy.as_ref().map(|copy| (&conflict.path, copy)))
        .chain(plan.companions.iter().map(|(path, copy)| (path, copy)));
    for (original, copy) in copies {
        validate_sync_path(original)?;
        validate_sync_path(&copy.path)?;
        let bytes = match copy.source {
            CopySource::RemoteContent => client.get_object(&object_key(config, original))
                .await?.ok_or_else(|| AppError::Storage(format!("远端对象缺失: {original}")))?,
            CopySource::LocalFile => std::fs::read(local_abs_path(root, original))?,
        };
        if files::sha256_hex(&bytes) != copy.entry.sha256 {
            return Err(AppError::Storage(format!("冲突副本与清单不一致: {original}")));
        }
        local.with_library(|conn, paths| {
            apply_local_change(conn, paths, &copy.path, None, Some(&bytes))
        })?;
        client.put_object(&object_key(config, &copy.path), &bytes).await?;
    }
    for upload in &plan.uploads {
        validate_sync_path(&upload.path)?;
        let abs = local_abs_path(root, &upload.path);
        let bytes = std::fs::read(&abs).map_err(|err| {
            AppError::Io(std::io::Error::new(
                err.kind(),
                format!("读取待上传文件失败: {}", upload.path),
            ))
        })?;
        if files::sha256_hex(&bytes) != upload.entry.sha256 {
            return Err(AppError::Storage(format!(
                "同步期间文件已更改，请重试: {}",
                upload.path
            )));
        }
        client
            .put_object(&object_key(config, &upload.path), &bytes)
            .await?;
    }
    // ---- 阶段 3：下载（远端变更 + 远端内容的冲突副本）与删除 ----
    progress(
        "download",
        format!("正在下载 {} 个变更…", plan.downloads.len()),
        Some(&plan),
    );
    for download in &plan.downloads {
        validate_sync_path(&download.path)?;
        let bytes = client
            .get_object(&object_key(config, &download.path))
            .await?
            .ok_or_else(|| AppError::Storage(format!("远端对象缺失: {}", download.path)))?;
        if files::sha256_hex(&bytes) != download.entry.sha256
            || download
                .entry
                .size_bytes
                .is_some_and(|size| size != bytes.len() as u64)
        {
            return Err(AppError::Storage(format!(
                "远端文件与同步清单不一致: {}",
                download.path
            )));
        }
        local.with_library(|conn, paths| {
            apply_local_change(conn, paths, &download.path,
                local_hashes.get(download.path.as_str()).copied(), Some(&bytes))
        })?;
    }
    for path in &plan.local_deletes {
        local.with_library(|conn, paths| {
            apply_local_change(conn, paths, path, local_hashes.get(path.as_str()).copied(), None)
        })?;
    }
    for path in &plan.remote_deletes {
        validate_sync_path(path)?;
        client.delete_object(&object_key(config, path)).await?;
    }

    // 远端清单写回：放在下载阶段全部成功之后，保证断连时两端清单都不写
    let manifest_bytes = serde_json::to_vec_pretty(&remote_merged)
        .map_err(|err| AppError::Storage(format!("序列化远端清单失败: {err}")))?;
    client
        .put_object(&config.remote_manifest_key(), &manifest_bytes)
        .await?;

    // ---- 阶段 4：调和（锁内 SQL 批处理）+ 本地基线 + 上次报告 ----
    progress("reconcile", "正在调和元数据…".to_string(), Some(&plan));
    let mut reconcile_entries: Vec<ManifestEntry> =
        plan.downloads.iter().map(|d| d.entry.clone()).collect();
    for conflict in &plan.conflicts {
        if let Some(entry) = &conflict.canonical_entry {
            reconcile_entries.push(entry.clone());
        }
        if let Some(entry) = &conflict.tombstone_entry {
            reconcile_entries.push(entry.clone());
        }
        if let Some(copy) = &conflict.copy {
            reconcile_entries.push(copy.entry.clone());
        }
    }
    reconcile_entries.extend(plan.tombstones.iter().cloned());

    let mut deletes: Vec<String> = plan
        .local_deletes
        .iter()
        .chain(plan.converged.iter())
        .chain(plan.tombstones.iter().map(|t| &t.path))
        .cloned()
        .collect();
    deletes.sort();
    deletes.dedup();

    let report = SyncReport {
        uploads: plan.uploads.iter().map(|u| u.path.clone()).collect(),
        downloads: plan.downloads.iter().map(|d| d.path.clone()).collect(),
        conflicts: plan
            .conflicts
            .iter()
            .map(|c| ConflictItem {
                path: c.path.clone(),
                copy_path: c.copy.as_ref().map(|copy| copy.path.clone()),
                winner: match c.winner {
                    ConflictWinner::Local => "local",
                    ConflictWinner::Remote => "remote",
                    ConflictWinner::Deletion => "deleted",
                }
                .to_string(),
            })
            .collect(),
        deletes,
        unchanged: plan.unchanged,
        finished_at: now_rfc3339(),
    };

    local.finalize(&local_merged, &reconcile_entries, &report)?;

    progress(
        "done",
        format!(
            "同步完成：上传 {}、下载 {}、冲突 {}、删除 {}",
            report.uploads.len(),
            report.downloads.len(),
            report.conflicts.len(),
            report.deletes.len()
        ),
        Some(&plan),
    );
    Ok(report)
}

/// 拉取远端清单；对象不存在（首次同步）返回空清单。
async fn fetch_remote_manifest<S: S3Ops>(config: &SyncConfig, client: &S) -> AppResult<Manifest> {
    match client.get_object(&config.remote_manifest_key()).await? {
        None => Ok(Manifest::default()),
        Some(bytes) => parse_remote_manifest(&bytes),
    }
}

// ---------------------------------------------------------------------------
// AppHandle 封装（事件推送 + 全局互斥）
// ---------------------------------------------------------------------------

fn emit_progress(app: &AppHandle, progress: &SyncProgress) {
    if let Ok(payload) = serde_json::to_value(progress) {
        let _ = app.emit(SYNC_PROGRESS_EVENT, payload);
    }
}

/// 已持有运行标记的同步执行（命令层 `sync_now` / 自动同步共用入口）：
/// 事件推送 + 生产锁内操作。
pub(crate) async fn run_sync_started<S: S3Ops + 'static>(
    app: AppHandle,
    config: SyncConfig,
    client: S,
    running: SyncRunningGuard,
) -> AppResult<SyncReport> {
    tauri::async_runtime::spawn_blocking(move || {
        tauri::async_runtime::block_on(run_sync_worker(app, config, client, running))
    })
    .await
    .map_err(|err| AppError::Storage(format!("同步后台任务失败: {err}")))?
}

async fn run_sync_worker<S: S3Ops>(
    app: AppHandle,
    config: SyncConfig,
    client: S,
    running: SyncRunningGuard,
) -> AppResult<SyncReport> {
    let state = app.state::<LibraryState>();
    // 库根在锁内克隆一次供全程文件 IO 使用（网络阶段不持锁）
    let paths = {
        let runtime = lock_library(state.inner())?;
        runtime.paths.clone()
    };
    let mut ops = AppLocalOps {
        state: state.inner(),
        root: &paths.root,
    };
    let emitter = app.clone();
    let completed = std::sync::Mutex::new(None);
    let on_progress = |progress: SyncProgress| {
        if progress.stage == "done" {
            if let Ok(mut pending) = completed.lock() {
                *pending = Some(progress);
            }
        } else {
            emit_progress(&emitter, &progress);
        }
    };

    let result = run_sync_core(&config, &client, &paths.root, &mut ops, &on_progress).await;
    drop(running);
    match result {
        Ok(report) => {
            if let Ok(Some(progress)) = completed.into_inner() {
                emit_progress(&app, &progress);
            }
            Ok(report)
        }
        Err(err) => {
            emit_progress(
                &app,
                &SyncProgress {
                    stage: "error".to_string(),
                    detail: err.to_string(),
                    uploaded: 0,
                    downloaded: 0,
                    conflicts: 0,
                    deleted: 0,
                },
            );
            Err(err)
        }
    }
}

// ---------------------------------------------------------------------------
// 定时自动同步（PRD D5：手动 + 定时；启动不自动跑，等首个定时周期）
// ---------------------------------------------------------------------------

/// 启动定时自动同步后台线程：每 30s 检查一次配置，
/// `auto_sync_minutes = 0` 视为关闭；运行中跳过本轮；
/// 配置变更在下一个检查周期自然生效。
pub fn spawn_auto_sync(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last_trigger = Instant::now();
        loop {
            std::thread::sleep(Duration::from_secs(30));
            let config = {
                let state = app.state::<LibraryState>();
                let Ok(runtime) = state.0.lock() else {
                    continue;
                };
                config::load_sync_config(&runtime.conn)
            };
            if !config.is_configured() || config.auto_sync_minutes == 0 {
                // 未配置/关闭期间持续顺延，开启后从整周期开始（启动不自动跑）
                last_trigger = Instant::now();
                continue;
            }
            if last_trigger.elapsed()
                < Duration::from_secs(u64::from(config.auto_sync_minutes) * 60)
            {
                continue;
            }
            let running = {
                let guard_state = app.state::<SyncRunGuard>();
                match try_begin_sync(&guard_state) {
                    // 已有同步进行中：跳过本轮（不改 last_trigger，尽快补跑）
                    Ok(running) => running,
                    Err(_) => continue,
                }
            };
            last_trigger = Instant::now();
            let Ok(client) = S3Client::new(
                &config.endpoint,
                &config.bucket,
                &config.access_key_id,
                &config.access_key_secret,
            ) else {
                continue;
            };
            log::info!("定时自动同步开始");
            let app_for_task = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(err) = run_sync_started(app_for_task, config, client, running).await {
                    log::warn!("定时自动同步失败: {err}");
                }
            });
        }
    });
}

// ---------------------------------------------------------------------------
// 全流程单测：假 S3（内存 HashMap）+ 裸 Connection
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::model::{CreateNoteInput, NoteKind, NoteStatus, SaveInput};
    use crate::notes::service;
    use crate::storage::db;
    use crate::sync::s3::S3Future;
    use std::collections::{HashMap, HashSet};
    use std::sync::Mutex;

    const NOTE_1: &str = "notes/11111111-2222-4333-8444-555555555555.md";
    const ID_1: &str = "11111111-2222-4333-8444-555555555555";
    const NOTE_2: &str = "notes/22222222-3333-4ccc-8ddd-444444444444.md";
    const ID_2: &str = "22222222-3333-4ccc-8ddd-444444444444";
    const RES_1: &str = "resources/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png";
    const ID_RES: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    fn fail(key: &str) -> AppError {
        AppError::Storage(format!("模拟断连: {key}"))
    }

    /// 内存假 S3：对象表 + 指定键失败表（模拟断连）。
    struct FakeS3 {
        objects: Mutex<HashMap<String, Vec<u8>>>,
        fail_on: Mutex<HashSet<String>>,
    }

    impl FakeS3 {
        fn new() -> Self {
            Self {
                objects: Mutex::new(HashMap::new()),
                fail_on: Mutex::new(HashSet::new()),
            }
        }

        fn put(&self, key: &str, bytes: &[u8]) {
            self.objects
                .lock()
                .unwrap()
                .insert(key.to_string(), bytes.to_vec());
        }

        fn get(&self, key: &str) -> Option<Vec<u8>> {
            self.objects.lock().unwrap().get(key).cloned()
        }

        fn fail_on(&self, key: &str) {
            self.fail_on.lock().unwrap().insert(key.to_string());
        }

        fn clear_failures(&self) {
            self.fail_on.lock().unwrap().clear();
        }

        fn manifest_key(&self) -> String {
            ".qynote-sync/manifest.json".to_string()
        }

        fn remote_manifest_bytes(&self, manifest: &Manifest) {
            self.put(
                &self.manifest_key(),
                &serde_json::to_vec_pretty(manifest).unwrap(),
            );
        }

        fn remote_manifest(&self) -> Manifest {
            serde_json::from_slice(&self.get(&self.manifest_key()).unwrap()).unwrap()
        }

        fn has_remote_manifest(&self) -> bool {
            self.get(&self.manifest_key()).is_some()
        }
    }

    impl S3Ops for FakeS3 {
        fn list_objects<'a>(&'a self, prefix: &'a str) -> S3Future<'a, AppResult<Vec<String>>> {
            let keys: Vec<String> = self
                .objects
                .lock()
                .unwrap()
                .keys()
                .filter(|k| k.starts_with(prefix))
                .cloned()
                .collect();
            let failure = self.fail_on.lock().unwrap().contains("list");
            Box::pin(async move {
                if failure {
                    Err(fail("list"))
                } else {
                    Ok(keys)
                }
            })
        }

        fn get_object<'a>(&'a self, key: &'a str) -> S3Future<'a, AppResult<Option<Vec<u8>>>> {
            let bytes = self.get(key);
            let failure = self.fail_on.lock().unwrap().contains(key);
            Box::pin(async move {
                if failure {
                    Err(fail(key))
                } else {
                    Ok(bytes)
                }
            })
        }

        fn put_object<'a>(&'a self, key: &'a str, bytes: &'a [u8]) -> S3Future<'a, AppResult<()>> {
            let failure = self.fail_on.lock().unwrap().contains(key);
            let stored = (key.to_string(), bytes.to_vec());
            Box::pin(async move {
                if failure {
                    Err(fail(&stored.0))
                } else {
                    self.put(&stored.0, &stored.1);
                    Ok(())
                }
            })
        }

        fn delete_object<'a>(&'a self, key: &'a str) -> S3Future<'a, AppResult<()>> {
            let failure = self.fail_on.lock().unwrap().contains(key);
            let target = key.to_string();
            Box::pin(async move {
                if failure {
                    Err(fail(&target))
                } else {
                    self.objects.lock().unwrap().remove(&target);
                    Ok(())
                }
            })
        }
    }

    /// 测试用锁内操作：裸 Connection + 临时目录。
    struct TestLocalOps<'a> {
        conn: &'a mut rusqlite::Connection,
        paths: &'a LibraryPaths,
        finalized: std::cell::Cell<bool>,
    }

    impl SyncLocalOps for TestLocalOps<'_> {
        fn with_library<T>(
            &mut self,
            operation: impl FnOnce(&mut rusqlite::Connection, &LibraryPaths) -> AppResult<T>,
        ) -> AppResult<T> {
            operation(self.conn, self.paths)
        }

        fn load_baseline_and_scan(&mut self) -> AppResult<(Manifest, Manifest)> {
            let baseline = load_local_manifest(&local_manifest_path(self.paths))?;
            let scan = scan_local(self.paths, self.conn)?;
            Ok((baseline, scan))
        }

        fn finalize(
            &mut self,
            merged: &Manifest,
            reconcile_entries: &[ManifestEntry],
            report: &SyncReport,
        ) -> AppResult<ReconcileReport> {
            let reconcile_report =
                reconcile::reconcile(self.conn, reconcile_entries, &self.paths.resources_dir)?;
            save_local_manifest(&local_manifest_path(self.paths), merged)?;
            let record = SyncLastRunRecord {
                finished_at: report.finished_at.clone(),
                report: report.clone(),
            };
            let json = serde_json::to_string(&record).unwrap();
            config::save_setting(self.conn, SYNC_LAST_RUN_SETTINGS_KEY, &json)?;
            self.finalized.set(true);
            Ok(reconcile_report)
        }
    }

    struct TestEnv {
        _dir: tempfile::TempDir,
        paths: LibraryPaths,
        conn: rusqlite::Connection,
        s3: FakeS3,
    }

    fn setup_env() -> TestEnv {
        let dir = tempfile::tempdir().unwrap();
        let paths = LibraryPaths::from_root(dir.path().join("lib"));
        std::fs::create_dir_all(&paths.notes_dir).unwrap();
        std::fs::create_dir_all(&paths.resources_dir).unwrap();
        std::fs::create_dir_all(&paths.flowcharts_dir).unwrap();
        std::fs::create_dir_all(&paths.templates_dir).unwrap();
        let conn = db::open_connection(&paths.db_path).unwrap();
        db::run_migrations(&conn).unwrap();
        TestEnv {
            _dir: dir,
            paths,
            conn,
            s3: FakeS3::new(),
        }
    }

    fn config() -> SyncConfig {
        SyncConfig {
            endpoint: "https://oss.example.com".to_string(),
            bucket: "bucket".to_string(),
            prefix: String::new(),
            access_key_id: "ak".to_string(),
            access_key_secret: "sk".to_string(),
            conflict_strategy: ConflictStrategy::PreserveCopy,
            auto_sync_minutes: 10,
            resource_sync_rules: super::super::config::default_resource_sync_rules(),
        }
    }

    fn note_entry(path: &str, content: &str, title: &str) -> ManifestEntry {
        ManifestEntry {
            path: path.to_string(),
            sha256: files::sha256_hex(content.as_bytes()),
            mtime_ms: 1_000,
            size_bytes: None,
            tombstone: false,
            meta: Some(crate::sync::manifest::EntryMeta::Note {
                title: title.to_string(),
                kind: "card".to_string(),
                status: "draft".to_string(),
                tags: vec!["云".to_string()],
                links: vec![],
                char_count: content.chars().filter(|c| !c.is_whitespace()).count() as i64,
                properties: vec![],
            }),
        }
    }

    fn resource_entry(path: &str, bytes: &[u8], name: &str) -> ManifestEntry {
        ManifestEntry {
            path: path.to_string(),
            sha256: files::sha256_hex(bytes),
            mtime_ms: 1_000,
            size_bytes: None,
            tombstone: false,
            meta: Some(crate::sync::manifest::EntryMeta::Resource {
                name: name.to_string(),
                category: "image".to_string(),
                description: String::new(),
                mime_type: "image/png".to_string(),
                tags: vec![],
                url: String::new(),
            }),
        }
    }

    /// 极简 block_on：测试环境的假 S3 future 无真实 IO，忙轮询即可完成。
    fn block_on<F: std::future::Future>(fut: F) -> F::Output {
        use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
        fn noop(_: *const ()) {}
        fn clone(_: *const ()) -> RawWaker {
            RawWaker::new(std::ptr::null(), &VTABLE)
        }
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
        let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
        let mut cx = Context::from_waker(&waker);
        let mut fut = Box::pin(fut);
        loop {
            match fut.as_mut().poll(&mut cx) {
                Poll::Ready(value) => return value,
                Poll::Pending => std::thread::yield_now(),
            }
        }
    }

    fn run(env: &mut TestEnv, cfg: &SyncConfig) -> AppResult<SyncReport> {
        let stages: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
        {
            let stages_ref = &stages;
            let on_progress = move |p: SyncProgress| {
                stages_ref.lock().unwrap().push(p.stage);
            };
            let mut ops = TestLocalOps {
                conn: &mut env.conn,
                paths: &env.paths,
                finalized: std::cell::Cell::new(false),
            };
            let result = block_on(run_sync_core(
                cfg,
                &env.s3,
                &env.paths.root,
                &mut ops,
                &on_progress,
            ));
            let finalized = ops.finalized.get();
            if result.is_ok() {
                let stages_snapshot = stages.lock().unwrap().clone();
                assert_eq!(stages_snapshot.first().map(String::as_str), Some("compare"));
                assert_eq!(stages_snapshot.last().map(String::as_str), Some("done"));
                assert!(finalized, "成功路径必须完成 finalize");
            } else {
                assert!(!finalized, "失败路径不得写基线/报告");
            }
            result
        }
    }

    fn last_run_exists(env: &TestEnv) -> bool {
        config::get_setting(&env.conn, SYNC_LAST_RUN_SETTINGS_KEY).is_some()
    }

    fn local_manifest_exists(env: &TestEnv) -> bool {
        local_manifest_path(&env.paths).exists()
    }

    fn read_local_manifest(env: &TestEnv) -> Manifest {
        load_local_manifest(&local_manifest_path(&env.paths)).unwrap()
    }

    fn create_card(
        env: &mut TestEnv,
        title: &str,
        content: &str,
    ) -> crate::notes::model::NoteDetail {
        service::create_note(
            &mut env.conn,
            &env.paths.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: title.to_string(),
                content: Some(content.to_string()),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap()
    }

    fn save_card(
        env: &mut TestEnv,
        note: &crate::notes::model::NoteDetail,
        title: &str,
        content: &str,
    ) {
        service::save_note(
            &mut env.conn,
            &env.paths.notes_dir,
            SaveInput {
                id: note.summary.id.clone(),
                base_version: note.summary.save_version,
                title: title.to_string(),
                kind: NoteKind::Card,
                status: Some(NoteStatus::Draft),
                content: content.to_string(),
                tags: vec![],
                properties: None,
                change_summary: None,
                bump_version: true,
            },
        )
        .unwrap();
    }

    // ---- 全流程 1：首拉全量 ----
    #[test]
    fn resource_rules_preserve_remote_and_apply_limits_before_download() {
        let mut env = setup_env();
        let bytes = b"small image";
        let mut entry = resource_entry(RES_1, bytes, "image.png");
        entry.size_bytes = Some(bytes.len() as u64);
        let mut remote = Manifest::default();
        remote.entries.push(entry.clone());
        env.s3.put(RES_1, bytes);
        env.s3.remote_manifest_bytes(&remote);
        let mut cfg = config();
        cfg.resource_sync_rules.get_mut("image").unwrap().enabled = false;
        assert!(run(&mut env, &cfg).unwrap().downloads.is_empty());
        assert_eq!(env.s3.remote_manifest().entry(RES_1), Some(&entry));
        assert!(read_local_manifest(&env).entry(RES_1).is_none());
        assert_eq!(env.s3.get(RES_1).unwrap(), bytes);

        let rule = cfg.resource_sync_rules.get_mut("image").unwrap();
        rule.enabled = true;
        rule.max_size_mb = 1;
        // Legacy entries with unknown sizes are skipped when a limit is set.
        entry.size_bytes = None;
        remote.entries[0] = entry.clone();
        env.s3.remote_manifest_bytes(&remote);
        assert!(run(&mut env, &cfg).unwrap().downloads.is_empty());
        assert_eq!(env.s3.remote_manifest().entry(RES_1), Some(&entry));

        entry.size_bytes = Some(1024 * 1024 + 1);
        remote.entries[0] = entry.clone();
        env.s3.remote_manifest_bytes(&remote);
        assert!(run(&mut env, &cfg).unwrap().downloads.is_empty());
        assert_eq!(env.s3.remote_manifest().entry(RES_1), Some(&entry));

        entry.size_bytes = Some(bytes.len() as u64);
        remote.entries[0] = entry;
        env.s3.remote_manifest_bytes(&remote);
        assert_eq!(run(&mut env, &cfg).unwrap().downloads, vec![RES_1]);
        assert_eq!(std::fs::read(env.paths.root.join(RES_1)).unwrap(), bytes);
    }

    #[test]
    fn resource_limit_blocks_upload_and_zero_removes_limit() {
        let mut env = setup_env();
        let path = "resources/local.bin";
        let bytes = vec![42; 1024 * 1024 + 1];
        std::fs::write(env.paths.root.join(path), &bytes).unwrap();
        let mut cfg = config();
        cfg.resource_sync_rules
            .get_mut("other")
            .unwrap()
            .max_size_mb = 1;
        assert!(run(&mut env, &cfg).unwrap().uploads.is_empty());
        assert!(env.s3.get(path).is_none());
        cfg.resource_sync_rules
            .get_mut("other")
            .unwrap()
            .max_size_mb = 0;
        assert_eq!(run(&mut env, &cfg).unwrap().uploads, vec![path]);
        assert_eq!(env.s3.get(path).unwrap(), bytes);
        cfg.resource_sync_rules.get_mut("other").unwrap().enabled = false;
        std::fs::remove_file(env.paths.root.join(path)).unwrap();
        assert!(run(&mut env, &cfg).unwrap().deletes.is_empty());
        assert!(env.s3.get(path).is_some());
        assert!(env.s3.remote_manifest().entry(path).is_some());
        assert!(read_local_manifest(&env).entry(path).is_some());
    }

    #[test]
    fn web_carrier_syncs_regardless_of_size_limit_and_carries_url_meta() {
        let mut env = setup_env();
        let item = crate::resources::service::add_web_resource(
            &mut env.conn,
            &env.paths.resources_dir,
            crate::resources::model::AddWebResourceInput {
                title: "网页".to_string(),
                url: "https://example.com".to_string(),
                description: None,
                tags: vec![],
            },
        )
        .unwrap();
        let carrier_key = format!("resources/{}.web", item.id);

        // D13：即便误配了 web 的大小上限，载体文件仍参与同步（web 不受大小约束）
        let mut cfg = config();
        cfg.resource_sync_rules
            .get_mut("web")
            .unwrap()
            .max_size_mb = 1;
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.uploads, vec![carrier_key.clone()], "{report:?}");
        assert!(env.s3.get(&carrier_key).is_some());

        // 上传的 manifest meta 带 url 字段
        let meta = env
            .s3
            .remote_manifest()
            .entry(&carrier_key)
            .and_then(|entry| entry.meta.clone())
            .unwrap();
        match meta {
            crate::sync::manifest::EntryMeta::Resource { url, category, .. } => {
                assert_eq!(url, "https://example.com");
                assert_eq!(category, "web");
            }
            other => panic!("web 载体 meta 缺失: {other:?}"),
        }

        // 禁用 web 规则 → 新库中的载体文件不再上传（enabled 语义保留）
        let mut fresh = setup_env();
        crate::resources::service::add_web_resource(
            &mut fresh.conn,
            &fresh.paths.resources_dir,
            crate::resources::model::AddWebResourceInput {
                title: "另一网页".to_string(),
                url: "https://other.example.com".to_string(),
                description: None,
                tags: vec![],
            },
        )
        .unwrap();
        cfg.resource_sync_rules.get_mut("web").unwrap().enabled = false;
        let report = run(&mut fresh, &cfg).unwrap();
        assert!(report.uploads.is_empty(), "{report:?}");
    }

    #[test]
    fn first_pull_downloads_everything_and_reconciles_metadata() {
        let mut env = setup_env();
        let note_body = "远端正文第一段";
        let res_bytes = b"PNGDATA!";
        let mut remote = Manifest::default();
        remote
            .entries
            .push(note_entry(NOTE_1, note_body, "云端笔记"));
        remote
            .entries
            .push(resource_entry(RES_1, res_bytes, "云端资料"));
        env.s3.put(NOTE_1, note_body.as_bytes());
        env.s3.put(RES_1, res_bytes);
        env.s3.remote_manifest_bytes(&remote);

        let report = run(&mut env, &config()).unwrap();
        assert_eq!(report.downloads.len(), 2);
        assert!(report.uploads.is_empty());
        assert!(report.deletes.is_empty());

        // 文件落盘
        assert_eq!(
            std::fs::read(env.paths.notes_dir.join(format!("{ID_1}.md"))).unwrap(),
            note_body.as_bytes()
        );
        assert_eq!(
            std::fs::read(env.paths.resources_dir.join(format!("{ID_RES}.png"))).unwrap(),
            res_bytes.to_vec()
        );

        // 元数据调和入库
        let note_meta: (String, String) = env
            .conn
            .query_row(
                "SELECT title, status FROM notes WHERE id = ?1",
                rusqlite::params![ID_1],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(note_meta, ("云端笔记".to_string(), "draft".to_string()));
        let tags: Vec<String> = {
            let mut stmt = env
                .conn
                .prepare(
                    "SELECT t.name FROM tags t JOIN note_tags nt ON nt.tag_id = t.id \
                     WHERE nt.note_id = ?1",
                )
                .unwrap();
            let rows = stmt
                .query_map(rusqlite::params![ID_1], |r| r.get::<_, String>(0))
                .unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(tags, vec!["云".to_string()]);
        let res_size: i64 = env
            .conn
            .query_row(
                "SELECT size_bytes FROM resources WHERE id = ?1",
                rusqlite::params![ID_RES],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(res_size, res_bytes.len() as i64);

        // 本地基线 + 上次报告已写
        assert!(local_manifest_exists(&env));
        assert_eq!(read_local_manifest(&env).entries.len(), 2);
        assert!(last_run_exists(&env));

        // ---- 二次同步零变更 ----
        let report2 = run(&mut env, &config()).unwrap();
        assert!(report2.uploads.is_empty());
        assert!(report2.downloads.is_empty());
        assert_eq!(report2.unchanged, 2);
    }

    // ---- 全流程 2：单端变更回环（新增 → 同步 → 零变更 → 删除 → 墓碑 → 收敛）----
    #[test]
    fn single_device_change_loop() {
        let mut env = setup_env();
        let cfg = config();

        // 首次空同步：远端无清单 → 全空，但远端清单已建立
        let report = run(&mut env, &cfg).unwrap();
        assert!(report.uploads.is_empty() && report.downloads.is_empty());
        assert!(env.s3.has_remote_manifest());

        // 新增笔记 → 同步上传（对象 + 清单）
        let created = create_card(&mut env, "本地新笔记", "本地内容");
        let note_path = format!("notes/{}.md", created.summary.id);
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.uploads, vec![note_path.clone()]);
        assert_eq!(
            env.s3.get(&note_path).unwrap(),
            "本地内容".as_bytes().to_vec()
        );
        let uploaded_manifest = env.s3.remote_manifest();
        assert_eq!(uploaded_manifest.entries.len(), 1);
        assert_eq!(uploaded_manifest.entries[0].path, note_path);

        // 再同步：零变更
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.unchanged, 1);
        assert!(report.uploads.is_empty() && report.downloads.is_empty());

        // 删除笔记 → 墓碑 + 远端对象清理
        service::delete_note(&mut env.conn, &env.paths.notes_dir, &created.summary.id).unwrap();
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.deletes, vec![note_path.clone()]);
        assert!(env.s3.get(&note_path).is_none());
        let uploaded_manifest = env.s3.remote_manifest();
        assert_eq!(uploaded_manifest.entries.len(), 1);
        assert!(uploaded_manifest.entries[0].tombstone);

        // 再同步：墓碑收敛（清理对象 + 条目移除）
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.deletes, vec![note_path.clone()]);
        assert!(env.s3.remote_manifest().entries.is_empty());

        // 收敛后再同步：全空
        let report = run(&mut env, &cfg).unwrap();
        assert!(report.uploads.is_empty() && report.downloads.is_empty());
        assert!(report.deletes.is_empty());
    }

    // ---- 全流程 3：双端冲突 · 保留副本 ----
    #[test]
    fn two_device_conflict_preserve_copy() {
        let mut env = setup_env();
        let cfg = config();

        // 建立共同基线：v1 已同步
        let created = create_card(&mut env, "共同笔记", "v1");
        let note_path = format!("notes/{}.md", created.summary.id);
        run(&mut env, &cfg).unwrap();
        assert_eq!(env.s3.get(&note_path).unwrap(), "v1".as_bytes().to_vec());

        // 模拟设备 B：修改远端内容与清单
        let mut remote = env.s3.remote_manifest();
        remote.entries[0].sha256 = files::sha256_hex(b"b-v2");
        remote.entries[0].size_bytes = Some(4);
        remote.entries[0].mtime_ms = 5_000_000_000_000;
        if let Some(crate::sync::manifest::EntryMeta::Note { title, .. }) =
            remote.entries[0].meta.as_mut()
        {
            *title = "B 改的".to_string();
        }
        env.s3.put(&note_path, b"b-v2");
        env.s3.remote_manifest_bytes(&remote);

        // 本端也修改了同一笔记
        save_card(&mut env, &created, "本端改的", "a-v2");

        // 同步：保留副本 → 原路径留本端内容，远端内容落副本并入库
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.conflicts.len(), 1);
        assert_eq!(report.conflicts[0].path, note_path);
        assert_eq!(report.conflicts[0].winner, "local");
        let copy_path = report.conflicts[0].copy_path.clone().unwrap();
        assert!(copy_path.starts_with("notes/"));
        assert!(copy_path.ends_with(".md"));

        // 原路径 = 本端内容；副本 = 远端内容
        assert_eq!(
            std::fs::read(
                env.paths
                    .notes_dir
                    .join(format!("{}.md", created.summary.id))
            )
            .unwrap(),
            "a-v2".as_bytes().to_vec()
        );
        let copy_file_name = PathBuf::from(copy_path.replace('/', std::path::MAIN_SEPARATOR_STR))
            .file_name()
            .unwrap()
            .to_owned();
        assert_eq!(
            std::fs::read(env.paths.notes_dir.join(copy_file_name)).unwrap(),
            "b-v2".as_bytes().to_vec()
        );

        // 副本已入库为新笔记（标题带副本后缀）
        let copy_titles: Vec<String> = {
            let mut stmt = env
                .conn
                .prepare("SELECT title FROM notes WHERE title LIKE '%冲突副本%'")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(copy_titles, vec!["B 改的（冲突副本）".to_string()]);

        // 副本对象已回传云端，清单含两条
        assert_eq!(env.s3.get(&copy_path).unwrap(), "b-v2".as_bytes().to_vec());
        assert_eq!(env.s3.remote_manifest().entries.len(), 2);

        // 再同步：零变更
        let report = run(&mut env, &cfg).unwrap();
        assert!(report.uploads.is_empty() && report.downloads.is_empty());
        assert!(report.conflicts.is_empty());
    }

    // ---- 全流程 3b：双端冲突 · LWW（远端更新胜出）----
    #[test]
    fn two_device_conflict_lww_remote_newer_wins() {
        let mut env = setup_env();
        let mut cfg = config();
        cfg.conflict_strategy = ConflictStrategy::LatestWins;

        // 共同基线
        let created = create_card(&mut env, "共同笔记", "v1");
        let note_path = format!("notes/{}.md", created.summary.id);
        run(&mut env, &cfg).unwrap();

        // 设备 B 修改（mtime 极晚 → LWW 远端胜）
        let mut remote = env.s3.remote_manifest();
        remote.entries[0].sha256 = files::sha256_hex(b"b-v2");
        remote.entries[0].mtime_ms = i64::MAX / 2;
        remote.entries[0].size_bytes = Some(4);
        env.s3.put(&note_path, b"b-v2");
        env.s3.remote_manifest_bytes(&remote);

        // 本端修改
        save_card(&mut env, &created, "本端改的", "a-v2");

        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.conflicts.len(), 1);
        assert_eq!(report.conflicts[0].winner, "remote");
        assert_eq!(report.downloads, vec![note_path.clone()]);
        // 本端内容被远端覆盖，无副本文件
        assert_eq!(
            std::fs::read(
                env.paths
                    .notes_dir
                    .join(format!("{}.md", created.summary.id))
            )
            .unwrap(),
            "b-v2".as_bytes().to_vec()
        );
        assert_eq!(report.conflicts[0].copy_path, None);
        let copy_rows: i64 = env
            .conn
            .query_row(
                "SELECT COUNT(*) FROM notes WHERE title LIKE '%冲突副本%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(copy_rows, 0);
    }

    // ---- 全流程 4：上传阶段断连 → 两端清单与报告都不写 ----
    #[test]
    fn disconnect_during_upload_writes_no_manifests() {
        let mut env = setup_env();
        let cfg = config();

        create_card(&mut env, "其一", "c1");
        create_card(&mut env, "其二", "c2");

        // 按路径排序在后的一条上传断连（只看正文文件；.info.md 为本地版本说明，不参与同步）
        let mut note_files: Vec<String> = std::fs::read_dir(&env.paths.notes_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_file())
            .map(|e| format!("notes/{}", e.file_name().to_string_lossy()))
            .filter(|name| name.ends_with(".md") && !name.ends_with(".info.md"))
            .collect();
        note_files.sort();
        assert_eq!(note_files.len(), 2);
        env.s3.fail_on(&note_files[1]);

        let err = run(&mut env, &cfg).unwrap_err();
        assert!(matches!(err, AppError::Storage(_)));

        // 断连不落盘：本地基线、远端清单、上次报告都不存在
        assert!(!local_manifest_exists(&env));
        assert!(!env.s3.has_remote_manifest());
        assert!(!last_run_exists(&env));
        // 已上传对象保留（合法变更不回滚），本地文件不受影响
        assert!(env.s3.get(&note_files[0]).is_some());
        assert!(env
            .paths
            .notes_dir
            .join(note_files[1].strip_prefix("notes/").unwrap())
            .exists());

        // 清除断连后重试可收敛
        env.s3.clear_failures();
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.uploads.len(), 2);
        assert!(local_manifest_exists(&env));
        assert!(env.s3.has_remote_manifest());
    }

    // ---- 全流程 5：下载阶段断连 → 已下载文件保留，清单不写 ----
    #[test]
    fn disconnect_during_download_keeps_downloaded_files() {
        let mut env = setup_env();

        let body1 = "远端一";
        let body2 = "远端二";
        let mut remote = Manifest::default();
        remote.entries.push(note_entry(NOTE_1, body1, "其一"));
        remote.entries.push(note_entry(NOTE_2, body2, "其二"));
        env.s3.put(NOTE_1, body1.as_bytes());
        env.s3.put(NOTE_2, body2.as_bytes());
        env.s3.remote_manifest_bytes(&remote);
        env.s3.fail_on(NOTE_2);

        let err = run(&mut env, &config()).unwrap_err();
        assert!(matches!(err, AppError::Storage(_)));

        // 已下载的第一个文件保留（合法变更不回滚），第二个未落盘
        assert_eq!(
            std::fs::read(env.paths.notes_dir.join(format!("{ID_1}.md"))).unwrap(),
            body1.as_bytes().to_vec()
        );
        assert!(!env.paths.notes_dir.join(format!("{ID_2}.md")).exists());
        // 本地基线、远端清单、报告都不写（远端清单仍是原内容）
        assert!(!local_manifest_exists(&env));
        assert_eq!(env.s3.remote_manifest(), remote);
        assert!(!last_run_exists(&env));

        // 清除断连后重试收敛：N1 内容未变，仅补下载 N2
        env.s3.clear_failures();
        let report = run(&mut env, &config()).unwrap();
        assert_eq!(report.downloads.len(), 1);
        assert_eq!(
            std::fs::read(env.paths.notes_dir.join(format!("{ID_2}.md"))).unwrap(),
            body2.as_bytes().to_vec()
        );
    }

    #[test]
    fn drawio_sync_pairs_xml_and_metadata_including_conflicts() {
        const DOC: &str = "drawio/模型.drawio";
        const META: &str = "drawio/模型.drawio.meta.json";
        let cfg = config();
        let mut a = setup_env();
        std::fs::create_dir_all(&a.paths.drawio_dir).unwrap();
        std::fs::write(a.paths.root.join(DOC), "<v1/>").unwrap();
        std::fs::write(a.paths.root.join(META), "{}").unwrap();
        std::fs::write(a.paths.drawio_dir.join("杂项.json"), "{}").unwrap();
        std::fs::write(a.paths.drawio_dir.join("模型.drawio.tmp"), "x").unwrap();
        assert_eq!(run(&mut a, &cfg).unwrap().uploads, [DOC, META]);
        let mut b = setup_env();
        std::mem::swap(&mut a.s3, &mut b.s3);
        assert_eq!(run(&mut b, &cfg).unwrap().downloads, [DOC, META]);
        assert_eq!(std::fs::read_to_string(b.paths.root.join(META)).unwrap(), "{}");

        for modify_xml in [true, false] {
            if modify_xml {
                std::fs::write(a.paths.root.join(DOC), "<a/>").unwrap();
                std::fs::write(b.paths.root.join(DOC), "<b/>").unwrap();
            }
            let local = format!(r#"{{"tags":["a{modify_xml}"]}}"#);
            let remote = format!(r#"{{"tags":["b{modify_xml}"]}}"#);
            std::fs::write(a.paths.root.join(META), &local).unwrap();
            std::fs::write(b.paths.root.join(META), &remote).unwrap();
            run(&mut b, &cfg).unwrap();
            std::mem::swap(&mut a.s3, &mut b.s3);
            let report = run(&mut a, &cfg).unwrap();
            let sidecar = report.conflicts.iter().find(|item| item.path == META)
                .unwrap().copy_path.as_ref().unwrap();
            let copy = sidecar.strip_suffix(".meta.json").unwrap();
            assert!(copy.starts_with("drawio/conflict-") && copy.ends_with(".drawio"));
            assert_eq!(a.s3.get(copy).unwrap(), if modify_xml { b"<b/>" } else { b"<a/>" });
            assert_eq!(a.s3.get(sidecar).unwrap(), remote.as_bytes());
            assert_eq!(std::fs::read_to_string(a.paths.root.join(META)).unwrap(), local);
            assert!(run(&mut a, &cfg).unwrap().conflicts.is_empty());
            std::mem::swap(&mut a.s3, &mut b.s3);
            run(&mut b, &cfg).unwrap();
        }
        std::fs::remove_file(b.paths.root.join(DOC)).unwrap();
        std::fs::remove_file(b.paths.root.join(META)).unwrap();
        run(&mut b, &cfg).unwrap();
        std::mem::swap(&mut a.s3, &mut b.s3);
        run(&mut a, &cfg).unwrap();
        assert!(!a.paths.root.join(DOC).exists());
        assert!(!a.paths.root.join(META).exists());
    }

    #[test]
    fn sync_rejects_download_and_delete_after_local_edit() {
        let mut env = setup_env();
        let note = create_card(&mut env, "扫描后编辑", "new");
        let path = format!("notes/{}.md", note.summary.id);
        for bytes in [Some(b"remote".as_slice()), None] {
            let result = apply_local_change(
                &mut env.conn, &env.paths, &path, Some(&files::sha256_hex(b"old")), bytes
            );
            assert!(result.is_err());
            assert_eq!(std::fs::read(env.paths.root.join(&path)).unwrap(), b"new");
        }
    }

    // ---- 全流程 6：流程图文档（自包含，meta=None）同步回归 ----
    #[test]
    fn flowcharts_docs_sync_end_to_end_without_db_rows() {
        let mut env = setup_env();
        let cfg = config();
        const FLOW: &str = "flowcharts/下单流程.md";
        const FLOW_V1: &str = "---\ntitle: 下单流程\n---\n\n- 打开商城\n  - 浏览商品\n";
        std::fs::write(env.paths.flowcharts_dir.join("下单流程.md"), FLOW_V1).unwrap();

        // 本端新增 → 上传（scan 纳入 flowcharts + validate 放行）
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.uploads, vec![FLOW.to_string()]);
        assert_eq!(env.s3.get(FLOW).unwrap(), FLOW_V1.as_bytes().to_vec());

        // 本端删除 → 墓碑 + 远端对象清理
        std::fs::remove_file(env.paths.flowcharts_dir.join("下单流程.md")).unwrap();
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.deletes, vec![FLOW.to_string()]);
        assert!(env.s3.get(FLOW).is_none());

        // 对端新建（meta=None 清单条目）→ 本端重新拉取落盘，SQLite 不产生行
        let mut remote = Manifest::default();
        remote.entries.push(ManifestEntry {
            path: FLOW.to_string(),
            sha256: files::sha256_hex(FLOW_V1.as_bytes()),
            mtime_ms: 2_000,
            size_bytes: None,
            tombstone: false,
            meta: None,
        });
        env.s3.put(FLOW, FLOW_V1.as_bytes());
        env.s3.remote_manifest_bytes(&remote);
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.downloads, vec![FLOW.to_string()]);
        assert_eq!(
            std::fs::read(env.paths.flowcharts_dir.join("下单流程.md")).unwrap(),
            FLOW_V1.as_bytes().to_vec()
        );
        // 调和对 meta=None 全程跳过：notes/resources 均无行
        let notes_rows: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        let resources_rows: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM resources", [], |r| r.get(0))
            .unwrap();
        assert_eq!((notes_rows, resources_rows), (0, 0));

        // 再同步：零变更
        let report = run(&mut env, &cfg).unwrap();
        assert!(report.uploads.is_empty() && report.downloads.is_empty());
        assert_eq!(report.unchanged, 1);
    }

    // ---- 全流程 7：笔记模板（自包含，meta=None）同步回归 ----
    #[test]
    fn templates_sync_end_to_end_without_db_rows() {
        let mut env = setup_env();
        let cfg = config();
        const TPL: &str = "templates/读书笔记模板.md";
        const TPL_V1: &str = "---\nkind: long\ntags: [读书, 输出]\n---\n\n## 一句话总结\n\n- \n";
        std::fs::write(env.paths.templates_dir.join("读书笔记模板.md"), TPL_V1).unwrap();

        // 本端新增 → 上传（scan 纳入 templates + validate 放行）
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.uploads, vec![TPL.to_string()]);
        assert_eq!(env.s3.get(TPL).unwrap(), TPL_V1.as_bytes().to_vec());

        // 本端删除 → 墓碑 + 远端对象清理（删除传播）
        std::fs::remove_file(env.paths.templates_dir.join("读书笔记模板.md")).unwrap();
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.deletes, vec![TPL.to_string()]);
        assert!(env.s3.get(TPL).is_none());

        // 对端新建（meta=None 清单条目）→ 本端重新拉取落盘，SQLite 不产生行
        let mut remote = Manifest::default();
        remote.entries.push(ManifestEntry {
            path: TPL.to_string(),
            sha256: files::sha256_hex(TPL_V1.as_bytes()),
            mtime_ms: 2_000,
            size_bytes: None,
            tombstone: false,
            meta: None,
        });
        env.s3.put(TPL, TPL_V1.as_bytes());
        env.s3.remote_manifest_bytes(&remote);
        let report = run(&mut env, &cfg).unwrap();
        assert_eq!(report.downloads, vec![TPL.to_string()]);
        assert_eq!(
            std::fs::read(env.paths.templates_dir.join("读书笔记模板.md")).unwrap(),
            TPL_V1.as_bytes().to_vec()
        );
        // 调和对 meta=None 全程跳过：notes/resources 均无行
        let notes_rows: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM notes", [], |r| r.get(0))
            .unwrap();
        let resources_rows: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM resources", [], |r| r.get(0))
            .unwrap();
        assert_eq!((notes_rows, resources_rows), (0, 0));

        // 再同步：零变更
        let report = run(&mut env, &cfg).unwrap();
        assert!(report.uploads.is_empty() && report.downloads.is_empty());
        assert_eq!(report.unchanged, 1);
    }

    #[test]
    fn prompt_template_nested_file_syncs_and_downloads() {
        let mut env = setup_env();
        let cfg = config();
        let id = "00000000-0000-4000-8000-000000000001";
        let dir = env.paths.templates_dir.join("ai-prompts");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(format!("{id}.md"));
        let content = format!(r#"{{"id":"{id}","name":"摘要","content":"{{{{主题}}}}"}}"#);
        std::fs::write(&file, &content).unwrap();
        let path = format!("templates/ai-prompts/{id}.md");
        assert_eq!(run(&mut env, &cfg).unwrap().uploads, vec![path.clone()]);
        std::fs::remove_file(&file).unwrap();
        let local = super::super::manifest::scan_local(&env.paths, &env.conn).unwrap();
        assert!(local.entry(&path).is_none());
        // A fresh device with no baseline downloads the remote object.
        let mut fresh = setup_env();
        *fresh.s3.objects.lock().unwrap() = env.s3.objects.lock().unwrap().clone();
        assert_eq!(run(&mut fresh, &cfg).unwrap().downloads, vec![path]);
        assert_eq!(
            std::fs::read_to_string(
                fresh
                    .paths
                    .templates_dir
                    .join("ai-prompts")
                    .join(format!("{id}.md"))
            )
            .unwrap(),
            content
        );
    }

    // ---- 互斥标志 ----
    #[test]
    fn try_begin_sync_is_exclusive() {
        let guard = SyncRunGuard::new();
        assert!(!guard.is_running());
        let running = try_begin_sync(&guard).unwrap();
        assert!(guard.is_running());
        let err = match try_begin_sync(&guard) {
            Ok(_) => panic!("运行中不应允许再次开始"),
            Err(err) => err,
        };
        assert!(matches!(err, AppError::InvalidInput(_)));
        drop(running);
        assert!(!guard.is_running());
        let _again = try_begin_sync(&guard).unwrap();
    }

    // ---- 报告/记录序列化 ----
    #[test]
    fn sync_report_roundtrips_through_settings() {
        let env = setup_env();
        let record = SyncLastRunRecord {
            finished_at: now_rfc3339(),
            report: SyncReport {
                uploads: vec![NOTE_1.to_string()],
                downloads: vec![NOTE_2.to_string()],
                conflicts: vec![ConflictItem {
                    path: NOTE_1.to_string(),
                    copy_path: Some(RES_1.to_string()),
                    winner: "local".to_string(),
                }],
                deletes: vec![RES_1.to_string()],
                unchanged: 3,
                finished_at: now_rfc3339(),
            },
        };
        let json = serde_json::to_string(&record).unwrap();
        config::save_setting(&env.conn, SYNC_LAST_RUN_SETTINGS_KEY, &json).unwrap();
        assert!(json.contains("\"finishedAt\""));
        assert!(json.contains("\"copyPath\""));
        let loaded = load_last_run(&env.conn).unwrap();
        assert_eq!(loaded.report, record.report);
        assert_eq!(loaded.finished_at, record.finished_at);
    }
}
