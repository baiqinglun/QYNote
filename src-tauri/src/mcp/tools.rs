//! MCP 工具集（PRD D3）：五个只读工具的定义（name/description/inputSchema）与实现。
//!
//! - 依赖注入 `McpDeps`（库连接 + 笔记/资料目录）：生产由服务线程短持库锁构建，
//!   测试用 tempdir 造库直连（见 rpc.rs / server.rs 测试）；
//! - 全部复用 notes / resources service 既有函数与 `extract_pdf_text`，
//!   本模块只做参数钳制、过滤与结果塑形，不直接写库；
//! - 错误统一为最终中文文本（`Err(String)`）：协议层映射为 result `isError:true`，
//!   不破坏 JSON-RPC 信封（MCP 语义，见 rpc.rs）。

use std::collections::HashSet;
use std::path::Path;
use std::str::FromStr;

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::notes::service as notes_service;
use crate::pipeline::pdf::extract_pdf_text;
use crate::resources::model::{ResourceCategory, ResourceItem};
use crate::resources::service as resources_service;

/// 笔记正文读取上限（字节，PRD D3：超出截断并附说明）。
pub const MAX_NOTE_CONTENT_BYTES: usize = 200 * 1024;
/// 资源文本上限（字节，PRD D3：PDF 抽取 100KB；文本类直读同上限）。
pub const MAX_RESOURCE_TEXT_BYTES: usize = 100 * 1024;
/// 检索结果预览长度（字符，PRD D3：正文前 200 字）。
pub const SEARCH_PREVIEW_CHARS: usize = 200;

/// 工具依赖：库连接与目录上下文（调用方保证锁的存活期短于本结构）。
pub struct McpDeps<'a> {
    pub conn: &'a Connection,
    pub notes_dir: &'a Path,
    pub resources_dir: &'a Path,
}

/// 五个工具的静态定义（`tools/list` 返回体）。
pub fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "search_notes",
            "description": "检索本地笔记：按关键词匹配标题或正文，可按标签精确过滤；query 留空时仅按标签过滤（query 与 tag 均为空则返回最近的笔记）。返回 id、标题、标签、更新时间与正文前 200 字预览。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "关键词（标题或正文包含即命中；留空则仅按标签过滤）" },
                    "tag": { "type": "string", "description": "按标签名精确过滤（可选）" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 20, "description": "返回条数上限，默认 10、最大 20" }
                },
                "required": []
            }
        }),
        json!({
            "name": "read_note",
            "description": "读取单条笔记的完整 Markdown 正文与元数据（正文超过 200KB 时截断并附说明）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "note_id": { "type": "string", "description": "笔记 id（UUID，来自 search_notes 结果）" }
                },
                "required": ["note_id"]
            }
        }),
        json!({
            "name": "list_resources",
            "description": "列出资料库条目（按更新时间倒序），可按关键词（名称或备注包含）与分类过滤。返回 id、名称、分类、大小与标签。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "keyword": { "type": "string", "description": "关键词（匹配名称或备注，可选）" },
                    "category": { "type": "string", "enum": ["document", "image", "audio", "video", "archive", "other", "web"], "description": "资料分类过滤（可选）" },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 50, "description": "返回条数上限，默认 20、最大 50" }
                },
                "required": []
            }
        }),
        json!({
            "name": "read_resource_text",
            "description": "读取资料库文件的文本内容：PDF 返回抽取文本（上限 100KB），txt/md/code 等文本类直读；网页资源返回标题、网址与备注；图片/音视频/压缩包等返回不支持文本抽取的说明。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "resource_id": { "type": "string", "description": "资料 id（UUID，来自 list_resources 结果）" }
                },
                "required": ["resource_id"]
            }
        }),
        json!({
            "name": "list_tags",
            "description": "列出全库笔记标签及使用计数（按计数降序）。",
            "inputSchema": { "type": "object", "properties": {}, "required": [] }
        }),
    ]
}

/// 分发并执行一个工具调用：`tools/call` 的实现层。
/// `args` 为 `params.arguments`（缺失或非对象时各字段按缺失处理）；
/// Err 为最终中文错误文本，由协议层映射为 `isError:true`。
pub fn call_tool(name: &str, args: &Value, deps: &McpDeps) -> Result<Value, String> {
    match name {
        "search_notes" => tool_search_notes(args, deps),
        "read_note" => tool_read_note(args, deps),
        "list_resources" => tool_list_resources(args, deps),
        "read_resource_text" => tool_read_resource_text(args, deps),
        "list_tags" => tool_list_tags(deps),
        other => Err(format!("未知工具: {other}")),
    }
}

// ---------------------------------------------------------------------------
// 参数与文本辅助
// ---------------------------------------------------------------------------

/// 取 trim 后非空的字符串参数；缺失 / 空白 / 类型不符统一为 None。
fn arg_text(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// limit 参数钳制（1..=max，缺省 default）；非正整数回退默认值。
fn arg_limit(args: &Value, default: usize, max: usize) -> usize {
    args.get("limit")
        .and_then(Value::as_u64)
        .map(|raw| (raw as usize).clamp(1, max))
        .unwrap_or(default)
}

/// 按字节预算截断 UTF-8 文本（在字符边界收口），返回 (文本, 是否截断)。
fn truncate_bytes(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// 截断后的统一说明（拼在文本尾部，调用方可感知内容不完整）。
fn truncation_note(label: &str) -> String {
    format!("\n\n[注意：内容超过 {label} 上限，已截断]")
}

/// 读取笔记正文文件（id 必须已验证为 UUID 才可拼路径）；文件缺失按空内容处理。
fn read_note_file(notes_dir: &Path, id: &str) -> String {
    let path = notes_dir.join(format!("{id}.md"));
    match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(_) => String::new(),
    }
}

/// 组装带截断标注的文本载荷：截断时在尾部追加说明并置 `truncated: true`。
fn text_payload(mut base: Value, text: &str, max_bytes: usize, label: &str) -> Value {
    let (content, truncated) = truncate_bytes(text, max_bytes);
    let final_text = if truncated {
        format!("{content}{}", truncation_note(label))
    } else {
        content
    };
    base["text"] = Value::String(final_text);
    if truncated {
        base["truncated"] = Value::Bool(true);
    }
    base
}

// ---------------------------------------------------------------------------
// 工具实现
// ---------------------------------------------------------------------------

/// search_notes：标题/正文关键词命中 + 标签精确过滤 + limit 钳制（1..=20 默认 10）。
fn tool_search_notes(args: &Value, deps: &McpDeps) -> Result<Value, String> {
    let query = arg_text(args, "query").unwrap_or_default();
    let tag = arg_text(args, "tag");
    let limit = arg_limit(args, 10, 20);

    // 标签过滤：note_tags → tags 名精确匹配（命中集合为空表示无笔记挂该标签）
    let tagged_ids: Option<HashSet<String>> = match &tag {
        Some(tag_name) => {
            let mut stmt = deps
                .conn
                .prepare(
                    "SELECT nt.note_id FROM note_tags nt \
                     JOIN tags t ON nt.tag_id = t.id WHERE t.name = ?1",
                )
                .map_err(|err| format!("查询标签失败: {err}"))?;
            let rows = stmt
                .query_map(params![tag_name], |row| row.get::<_, String>(0))
                .map_err(|err| format!("查询标签失败: {err}"))?;
            let mut ids = HashSet::new();
            for row in rows {
                ids.insert(row.map_err(|err| format!("查询标签失败: {err}"))?);
            }
            Some(ids)
        }
        None => None,
    };

    // 全库摘要（updated_at 倒序）+ 全库标签映射（crate 内共享批量查询）
    let summaries = notes_service::list_notes(deps.conn, None).map_err(|err| err.to_string())?;
    let tags_map = notes_service::query_all_note_tags(deps.conn).map_err(|err| err.to_string())?;

    let query_lower = query.to_lowercase();
    let mut results = Vec::new();
    for summary in summaries {
        if results.len() >= limit {
            break;
        }
        if let Some(ids) = &tagged_ids {
            if !ids.contains(&summary.id) {
                continue;
            }
        }
        // 正文匹配需读 md 文件；id 必须 UUID 才可拼路径（存量库可能存在非 UUID 导入行）
        let mut content = String::new();
        if !query_lower.is_empty() && uuid::Uuid::parse_str(&summary.id).is_ok() {
            content = read_note_file(deps.notes_dir, &summary.id);
        }
        if !query_lower.is_empty() {
            let title_hit = summary.title.to_lowercase().contains(&query_lower);
            let content_hit = content.to_lowercase().contains(&query_lower);
            if !title_hit && !content_hit {
                continue;
            }
        }
        let tags = tags_map.get(&summary.id).cloned().unwrap_or_default();
        let preview: String = content.chars().take(SEARCH_PREVIEW_CHARS).collect();
        results.push(json!({
            "id": summary.id,
            "title": summary.title,
            "tags": tags,
            "updatedAt": summary.updated_at,
            "preview": preview,
        }));
    }

    Ok(json!({ "results": results, "total": results.len() }))
}

/// read_note：完整 markdown（上限 200KB 截断加说明）。
fn tool_read_note(args: &Value, deps: &McpDeps) -> Result<Value, String> {
    let note_id =
        arg_text(args, "note_id").ok_or_else(|| "缺少参数 note_id（笔记 id）".to_string())?;
    let detail = notes_service::get_note(deps.conn, deps.notes_dir, &note_id)
        .map_err(|err| err.to_string())?;
    let (mut content, truncated) = truncate_bytes(&detail.content, MAX_NOTE_CONTENT_BYTES);
    if truncated {
        content.push_str(&truncation_note("200KB"));
    }
    let mut payload = json!({
        "id": detail.summary.id,
        "title": detail.summary.title,
        "kind": detail.summary.kind,
        "status": detail.summary.status,
        "tags": detail.tags,
        "updatedAt": detail.summary.updated_at,
        "content": content,
    });
    if truncated {
        payload["truncated"] = Value::Bool(true);
    }
    Ok(payload)
}

/// list_resources：keyword（名称/备注包含）+ category 过滤 + limit 钳制（1..=50 默认 20）。
fn tool_list_resources(args: &Value, deps: &McpDeps) -> Result<Value, String> {
    let keyword = arg_text(args, "keyword").unwrap_or_default();
    let limit = arg_limit(args, 20, 50);
    let category = match arg_text(args, "category") {
        Some(raw) => Some(ResourceCategory::from_str(&raw).map_err(|_| {
            format!(
                "参数 category 非法: {raw}（合法值: document/image/audio/video/archive/other/web）"
            )
        })?),
        None => None,
    };

    let items =
        resources_service::list_resources(deps.conn, category).map_err(|err| err.to_string())?;
    let keyword_lower = keyword.to_lowercase();
    let results: Vec<Value> = items
        .into_iter()
        .filter(|item| {
            keyword_lower.is_empty()
                || item.name.to_lowercase().contains(&keyword_lower)
                || item.description.to_lowercase().contains(&keyword_lower)
        })
        .take(limit)
        .map(|item| {
            json!({
                "id": item.id,
                "name": item.name,
                "category": item.category.as_str(),
                "sizeBytes": item.size_bytes,
                "tags": item.tags,
            })
        })
        .collect();

    Ok(json!({ "results": results, "total": results.len() }))
}

/// read_resource_text：pdf → 抽取文本（100KB 截断）；文本类直读；
/// image/media/archive/other → 说明回执（isError:false，由 Ok 返回体现）。
fn tool_read_resource_text(args: &Value, deps: &McpDeps) -> Result<Value, String> {
    let resource_id = arg_text(args, "resource_id")
        .ok_or_else(|| "缺少参数 resource_id（资料 id）".to_string())?;

    // 网页资源（category='web'）没有盘上文件：直接返回标题 + URL + 备注 文本
    let item = resources_service::read_resource_item(deps.conn, &resource_id)
        .map_err(|err| err.to_string())?;
    if item.category == ResourceCategory::Web {
        let mut text = format!("# {}\n{}", item.name, item.url);
        if !item.description.is_empty() {
            text.push_str(&format!("\n\n{}", item.description));
        }
        return Ok(text_payload(
            json!({
                "id": item.id,
                "name": item.name,
                "category": item.category.as_str(),
                "url": item.url,
            }),
            &text,
            MAX_RESOURCE_TEXT_BYTES,
            "100KB",
        ));
    }

    let (item, path) =
        resources_service::read_resource_with_path(deps.conn, deps.resources_dir, &resource_id)
            .map_err(|err| err.to_string())?;

    // PDF：走 pdf-extract 抽取文本层（扫描件无可提取文本为可辨识错误文案）
    if item.extension.eq_ignore_ascii_case("pdf")
        || item.mime_type.eq_ignore_ascii_case("application/pdf")
    {
        let extracted =
            extract_pdf_text(&path).map_err(|err| format!("PDF 文本抽取失败: {err}"))?;
        return Ok(text_payload(
            json!({
                "id": item.id,
                "name": item.name,
                "category": item.category.as_str(),
            }),
            &extracted.text,
            MAX_RESOURCE_TEXT_BYTES,
            "100KB",
        ));
    }

    // 文本类（Code 分类与 txt/md/markdown 文档）：直读文件
    if is_text_resource(&item) {
        let bytes = std::fs::read(&path).map_err(|err| format!("读取文件失败: {err}"))?;
        let raw = String::from_utf8_lossy(&bytes).into_owned();
        return Ok(text_payload(
            json!({
                "id": item.id,
                "name": item.name,
                "category": item.category.as_str(),
            }),
            &raw,
            MAX_RESOURCE_TEXT_BYTES,
            "100KB",
        ));
    }

    // 图片/音视频/压缩包及其他：说明性回执（仅元数据，协议层不置 isError）
    Ok(json!({
        "id": item.id,
        "name": item.name,
        "category": item.category.as_str(),
        "textExtractable": false,
        "text": format!(
            "该类型（{}）不支持文本抽取，仅返回元数据；如需查看内容请在 QYNote 资料库中预览原文件。",
            item.category.as_str()
        ),
    }))
}

/// 文本类资源判定：常见纯文本文档后缀（txt/md/markdown）；web 行视为可读。
fn is_text_resource(item: &ResourceItem) -> bool {
    if item.category == ResourceCategory::Web {
        return true;
    }
    matches!(
        item.extension.to_ascii_lowercase().as_str(),
        "txt" | "md" | "markdown"
    )
}

/// list_tags：标签 + 使用计数（计数降序）。
fn tool_list_tags(deps: &McpDeps) -> Result<Value, String> {
    let usages = notes_service::list_tags_with_count(deps.conn).map_err(|err| err.to_string())?;
    let tags: Vec<Value> = usages
        .into_iter()
        .map(|usage| json!({ "name": usage.name, "count": usage.count }))
        .collect();
    Ok(json!({ "tags": tags }))
}

// ---------------------------------------------------------------------------
// 测试：tempdir 造库（迁移 + 假笔记/假资源/假 PDF），逐工具覆盖正反分支
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::model::{CreateNoteInput, NoteKind};
    use crate::resources::model::{AddResourceInput, AddWebResourceInput};
    use crate::storage::db;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex, MutexGuard};

    /// 测试库环境：tempdir + 迁移后的连接 + notes/resources 目录。
    struct TestEnv {
        _dir: tempfile::TempDir,
        conn: Mutex<rusqlite::Connection>,
        notes_dir: PathBuf,
        resources_dir: PathBuf,
    }

    impl TestEnv {
        fn new() -> Arc<TestEnv> {
            let dir = tempfile::tempdir().unwrap();
            let conn = rusqlite::Connection::open(dir.path().join("test.db")).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
            db::run_migrations(&conn).unwrap();
            let notes_dir = dir.path().join("notes");
            let resources_dir = dir.path().join("resources");
            std::fs::create_dir_all(&notes_dir).unwrap();
            std::fs::create_dir_all(&resources_dir).unwrap();
            Arc::new(TestEnv {
                _dir: dir,
                conn: Mutex::new(conn),
                notes_dir,
                resources_dir,
            })
        }

        /// 短持锁构建 deps 并执行闭包（守卫存活期被闭包约束，不会跨调用泄漏）。
        fn with_deps<T>(&self, f: impl FnOnce(&McpDeps) -> T) -> T {
            let conn = self.conn.lock().unwrap();
            let deps = McpDeps {
                conn: &conn,
                notes_dir: &self.notes_dir,
                resources_dir: &self.resources_dir,
            };
            f(&deps)
        }

        fn lock_conn(&self) -> MutexGuard<'_, rusqlite::Connection> {
            self.conn.lock().unwrap()
        }
    }

    fn create_note(env: &TestEnv, title: &str, content: &str, tags: Vec<&str>) -> String {
        let mut conn = env.lock_conn();
        notes_service::create_note(
            &mut conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: title.to_string(),
                content: Some(content.to_string()),
                tags: tags.into_iter().map(str::to_string).collect(),
                properties: vec![],
            },
        )
        .unwrap()
        .summary
        .id
    }

    fn add_resource(env: &TestEnv, name: &str, mime: Option<&str>, bytes: &[u8]) -> ResourceItem {
        let mut conn = env.lock_conn();
        resources_service::add_resource(
            &mut conn,
            &env.resources_dir,
            AddResourceInput {
                name: name.to_string(),
                mime_type: mime.map(str::to_string),
                description: Some("测试资料".to_string()),
                tags: vec!["文献".to_string()],
                data_base64: resources_service::encode_base64(bytes),
            },
        )
        .unwrap()
    }

    #[test]
    fn search_notes_matches_title_and_content_chinese() {
        let env = TestEnv::new();
        let hit = create_note(&env, "注意力机制综述", "本文讨论 Transformer。", vec![]);
        let _miss = create_note(&env, "购物清单", "牛奶、鸡蛋", vec![]);
        // 命中在正文而非标题
        let body_hit = create_note(&env, "随手记", "提到了注意力机制的应用。", vec![]);

        env.with_deps(|deps| {
            let result =
                call_tool("search_notes", &json!({ "query": "注意力机制" }), deps).unwrap();
            let results = result["results"].as_array().unwrap();
            assert_eq!(results.len(), 2, "标题与正文命中都应返回: {result}");
            let ids: Vec<&str> = results.iter().map(|r| r["id"].as_str().unwrap()).collect();
            assert!(ids.contains(&hit.as_str()));
            assert!(ids.contains(&body_hit.as_str()));
            // 预览为正文前缀且不超过 200 字
            assert!(
                results[0]["preview"].as_str().unwrap().chars().count() <= SEARCH_PREVIEW_CHARS
            );
        });
    }

    #[test]
    fn search_notes_filters_by_tag_and_clamps_limit() {
        let env = TestEnv::new();
        for i in 0..5 {
            create_note(&env, &format!("标签笔记{i}"), "内容", vec!["论文"]);
            create_note(&env, &format!("无标签笔记{i}"), "内容", vec![]);
        }

        env.with_deps(|deps| {
            // 标签精确过滤 + limit 生效
            let result =
                call_tool("search_notes", &json!({ "tag": "论文", "limit": 2 }), deps).unwrap();
            let results = result["results"].as_array().unwrap();
            assert_eq!(results.len(), 2, "limit 生效: {result}");
            assert!(
                results
                    .iter()
                    .all(|r| r["tags"].as_array().unwrap().iter().any(|t| t == "论文")),
                "结果都应挂目标标签"
            );
            assert!(results[0]["updatedAt"].as_str().is_some(), "结果带更新时间");

            // 不存在的标签 → 空
            let result = call_tool("search_notes", &json!({ "tag": "不存在" }), deps).unwrap();
            assert_eq!(result["total"], 0);

            // query 为空且无 tag → 返回最近笔记（10 条在默认 limit 内）
            let result = call_tool("search_notes", &json!({}), deps).unwrap();
            assert_eq!(result["total"], 10, "{result}");

            // limit 越界钳制（999 → 20，笔记只有 10 条全返回）
            let result = call_tool("search_notes", &json!({ "limit": 999 }), deps).unwrap();
            assert_eq!(result["total"], 10, "{result}");
        });
    }

    #[test]
    fn read_note_returns_content_and_marks_truncation() {
        let env = TestEnv::new();
        let note = create_note(&env, "完整笔记", "# 标题\n\n正文内容", vec!["标签A"]);

        env.with_deps(|deps| {
            let result = call_tool("read_note", &json!({ "note_id": note }), deps).unwrap();
            assert_eq!(result["title"], "完整笔记");
            assert_eq!(result["content"], "# 标题\n\n正文内容");
            assert_eq!(result["tags"][0], "标签A");
            assert!(result.get("truncated").is_none());
        });

        // 超 200KB → 截断加说明
        let big = "字".repeat(250_000);
        let big_note = create_note(&env, "大笔记", &big, vec![]);
        env.with_deps(|deps| {
            let result = call_tool("read_note", &json!({ "note_id": big_note }), deps).unwrap();
            assert_eq!(result["truncated"], true);
            let content = result["content"].as_str().unwrap();
            assert!(content.contains("已截断"), "截断说明应附在尾部");
            assert!(content.len() <= MAX_NOTE_CONTENT_BYTES + 200);
        });

        env.with_deps(|deps| {
            // 不存在的笔记 → 中文错误
            let err = call_tool(
                "read_note",
                &json!({ "note_id": "00000000-0000-4000-8000-000000000001" }),
                deps,
            )
            .unwrap_err();
            assert!(err.contains("不存在"), "{err}");

            // 缺参数 → 中文错误
            let err = call_tool("read_note", &json!({}), deps).unwrap_err();
            assert!(err.contains("note_id"), "{err}");
        });
    }

    #[test]
    fn list_resources_filters_keyword_category_and_limit() {
        let env = TestEnv::new();
        add_resource(&env, "readme.md", None, b"# Hello");
        add_resource(
            &env,
            "photo.png",
            Some("image/png"),
            &[0x89, b'P', b'N', b'G'],
        );
        add_resource(&env, "song.mp3", Some("audio/mpeg"), b"id3");

        env.with_deps(|deps| {
            // 全量（默认 limit 20）
            let result = call_tool("list_resources", &json!({}), deps).unwrap();
            assert_eq!(result["total"], 3);

            // 关键词命中名称
            let result =
                call_tool("list_resources", &json!({ "keyword": "readme" }), deps).unwrap();
            let results = result["results"].as_array().unwrap();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0]["name"], "readme.md");
            assert_eq!(results[0]["category"], "document");
            assert_eq!(results[0]["tags"][0], "文献");
            assert!(results[0]["sizeBytes"].as_i64().is_some());

            // 分类过滤（audio）
            let result = call_tool("list_resources", &json!({ "category": "audio" }), deps).unwrap();
            let results = result["results"].as_array().unwrap();
            assert_eq!(results.len(), 1);
            assert_eq!(results[0]["name"], "song.mp3");

            // 非法分类 → 中文参数错
            let err =
                call_tool("list_resources", &json!({ "category": "media" }), deps).unwrap_err();
            assert!(err.contains("category 非法"), "{err}");

            // limit 钳制到 1..=50（0 → 1）
            let result = call_tool("list_resources", &json!({ "limit": 0 }), deps).unwrap();
            assert_eq!(result["total"], 1, "limit 0 钳为 1: {result}");
        });
    }

    #[test]
    fn read_resource_text_extracts_pdf_and_receipts_image() {
        let env = TestEnv::new();
        // 真 PDF fixture（正确 xref 的最小 PDF，含文本层）
        let stream = b"BT /F1 12 Tf 72 720 Td (Hello QYNote PDF) Tj ET\n";
        let pdf_item = add_resource(
            &env,
            "paper.pdf",
            Some("application/pdf"),
            &crate::pipeline::pdf::build_min_pdf(stream),
        );
        let png_item = add_resource(
            &env,
            "cover.png",
            Some("image/png"),
            &[0x89, b'P', b'N', b'G'],
        );
        let txt_item = add_resource(&env, "notes.txt", None, b"plain text content");

        env.with_deps(|deps| {
            // PDF → 抽取文本
            let result = call_tool(
                "read_resource_text",
                &json!({ "resource_id": pdf_item.id }),
                deps,
            )
            .unwrap();
            assert_eq!(result["category"], "document");
            let text = result["text"].as_str().unwrap();
            let normalized: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(
                normalized.contains("Hello"),
                "PDF 抽取文本应含 Hello: {normalized:?}"
            );

            // 图片 → 说明回执（Ok 返回，协议层不置 isError）
            let result = call_tool(
                "read_resource_text",
                &json!({ "resource_id": png_item.id }),
                deps,
            )
            .unwrap();
            assert_eq!(result["textExtractable"], false);
            assert!(
                result["text"].as_str().unwrap().contains("不支持文本抽取"),
                "{result}"
            );

            // txt → 直读
            let result = call_tool(
                "read_resource_text",
                &json!({ "resource_id": txt_item.id }),
                deps,
            )
            .unwrap();
            assert_eq!(result["text"], "plain text content");

            // 不存在的资料 → 中文错误
            let err = call_tool(
                "read_resource_text",
                &json!({ "resource_id": "00000000-0000-4000-8000-000000000002" }),
                deps,
            )
            .unwrap_err();
            assert!(err.contains("不存在"), "{err}");

            // 缺参数 → 中文错误
            let err = call_tool("read_resource_text", &json!({}), deps).unwrap_err();
            assert!(err.contains("resource_id"), "{err}");
        });
    }

    #[test]
    fn list_tags_returns_names_with_counts() {
        let env = TestEnv::new();
        create_note(&env, "甲", "内容", vec!["AI", "论文"]);
        create_note(&env, "乙", "内容", vec!["AI"]);

        env.with_deps(|deps| {
            let result = call_tool("list_tags", &json!({}), deps).unwrap();
            let tags = result["tags"].as_array().unwrap();
            assert_eq!(tags.len(), 2);
            assert_eq!(tags[0]["name"], "AI", "按计数降序: {result}");
            assert_eq!(tags[0]["count"], 2);
            assert_eq!(tags[1]["count"], 1);
        });
    }

    #[test]
    fn read_resource_text_web_item_returns_title_url_description() {
        let env = TestEnv::new();
        let web_item = {
            let mut conn = env.lock_conn();
            resources_service::add_web_resource(
                &mut conn,
                &env.resources_dir,
                AddWebResourceInput {
                    title: "Rust Book".to_string(),
                    url: "https://doc.rust-lang.org/book/".to_string(),
                    description: Some("入门教程".to_string()),
                    tags: vec!["rust".to_string()],
                },
            )
            .unwrap()
        };
        // description 为空时省略空段（仅标题行 + URL 行）
        let bare = {
            let mut conn = env.lock_conn();
            resources_service::add_web_resource(
                &mut conn,
                &env.resources_dir,
                AddWebResourceInput {
                    title: "无备注网页".to_string(),
                    url: "https://example.com".to_string(),
                    description: None,
                    tags: vec![],
                },
            )
            .unwrap()
        };

        env.with_deps(|deps| {
            // web 行 → 标题 + URL + 备注文本（不读文件路径、不报错）
            let result = call_tool(
                "read_resource_text",
                &json!({ "resource_id": web_item.id }),
                deps,
            )
            .unwrap();
            assert_eq!(result["category"], "web");
            assert_eq!(result["url"], "https://doc.rust-lang.org/book/");
            let text = result["text"].as_str().unwrap();
            assert!(text.starts_with("# Rust Book\n"), "首行标题: {text:?}");
            assert!(text.contains("https://doc.rust-lang.org/book/"), "{text:?}");
            assert!(text.contains("入门教程"), "备注段: {text:?}");

            let result = call_tool(
                "read_resource_text",
                &json!({ "resource_id": bare.id }),
                deps,
            )
            .unwrap();
            assert_eq!(
                result["text"].as_str().unwrap(),
                "# 无备注网页\nhttps://example.com"
            );

            // list_resources 天然兼容：web 分类过滤与输出
            let result = call_tool("list_resources", &json!({ "category": "web" }), deps).unwrap();
            assert_eq!(result["total"], 2);
            let results = result["results"].as_array().unwrap();
            assert!(results.iter().all(|item| item["category"] == "web"));
            let names: Vec<&str> = results
                .iter()
                .filter_map(|item| item["name"].as_str())
                .collect();
            assert!(names.contains(&"Rust Book"), "网页标题应作为名称: {names:?}");
            assert!(names.contains(&"无备注网页"), "网页标题应作为名称: {names:?}");
        });
    }

    #[test]
    fn unknown_tool_reports_chinese_error() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            let err = call_tool("no_such_tool", &json!({}), deps).unwrap_err();
            assert!(err.contains("未知工具"), "{err}");
        });
    }

    #[test]
    fn limit_and_truncation_helpers_behave() {
        assert_eq!(arg_limit(&json!({}), 10, 20), 10);
        assert_eq!(arg_limit(&json!({ "limit": 0 }), 10, 20), 1);
        assert_eq!(arg_limit(&json!({ "limit": 999 }), 10, 20), 20);
        assert_eq!(arg_limit(&json!({ "limit": "abc" }), 10, 20), 10);
        assert_eq!(
            arg_limit(&json!({ "limit": 3.9 }), 10, 20),
            10,
            "非整数回退默认"
        );

        // truncate_bytes：字节预算 + 字符边界收口（每个汉字 3 字节，7 字节容 2 个）
        let text = "中文内容abc";
        let (cut, truncated) = truncate_bytes(text, 7);
        assert!(truncated);
        assert_eq!(cut, "中文");
        let (same, truncated) = truncate_bytes(text, 100);
        assert!(!truncated);
        assert_eq!(same, text);

        // arg_text：trim 与空白归一
        assert_eq!(
            arg_text(&json!({ "k": " 值 " }), "k").as_deref(),
            Some("值")
        );
        assert_eq!(arg_text(&json!({ "k": "  " }), "k"), None);
        assert_eq!(arg_text(&json!({ "k": 3 }), "k"), None);
        assert_eq!(arg_text(&json!("not-object"), "k"), None);
    }

    /// 工具定义完整性：五工具、name/描述/inputSchema 齐全（协议面回归保护）。
    #[test]
    fn tool_definitions_cover_five_readonly_tools() {
        let defs = tool_definitions();
        assert_eq!(defs.len(), 5);
        let names: Vec<&str> = defs.iter().map(|d| d["name"].as_str().unwrap()).collect();
        assert_eq!(
            names,
            vec![
                "search_notes",
                "read_note",
                "list_resources",
                "read_resource_text",
                "list_tags"
            ]
        );
        for def in &defs {
            assert!(def["description"].as_str().unwrap().len() > 4, "{def}");
            assert_eq!(def["inputSchema"]["type"], "object", "{def}");
        }
        // 必填参数与工具一一对应
        assert_eq!(defs[1]["inputSchema"]["required"][0], "note_id");
        assert_eq!(defs[3]["inputSchema"]["required"][0], "resource_id");
        assert_eq!(
            defs[4]["inputSchema"]["required"].as_array().unwrap().len(),
            0
        );
    }
}
