//! 同步命令（PRD R2/R4）：配置读写（sk 只写不读）、测试连接、立即同步、状态查询。
//!
//! - `get_sync_config` 返回 `SyncConfigPublic`：AccessKeySecret 不回传，仅 `hasSecret`；
//! - `save_sync_config` 的 `secret` 语义：`None` = 保持原值，`Some("")` = 清除；
//! - `sync_now` 参照 `ai_agent_start` 模式后台 spawn，命令立即返回；互斥由
//!   `SyncRunGuard` 保证（进行中再触发返回 `InvalidInput`）。

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use crate::error::{AppError, AppResult};
use crate::storage::library::{LibraryRuntime, LibraryState};
use crate::sync::config::{self, ConflictStrategy, ResourceSyncRule, SyncConfig};
use crate::sync::engine::{self, SyncLastRunRecord, SyncRunGuard};
use crate::sync::s3::{S3Client, S3Ops};
use std::collections::BTreeMap;

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("笔记库状态被占用".to_string()))
}

/// 配置的对外形态：sk 不回传。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfigPublic {
    pub endpoint: String,
    pub bucket: String,
    pub prefix: String,
    pub access_key_id: String,
    pub has_secret: bool,
    pub configured: bool,
    pub conflict_strategy: ConflictStrategy,
    pub auto_sync_minutes: u32,
    pub resource_sync_rules: BTreeMap<String, ResourceSyncRule>,
}

fn to_public(config: &SyncConfig) -> SyncConfigPublic {
    SyncConfigPublic {
        endpoint: config.endpoint.clone(),
        bucket: config.bucket.clone(),
        prefix: config.prefix.clone(),
        access_key_id: config.access_key_id.clone(),
        has_secret: !config.access_key_secret.trim().is_empty(),
        configured: config.is_configured(),
        conflict_strategy: config.conflict_strategy,
        auto_sync_minutes: config.auto_sync_minutes,
        resource_sync_rules: config.resource_sync_rules.clone(),
    }
}

/// 保存入参（不含 secret；secret 走独立参数）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConfigInput {
    pub endpoint: String,
    pub bucket: String,
    #[serde(default)]
    pub prefix: String,
    pub access_key_id: String,
    #[serde(default)]
    pub conflict_strategy: ConflictStrategy,
    #[serde(default = "default_auto_sync_minutes")]
    pub auto_sync_minutes: u32,
    #[serde(default = "config::default_resource_sync_rules")]
    pub resource_sync_rules: BTreeMap<String, ResourceSyncRule>,
}

fn default_auto_sync_minutes() -> u32 {
    10
}

#[tauri::command]
pub fn get_sync_config(state: State<'_, LibraryState>) -> AppResult<SyncConfigPublic> {
    let guard = lock_library(&state)?;
    Ok(to_public(&config::load_sync_config(&guard.conn)))
}

#[tauri::command]
pub fn save_sync_config(
    state: State<'_, LibraryState>,
    config: SyncConfigInput,
    secret: Option<String>,
) -> AppResult<SyncConfigPublic> {
    let guard = lock_library(&state)?;
    let current = config::load_sync_config(&guard.conn);
    let merged = SyncConfig {
        endpoint: config.endpoint.trim().to_string(),
        bucket: config.bucket.trim().to_string(),
        prefix: config.prefix.trim().to_string(),
        access_key_id: config.access_key_id.trim().to_string(),
        access_key_secret: match secret {
            // None = 保持原值；Some("") = 清除
            None => current.access_key_secret.clone(),
            Some(value) => value.trim().to_string(),
        },
        conflict_strategy: config.conflict_strategy,
        auto_sync_minutes: config.auto_sync_minutes,
        resource_sync_rules: config.resource_sync_rules,
    };
    if merged.is_configured()
        || !merged.endpoint.is_empty()
        || !merged.bucket.is_empty()
        || !merged.access_key_id.is_empty()
    {
        // 有任一必填项时整体校验（给出具体缺失项）
        merged.validate()?;
    }
    let saved = config::save_sync_config(&guard.conn, &merged)?;
    Ok(to_public(&saved))
}

/// 测试连接结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTestConnectionResult {
    pub ok: bool,
    pub message: String,
}

/// 用已保存配置做 ListObjectsV2 探测；失败返回 `{ ok: false, message }`
/// 而非命令错误（供面板内联展示，不弹全局打断）。
#[tauri::command]
pub async fn test_sync_connection(
    state: State<'_, LibraryState>,
) -> AppResult<SyncTestConnectionResult> {
    let config = {
        let guard = lock_library(&state)?;
        config::load_sync_config(&guard.conn)
    };
    if !config.is_configured() {
        return Err(AppError::InvalidInput("请先配置同步参数".to_string()));
    }
    let client = S3Client::new(
        &config.endpoint,
        &config.bucket,
        &config.access_key_id,
        &config.access_key_secret,
    )?;
    match client.list_objects(&config.normalized_prefix()).await {
        Ok(_) => Ok(SyncTestConnectionResult {
            ok: true,
            message: "连接成功，存储桶可访问".to_string(),
        }),
        Err(err) => Ok(SyncTestConnectionResult {
            ok: false,
            message: err.to_string(),
        }),
    }
}

/// 立即同步：后台执行，命令立即返回（进度经 `sync://progress` 事件推送）。
#[tauri::command]
pub async fn sync_now(
    app: AppHandle,
    state: State<'_, LibraryState>,
    sync_guard: State<'_, SyncRunGuard>,
) -> AppResult<()> {
    let config = {
        let guard = lock_library(&state)?;
        let config = config::load_sync_config(&guard.conn);
        if !config.is_configured() {
            return Err(AppError::InvalidInput("请先配置同步参数".to_string()));
        }
        config
    };
    let running = engine::try_begin_sync(&sync_guard)?;
    let client = S3Client::new(
        &config.endpoint,
        &config.bucket,
        &config.access_key_id,
        &config.access_key_secret,
    )?;
    tauri::async_runtime::spawn(async move {
        if let Err(err) = engine::run_sync_started(app, config, client, running).await {
            log::warn!("手动同步失败: {err}");
        }
    });
    Ok(())
}

/// 同步状态：是否已配置、是否进行中、上次同步报告。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub configured: bool,
    pub running: bool,
    pub last_run: Option<SyncLastRunRecord>,
}

#[tauri::command]
pub async fn get_sync_status(
    state: State<'_, LibraryState>,
    sync_guard: State<'_, SyncRunGuard>,
) -> AppResult<SyncStatus> {
    let guard = lock_library(&state)?;
    let config = config::load_sync_config(&guard.conn);
    Ok(SyncStatus {
        configured: config.is_configured(),
        running: sync_guard.is_running(),
        last_run: engine::load_last_run(&guard.conn),
    })
}
