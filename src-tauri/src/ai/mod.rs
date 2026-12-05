//! AI 助手模块：OpenAI 兼容接口接入、Agent 工具调用循环、流式事件输出，
//! 以及知识库记忆层（`memory` 存储与 `consolidate` 整理，任务 11-30-ai-memory）。

pub mod agent;
pub mod chat_history;
pub mod consolidate;
pub mod memory;
pub mod model;
pub mod prompt_templates;
pub mod tools;
