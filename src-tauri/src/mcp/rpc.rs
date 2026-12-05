//! MCP 协议分发（PRD D2）：JSON-RPC 2.0 信封与 method 路由（纯函数，可脱离 socket 直测）。
//!
//! - Streamable HTTP 单请求模式：不批量（数组 → 单个 -32600 错误对象）、无会话状态；
//! - 错误码映射：解析失败 -32700 / 无效请求 -32600 / 未知方法 -32601 / 参数错 -32602；
//!   工具执行失败不破坏协议层（result `isError:true` + 中文原因，MCP 语义）；
//! - 通知（无 id 或 `notifications/*`）回 `(202, Null)`：服务层据此回 202 空体；
//! - 带非空 `error` 字段的请求按无效请求拒绝（响应不应被当作请求发送）。

use serde_json::{json, Value};

use super::tools::{call_tool, tool_definitions, McpDeps};

/// 客户端未声明协议版本时的回退值（MCP 2025-06-18 规范版本）。
const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";
/// serverInfo.name（对外服务标识）。
const SERVER_NAME: &str = "qynote";

/// 分发一条 JSON-RPC 请求：返回 (HTTP 状态, 响应 JSON)。
/// 通知回 `(202, Value::Null)`（服务层转 202 空体）；其余一律 200（错误也走 JSON-RPC
/// error 对象承载，客户端按信封分支而非 HTTP 状态码）。
pub fn handle_jsonrpc(deps: &McpDeps, body: &str) -> (u16, Value) {
    let request: Value = match serde_json::from_str(body) {
        Ok(value) => value,
        Err(err) => {
            return (
                200,
                error_response(Value::Null, -32700, &format!("请求不是合法的 JSON: {err}")),
            );
        }
    };

    // 批量（数组）请求不支持：回单个 -32600 错误对象（PRD D2）
    if request.is_array() {
        return (
            200,
            error_response(Value::Null, -32600, "不支持批量请求（数组），请逐条发送"),
        );
    }
    if !request.is_object() {
        return (
            200,
            error_response(Value::Null, -32600, "请求必须是 JSON-RPC 2.0 对象"),
        );
    }
    // 带非空 error 字段的请求按 -32600 拒绝（响应冒充请求）
    if request
        .get("error")
        .map(|err| !err.is_null())
        .unwrap_or(false)
    {
        return (
            200,
            error_response(id_of(&request), -32600, "请求不应携带 error 字段"),
        );
    }
    if request.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return (
            200,
            error_response(
                id_of(&request),
                -32600,
                "缺少或错误的 jsonrpc 版本字段（需 \"2.0\"）",
            ),
        );
    }
    let method = match request.get("method").and_then(Value::as_str) {
        Some(method) if !method.is_empty() => method.to_string(),
        _ => {
            return (
                200,
                error_response(id_of(&request), -32600, "缺少 method 字段"),
            )
        }
    };

    // 通知：`notifications/*` 一律不回 body（客户端可能发送 initialized /
    // roots 变更等通知，未知的也接受并忽略）；无 id 的请求按 JSON-RPC 语义同为通知。
    if method.starts_with("notifications/") || !is_request(&request) {
        return (202, Value::Null);
    }
    let id = id_of(&request);

    match method.as_str() {
        "initialize" => (200, ok_response(id, initialize_result(&request))),
        "tools/list" => (200, ok_response(id, json!({ "tools": tool_definitions() }))),
        "tools/call" => handle_tools_call(deps, &request, id),
        other => (
            200,
            error_response(id, -32601, &format!("未知方法: {other}")),
        ),
    }
}

/// 请求是否携带 id（JSON-RPC 通知 = 无 id 成员；`"id": null` 仍算请求）。
fn is_request(request: &Value) -> bool {
    request.get("id").is_some()
}

/// 回显请求 id（缺失按 null）。
fn id_of(request: &Value) -> Value {
    request.get("id").cloned().unwrap_or(Value::Null)
}

fn ok_response(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error_response(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// initialize 结果：回显客户端 protocolVersion（缺省 2025-06-18），
/// capabilities 只声明 tools，serverInfo 带 crate 版本。
fn initialize_result(request: &Value) -> Value {
    let protocol_version = request
        .get("params")
        .and_then(|params| params.get("protocolVersion"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_PROTOCOL_VERSION);
    json!({
        "protocolVersion": protocol_version,
        "capabilities": { "tools": {} },
        "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") }
    })
}

/// tools/call：未知工具名 → -32602；arguments 缺失按空对象；
/// 工具内部 Err → result `isError:true` + 中文原因（协议层不报错）。
fn handle_tools_call(deps: &McpDeps, request: &Value, id: Value) -> (u16, Value) {
    let params = request.get("params");
    let tool_name = params
        .and_then(|params| params.get("name"))
        .and_then(Value::as_str);
    let Some(tool_name) = tool_name else {
        return (
            200,
            error_response(id, -32602, "缺少参数 params.name（工具名）"),
        );
    };
    let known = tool_definitions()
        .iter()
        .any(|def| def.get("name").and_then(Value::as_str) == Some(tool_name));
    if !known {
        return (
            200,
            error_response(id, -32602, &format!("未知工具: {tool_name}")),
        );
    }
    let arguments = match params.and_then(|params| params.get("arguments")) {
        None | Some(Value::Null) => json!({}),
        Some(args) if args.is_object() => args.clone(),
        Some(_) => {
            return (
                200,
                error_response(id, -32602, "params.arguments 必须是对象"),
            );
        }
    };
    match call_tool(tool_name, &arguments, deps) {
        Ok(payload) => {
            let text = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
            (
                200,
                ok_response(id, json!({ "content": [{ "type": "text", "text": text }] })),
            )
        }
        Err(message) => (
            200,
            ok_response(
                id,
                json!({ "content": [{ "type": "text", "text": message }], "isError": true }),
            ),
        ),
    }
}

// ---------------------------------------------------------------------------
// 测试：信封与路由全分支（tempdir 造库走真实工具）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::model::{CreateNoteInput, NoteKind};
    use crate::notes::service as notes_service;
    use crate::storage::db;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex, MutexGuard};

    /// 测试库环境（同 tools.rs 测试基建的独立轻量副本）。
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

        fn with_deps<T>(&self, f: impl FnOnce(&McpDeps) -> T) -> T {
            let conn = self.conn.lock().unwrap();
            let deps = McpDeps {
                conn: &conn,
                notes_dir: &self.notes_dir,
                resources_dir: &self.resources_dir,
            };
            f(&deps)
        }
    }

    fn create_note(env: &TestEnv, title: &str, content: &str) -> String {
        let mut conn: MutexGuard<'_, rusqlite::Connection> = env.conn.lock().unwrap();
        notes_service::create_note(
            &mut conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: title.to_string(),
                content: Some(content.to_string()),
                tags: vec![],
                properties: vec![],
            },
        )
        .unwrap()
        .summary
        .id
    }

    fn result_of(response: &Value) -> &Value {
        response.get("result").expect("响应应带 result")
    }

    fn error_of(response: &Value) -> (i64, String) {
        let err = response.get("error").expect("响应应带 error");
        (
            err["code"].as_i64().unwrap(),
            err["message"].as_str().unwrap_or_default().to_string(),
        )
    }

    #[test]
    fn initialize_echoes_protocol_version_with_default_fallback() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            // 回显客户端版本
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"inspector"}}}"#,
            );
            assert_eq!(status, 200);
            assert_eq!(response["id"], 1);
            let result = result_of(&response);
            assert_eq!(result["protocolVersion"], "2025-03-26");
            assert_eq!(result["capabilities"]["tools"], json!({}));
            assert_eq!(result["serverInfo"]["name"], "qynote");
            assert_eq!(result["serverInfo"]["version"], env!("CARGO_PKG_VERSION"));

            // 缺省回退 2025-06-18
            let (_, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{}}"#,
            );
            assert_eq!(result_of(&response)["protocolVersion"], "2025-06-18");

            // 无 params 同样回退
            let (_, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":3,"method":"initialize"}"#,
            );
            assert_eq!(result_of(&response)["protocolVersion"], "2025-06-18");
        });
    }

    #[test]
    fn initialized_notification_returns_202_null() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            );
            assert_eq!(status, 202);
            assert_eq!(response, Value::Null);

            // 其他通知同样 202（未知通知接受并忽略）
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}"#,
            );
            assert_eq!(status, 202);
            assert_eq!(response, Value::Null);
        });
    }

    #[test]
    fn request_without_id_is_treated_as_notification() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            let (status, response) =
                handle_jsonrpc(deps, r#"{"jsonrpc":"2.0","method":"tools/list"}"#);
            assert_eq!(status, 202, "无 id 的请求按通知语义不回 body");
            assert_eq!(response, Value::Null);
        });
    }

    #[test]
    fn tools_list_returns_five_tools() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":"abc","method":"tools/list"}"#,
            );
            assert_eq!(status, 200);
            assert_eq!(response["id"], "abc");
            let tools = result_of(&response)["tools"].as_array().unwrap();
            assert_eq!(tools.len(), 5);
            assert_eq!(tools[0]["name"], "search_notes");
            assert!(tools[0]["inputSchema"].is_object());
        });
    }

    #[test]
    fn tools_call_executes_search_notes_end_to_end() {
        let env = TestEnv::new();
        create_note(&env, "量子纠缠笔记", "纠缠态与非定域性");
        env.with_deps(|deps| {
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"search_notes","arguments":{"query":"纠缠"}}}"#,
            );
            assert_eq!(status, 200);
            assert_eq!(response["id"], 7);
            let result = result_of(&response);
            assert!(result.get("isError").is_none(), "成功调用不置 isError");
            let content = result["content"].as_array().unwrap();
            assert_eq!(content[0]["type"], "text");
            let text = content[0]["text"].as_str().unwrap();
            assert!(text.contains("量子纠缠笔记"), "工具结果应含命中标题: {text}");
        });
    }

    #[test]
    fn tools_call_maps_tool_failure_to_is_error_result() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            // 工具内部 Err（笔记不存在）→ result isError:true + 中文原因，协议层不报错
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"read_note","arguments":{"note_id":"00000000-0000-4000-8000-000000000009"}}}"#,
            );
            assert_eq!(status, 200, "工具失败不破坏协议层");
            assert!(response.get("error").is_none());
            let result = result_of(&response);
            assert_eq!(result["isError"], true);
            assert!(result["content"][0]["text"].as_str().unwrap().contains("不存在"));
        });
    }

    #[test]
    fn tools_call_unknown_tool_is_invalid_params() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"write_note","arguments":{}}}"#,
            );
            assert_eq!(status, 200);
            let (code, message) = error_of(&response);
            assert_eq!(code, -32602);
            assert!(message.contains("未知工具"), "{message}");
            assert_eq!(response["id"], 9);

            // 缺 params.name 同样 -32602
            let (_, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"arguments":{}}}"#,
            );
            let (code, message) = error_of(&response);
            assert_eq!(code, -32602);
            assert!(message.contains("params.name"), "{message}");

            // arguments 非对象 → -32602
            let (_, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"list_tags","arguments":"oops"}}"#,
            );
            let (code, _) = error_of(&response);
            assert_eq!(code, -32602);

            // arguments 缺失按空对象执行成功
            let (_, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"list_tags"}}"#,
            );
            assert!(response.get("error").is_none());
            assert!(result_of(&response)["content"][0]["text"].is_string());
        });
    }

    #[test]
    fn parse_error_maps_to_32700() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            let (status, response) = handle_jsonrpc(deps, "{not-json");
            assert_eq!(status, 200);
            let (code, message) = error_of(&response);
            assert_eq!(code, -32700);
            assert!(message.contains("不是合法的 JSON"), "{message}");
            assert_eq!(response["id"], Value::Null);
        });
    }

    #[test]
    fn batch_array_request_is_rejected_with_single_error_object() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            let (status, response) = handle_jsonrpc(
                deps,
                r#"[{"jsonrpc":"2.0","id":1,"method":"tools/list"},{"jsonrpc":"2.0","id":2,"method":"tools/list"}]"#,
            );
            assert_eq!(status, 200);
            assert!(response.is_object(), "批量应回单个错误对象而非数组: {response}");
            let (code, message) = error_of(&response);
            assert_eq!(code, -32600);
            assert!(message.contains("批量"), "{message}");
            assert_eq!(response["id"], Value::Null);
        });
    }

    #[test]
    fn invalid_requests_map_to_32600() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            // jsonrpc 版本缺失 / 错误
            for body in [
                r#"{"id":1,"method":"tools/list"}"#,
                r#"{"jsonrpc":"1.0","id":1,"method":"tools/list"}"#,
            ] {
                let (_, response) = handle_jsonrpc(deps, body);
                let (code, _) = error_of(&response);
                assert_eq!(code, -32600, "{body}");
                assert_eq!(response["id"], 1, "应回显请求 id");
            }

            // method 缺失 / 非字符串
            for body in [
                r#"{"jsonrpc":"2.0","id":1}"#,
                r#"{"jsonrpc":"2.0","id":1,"method":42}"#,
            ] {
                let (_, response) = handle_jsonrpc(deps, body);
                let (code, _) = error_of(&response);
                assert_eq!(code, -32600, "{body}");
            }

            // 带 error 字段的请求拒绝
            let (_, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":1,"method":"tools/list","error":{"code":-1,"message":"x"}}"#,
            );
            let (code, message) = error_of(&response);
            assert_eq!(code, -32600);
            assert!(message.contains("error"), "{message}");

            // 非对象标量（null/数字）
            for body in ["null", "42"] {
                let (_, response) = handle_jsonrpc(deps, body);
                let (code, _) = error_of(&response);
                assert_eq!(code, -32600, "{body}");
            }
        });
    }

    #[test]
    fn unknown_method_maps_to_32601() {
        let env = TestEnv::new();
        env.with_deps(|deps| {
            for method in ["resources/list", "prompts/list", "ping/other"] {
                let body = format!(r#"{{"jsonrpc":"2.0","id":5,"method":"{method}"}}"#);
                let (_, response) = handle_jsonrpc(deps, &body);
                let (code, message) = error_of(&response);
                assert_eq!(code, -32601, "{method}");
                assert!(message.contains(method), "{message}");
            }
        });
    }

    #[test]
    fn initialize_then_tools_call_full_handshake_sequence() {
        let env = TestEnv::new();
        create_note(&env, "握手笔记", "顺序验证");
        env.with_deps(|deps| {
            // 1. initialize
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
            );
            assert_eq!(status, 200);
            assert!(result_of(&response)["serverInfo"].is_object());
            // 2. notifications/initialized
            let (status, _response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            );
            assert_eq!(status, 202);
            // 3. tools/call
            let (status, response) = handle_jsonrpc(
                deps,
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_notes","arguments":{"query":"握手"}}}"#,
            );
            assert_eq!(status, 200);
            assert!(
                result_of(&response)["content"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("握手笔记"),
                "完整握手后应能检索到笔记"
            );
        });
    }
}
