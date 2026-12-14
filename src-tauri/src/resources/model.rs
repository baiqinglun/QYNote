//! 资料库域模型（serde 全部 `rename_all = "camelCase"`，与前端 `src/lib/types.ts` 对齐）。

use std::str::FromStr;

use serde::{Deserialize, Serialize};

/// 资料文件分类：按后缀与 MIME 自动归纳，便于筛选与图标展示。
/// `Web` 为网页收藏（`<id>.web` 载体文件 + DB 行），仅经显式入口设置；
/// `Audio`/`Video` 由原 `Media` 拆分（SCHEMA_V15 迁移历史行）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourceCategory {
    Document,
    Image,
    Audio,
    Video,
    Archive,
    Other,
    Web,
}

impl ResourceCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            ResourceCategory::Document => "document",
            ResourceCategory::Image => "image",
            ResourceCategory::Audio => "audio",
            ResourceCategory::Video => "video",
            ResourceCategory::Archive => "archive",
            ResourceCategory::Other => "other",
            ResourceCategory::Web => "web",
        }
    }
}

impl FromStr for ResourceCategory {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "document" => Ok(ResourceCategory::Document),
            "image" => Ok(ResourceCategory::Image),
            "audio" => Ok(ResourceCategory::Audio),
            "video" => Ok(ResourceCategory::Video),
            "archive" => Ok(ResourceCategory::Archive),
            "other" => Ok(ResourceCategory::Other),
            "web" => Ok(ResourceCategory::Web),
            other => Err(format!("未知的资料分类: {other}")),
        }
    }
}

/// 资料库文件元数据条目。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceItem {
    pub id: String,
    pub name: String,
    pub extension: String,
    pub mime_type: String,
    pub size_bytes: i64,
    pub sha256: String,
    pub category: ResourceCategory,
    pub description: String,
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    pub source_path: Option<String>,
    /// 网页地址；仅 category = web 的条目有值，文件型恒为空串。
    pub url: String,
}

/// `add_resource` 入参。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddResourceInput {
    pub name: String,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub data_base64: String,
}

/// `add_resource_from_path` 入参：直接从本地磁盘路径流式复制，不受 WebView 内存/大小限制。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddResourceFromPathInput {
    pub path: String,
    #[serde(default)]
    pub link: bool,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// `update_resource` 入参。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResourceInput {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

/// `add_web_resource` 入参：新增网页收藏（纯 DB 条目，不落盘文件）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddWebResourceInput {
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// `update_web_resource` 入参：更新网页收藏；`tags` 为 `None` 时保留现有标签。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateWebResourceInput {
    pub id: String,
    pub title: String,
    pub url: String,
    pub description: String,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

/// 预览类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourcePreviewKind {
    Image,
    Text,
    Pdf,
    Unsupported,
}

/// `read_resource_preview` 返回结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourcePreview {
    pub id: String,
    pub mime_type: String,
    pub kind: ResourcePreviewKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
}
