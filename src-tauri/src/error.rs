//! 应用错误模型。
//!
//! 所有 Tauri 命令返回 `Result<T, AppError>`；序列化为
//! `{ code, message, currentVersion? }` 供前端按 `code` 分支处理（design.md §7）。

use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("笔记不存在: {0}")]
    NoteNotFound(String),

    #[error("资料文件不存在: {0}")]
    ResourceNotFound(String),

    #[error("版本冲突: 当前版本为 {current_version}")]
    VersionConflict { current_version: i64 },

    #[error("存储错误: {0}")]
    Storage(String),

    #[error("输入无效: {0}")]
    InvalidInput(String),

    #[error("AI 服务错误: {0}")]
    Ai(String),

    #[error("PicGo 图床错误: {0}")]
    Picgo(String),

    #[error("素材库错误: {0}")]
    Excallib(String),

    #[error("文件读写错误: {0}")]
    Io(#[from] std::io::Error),
}

impl From<rusqlite::Error> for AppError {
    fn from(err: rusqlite::Error) -> Self {
        AppError::Storage(format!("数据库错误: {err}"))
    }
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    fn code(&self) -> &'static str {
        match self {
            AppError::NoteNotFound(_) => "NOTE_NOT_FOUND",
            AppError::ResourceNotFound(_) => "RESOURCE_NOT_FOUND",
            AppError::VersionConflict { .. } => "VERSION_CONFLICT",
            AppError::Storage(_) => "STORAGE",
            AppError::InvalidInput(_) => "INVALID_INPUT",
            AppError::Ai(_) => "AI_ERROR",
            AppError::Picgo(_) => "PICGO_ERROR",
            AppError::Excallib(_) => "EXCALLIB_ERROR",
            AppError::Io(_) => "IO",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        #[derive(Serialize)]
        struct ErrorPayload {
            code: &'static str,
            message: String,
            #[serde(rename = "currentVersion", skip_serializing_if = "Option::is_none")]
            current_version: Option<i64>,
        }

        let current_version = match self {
            AppError::VersionConflict { current_version } => Some(*current_version),
            _ => None,
        };
        let payload = ErrorPayload {
            code: self.code(),
            message: self.to_string(),
            current_version,
        };
        payload.serialize(serializer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_version_conflict_with_current_version() {
        let err = AppError::VersionConflict { current_version: 3 };
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["code"], "VERSION_CONFLICT");
        assert_eq!(json["currentVersion"], 3);
        assert!(json["message"].as_str().unwrap().contains('3'));
    }

    #[test]
    fn serializes_plain_error_without_current_version() {
        let err = AppError::InvalidInput("标题不能为空".to_string());
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["code"], "INVALID_INPUT");
        assert!(json.get("currentVersion").is_none());
    }
}
