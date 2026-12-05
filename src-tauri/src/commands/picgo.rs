//! PicGo 图床命令（PRD R1/design.md §2）：配置读写、资源图片上传、连接测试。
//!
//! IPC 契约（前端 `lib/api.ts` 对齐，全部 camelCase）：
//! - `get_picgo_config` → `{ serverUrl, pasteImageMode }`；
//! - `save_picgo_config` → 入参嵌套 `{ config }`，校验后落库并返回持久化值；
//! - `upload_picgo_image(resourceId)` → `{ url }`：读资源文件 bytes → multipart →
//!   `POST {serverUrl}/upload`；资源缺失 → ResourceNotFound，非图片 → InvalidInput；
//! - `test_picgo_connection` → `{ ok, message }`：用当前已保存的 server_url 探测，
//!   不可达也返回 `ok:false` 而非命令错误（供面板就地展示，参照 test_sync_connection）。

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::picgo::client;
use crate::picgo::config::{self, PasteImageMode, PicgoConfig};
use crate::storage::library::{LibraryRuntime, LibraryState};

fn lock_library(state: &LibraryState) -> AppResult<std::sync::MutexGuard<'_, LibraryRuntime>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Storage("笔记库状态不可用（锁已被污染）".to_string()))
}

/// 配置的对外形态（无 secret 类字段，直接回传全部持久化字段）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoConfigPublic {
    pub server_url: String,
    pub paste_image_mode: PasteImageMode,
}

fn to_public(config: &PicgoConfig) -> PicgoConfigPublic {
    PicgoConfigPublic {
        server_url: config.server_url.clone(),
        paste_image_mode: config.paste_image_mode,
    }
}

/// 保存入参（缺省值与持久化模型一致）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoConfigInput {
    #[serde(default = "default_server_url")]
    pub server_url: String,
    #[serde(default)]
    pub paste_image_mode: PasteImageMode,
}

fn default_server_url() -> String {
    config::DEFAULT_PICGO_SERVER_URL.to_string()
}

#[tauri::command]
pub async fn get_picgo_config(library: State<'_, LibraryState>) -> AppResult<PicgoConfigPublic> {
    let rt = lock_library(&library)?;
    Ok(to_public(&config::load_picgo_config(&rt.conn)))
}

/// 保存配置：trim 服务器地址 → 校验（http(s) URL + mode 枚举）→ 落库 → 返回持久化值。
#[tauri::command]
pub async fn save_picgo_config(
    library: State<'_, LibraryState>,
    config: PicgoConfigInput,
) -> AppResult<PicgoConfigPublic> {
    let merged = PicgoConfig {
        server_url: config.server_url.trim().to_string(),
        paste_image_mode: config.paste_image_mode,
    };
    let rt = lock_library(&library)?;
    let saved = config::save_picgo_config(&rt.conn, &merged)?;
    Ok(to_public(&saved))
}

/// `upload_picgo_image` 返回：云端 URL（前端用它替换 resource:// 引用）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoUploadResult {
    pub url: String,
}

/// 上传资源库图片到 PicGo 图床：读取（线程池）→ multipart → `POST /upload`。
#[tauri::command]
pub async fn upload_picgo_image(
    library: State<'_, LibraryState>,
    resource_id: String,
) -> AppResult<PicgoUploadResult> {
    // 单次持锁取齐：保存的 server_url + 资源校验（存在且为图片）
    let (server_url, item, path) = {
        let rt = lock_library(&library)?;
        let server_url = config::load_picgo_config(&rt.conn).server_url;
        let (item, path) =
            client::resolve_image_resource(&rt.conn, &rt.paths.resources_dir, &resource_id)?;
        (server_url, item, path)
    };
    let extension = item.extension.clone();
    // 大图文件读取放线程池，避免阻塞异步运行时
    let bytes = tauri::async_runtime::spawn_blocking(move || std::fs::read(&path))
        .await
        .map_err(|err| AppError::Storage(format!("读取资源文件任务异常: {err}")))?
        .map_err(AppError::Io)?;
    let url = client::upload_image(&server_url, &extension, bytes).await?;
    Ok(PicgoUploadResult { url })
}

/// 测试连接结果（参照 SyncTestConnectionResult：失败不抛错，就地展示）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PicgoTestConnectionResult {
    pub ok: bool,
    pub message: String,
}

/// 用当前已保存的 server_url 探测 PicGo；可达 → ok:true + PicGo message，
/// 不可达 → ok:false + 归一错误文案（含「请确认 PicGo 已运行并在设置中开启 Server」）。
#[tauri::command]
pub async fn test_picgo_connection(
    library: State<'_, LibraryState>,
) -> AppResult<PicgoTestConnectionResult> {
    let server_url = {
        let rt = lock_library(&library)?;
        config::load_picgo_config(&rt.conn).server_url
    };
    match client::test_connection(&server_url).await {
        Ok(message) => Ok(PicgoTestConnectionResult { ok: true, message }),
        Err(err) => Ok(PicgoTestConnectionResult {
            ok: false,
            message: err.to_string(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_defaults_fill_server_url_and_library_mode() {
        // 前端只传部分字段时，缺省回填默认地址与 library 模式
        let input: PicgoConfigInput = serde_json::from_str("{}").unwrap();
        assert_eq!(input.server_url, config::DEFAULT_PICGO_SERVER_URL);
        assert_eq!(input.paste_image_mode, PasteImageMode::Library);

        let input: PicgoConfigInput = serde_json::from_str(
            r#"{"serverUrl":"https://picgo.example.com","pasteImageMode":"upload"}"#,
        )
        .unwrap();
        assert_eq!(input.server_url, "https://picgo.example.com");
        assert_eq!(input.paste_image_mode, PasteImageMode::Upload);
    }

    #[test]
    fn to_public_keeps_camel_case_contract() {
        let config = PicgoConfig {
            server_url: "http://127.0.0.1:36677".to_string(),
            paste_image_mode: PasteImageMode::Upload,
        };
        let public = to_public(&config);
        let json = serde_json::to_value(&public).unwrap();
        assert_eq!(json["serverUrl"], "http://127.0.0.1:36677");
        assert_eq!(json["pasteImageMode"], "upload");
    }
}
