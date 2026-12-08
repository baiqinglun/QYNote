//! 待办文件存储：`<root>/todos/todos.json` 单文件 JSON 数组的 CRUD（design.md §2.2）。
//!
//! - 待办为高频小项 CRUD，单文件自包含（一次原子写全量落盘）；
//! - 读容错/写严格对位：文件缺失 → 空列表；文件存在但 JSON 解析失败 →
//!   `AppError::Storage`（显式报错并指名文件，防止「假空列表 + 下次保存
//!   静默清库」）；
//! - 校验先行（先于任何文件读写）：title trim 后非空；date 若 Some 必须
//!   `^\d{4}-\d{2}-\d{2}$` 且为真实 `NaiveDate`；id 必须 UUID（type 由枚举
//!   类型系统保证，非法字符串在反序列化时即被拒绝）；写盘前对结果全量
//!   列表逐条复检；
//! - 单文件原子写：`todos/todos.json.tmp` → fsync → `files::replace_file`
//!   （复用 `storage::files`，Windows 安全）；
//! - 列表排序：date 升序（null 最后）→ createdAt 升序；
//! - `createdAt`/`updatedAt` 由 store 生成（Unix 毫秒 epoch）。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::storage::files;

/// 待办数据文件名（相对 todos 根）。
const TODOS_FILE_NAME: &str = "todos.json";

// ---------------------------------------------------------------------------
// IPC 载荷（camelCase，前端 lib/api.ts / types.ts 按此镜像）
// ---------------------------------------------------------------------------

/// 四象限类型（serde kebab-case 字符串）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TodoType {
    ImportantUrgent,
    ImportantNotUrgent,
    UrgentNotImportant,
    Normal,
}

/// 单条待办（`type` 为 serde/前端通用的显式 rename 字段）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub title: String,
    pub done: bool,
    #[serde(rename = "type")]
    pub todo_type: TodoType,
    /// 关联日期 `YYYY-MM-DD`；`None` = 无日期。
    pub date: Option<String>,
    /// 创建时间（Unix 毫秒）。
    pub created_at: u64,
    /// 最近更新时间（Unix 毫秒）。
    pub updated_at: u64,
    /// 完成时间（Unix 毫秒）；`None` = 未完成。`serde default` 兼容旧 JSON
    /// （历史数据不追溯：旧文件里已 done 但无 completedAt 的条目不参与
    /// 「某时段完成」窗口收集，PRD 可接受）。
    #[serde(default)]
    pub completed_at: Option<u64>,
}

/// 新建/更新待办入参：`id` 为 None/空白 = 新建；否则按 id 更新。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertTodoInput {
    pub id: Option<String>,
    pub title: String,
    pub done: bool,
    #[serde(rename = "type")]
    pub todo_type: TodoType,
    pub date: Option<String>,
}

/// 删除结果：id 不存在时 `deleted = false`（幂等，不报错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub deleted: bool,
}

// ---------------------------------------------------------------------------
// 校验（在任何文件读写之前执行）
// ---------------------------------------------------------------------------

/// 日期形状：`^\d{4}-\d{2}-\d{2}$`。
fn matches_date_shape(raw: &str) -> bool {
    regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$")
        .is_ok_and(|re| re.is_match(raw))
}

/// date 校验：`Some` 时先形状正则、再真实日期解析，任一失败 → `InvalidInput`。
fn validate_date(date: &Option<String>) -> AppResult<()> {
    let Some(raw) = date else {
        return Ok(());
    };
    if !matches_date_shape(raw) {
        return Err(AppError::InvalidInput(format!(
            "待办日期格式应为 YYYY-MM-DD 或留空（收到「{raw}」）"
        )));
    }
    NaiveDate::parse_from_str(raw, "%Y-%m-%d").map_err(|_| {
        AppError::InvalidInput(format!("待办日期不是真实存在的日期（收到「{raw}」）"))
    })?;
    Ok(())
}

/// 单条待办校验：id 必须 UUID、title trim 后非空、date 合法
/// （type 由枚举类型系统保证，非法字符串在反序列化时已被拒绝）。
fn validate_item(item: &TodoItem) -> AppResult<()> {
    if uuid::Uuid::parse_str(&item.id).is_err() {
        return Err(AppError::InvalidInput(format!(
            "待办 id 不是合法 UUID: {}",
            item.id
        )));
    }
    if item.title.trim().is_empty() {
        return Err(AppError::InvalidInput(format!(
            "待办标题不能为空（id: {}）",
            item.id
        )));
    }
    validate_date(&item.date)
}

// ---------------------------------------------------------------------------
// 路径、时间与排序
// ---------------------------------------------------------------------------

/// 数据文件路径：`<dir>/todos.json`。
fn todos_file_path(dir: &Path) -> PathBuf {
    dir.join(TODOS_FILE_NAME)
}

/// 当前时间（Unix 毫秒 epoch；取不到时为 0）。
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 排序：date 升序（null 最后）→ createdAt 升序。
fn sort_todos(items: &mut [TodoItem]) {
    items.sort_by(|a, b| {
        let date_cmp = match (&a.date, &b.date) {
            (Some(x), Some(y)) => x.cmp(y),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => std::cmp::Ordering::Equal,
        };
        date_cmp.then_with(|| a.created_at.cmp(&b.created_at))
    });
}

/// 惰性创建 todos 目录（库打开 / 写入前调用）。
pub fn ensure_dir(dir: &Path) -> AppResult<()> {
    fs::create_dir_all(dir)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/// 读取全部待办（按 date 升序（null 最后）→ createdAt 升序返回）。
///
/// 文件缺失 → 空列表；文件存在但 JSON 解析失败 → `AppError::Storage`
/// （显式报错并指名文件，防止假空列表被后续保存静默清库）。
pub fn list(dir: &Path) -> AppResult<Vec<TodoItem>> {
    let path = todos_file_path(dir);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(AppError::Io(err)),
    };
    let mut items: Vec<TodoItem> = serde_json::from_str(&raw).map_err(|err| {
        AppError::Storage(format!("待办数据文件损坏（{}）：{err}", path.display()))
    })?;
    sort_todos(&mut items);
    Ok(items)
}

/// upsert 的目标形态：新建 / 按 id 更新。
enum UpsertMode {
    Create,
    Update(String),
}

/// 新建或更新待办，返回排序后的全量列表（前端一次 setState）。
///
/// - 入参校验先于任何文件读写：title trim 后非空、date 合法；
/// - `id` 为 None/空白 → 新建（新 UUID + now 毫秒）；否则按 id 更新
///   （有效 UUID 但不存在 → `InvalidInput`「todo not found」，
///   非 UUID → `InvalidInput`）；
/// - 写盘前对结果全量列表逐条复检（防止外部改动过的文件被原样回写）；
/// - 原子写：tmp + fsync + replace。
pub fn upsert(dir: &Path, input: UpsertTodoInput) -> AppResult<Vec<TodoItem>> {
    // ---- 校验先行（先于任何文件读写）----
    if input.title.trim().is_empty() {
        return Err(AppError::InvalidInput("待办标题不能为空".to_string()));
    }
    validate_date(&input.date)?;

    let mode = match input.id.as_deref().map(str::trim) {
        None | Some("") => UpsertMode::Create,
        Some(id) => {
            if uuid::Uuid::parse_str(id).is_err() {
                return Err(AppError::InvalidInput(format!(
                    "待办 id 不是合法 UUID: {id}"
                )));
            }
            UpsertMode::Update(id.to_string())
        }
    };

    let now = now_ms();
    let mut items = list(dir)?;
    match mode {
        UpsertMode::Create => {
            items.push(TodoItem {
                id: uuid::Uuid::new_v4().to_string(),
                title: input.title,
                done: input.done,
                todo_type: input.todo_type,
                date: input.date,
                created_at: now,
                updated_at: now,
                // 新建即 done：完成时间 = 本次保存时刻
                completed_at: input.done.then_some(now),
            });
        }
        UpsertMode::Update(id) => {
            let Some(item) = items.iter_mut().find(|item| item.id == id) else {
                return Err(AppError::InvalidInput(format!("todo not found: {id}")));
            };
            // completed_at 推断（服务端权威，design §6）：翻转 done=false→true 记 now；
            // 置回 done=false 清空；持续 done=true 保留旧值（含 None——旧文件里
            // 已 done 但无完成时间的条目不追溯，不参与窗口收集）
            item.completed_at = match (input.done, item.done, item.completed_at) {
                (true, false, _) => Some(now),
                (false, _, _) => None,
                (true, true, kept) => kept,
            };
            item.title = input.title;
            item.done = input.done;
            item.todo_type = input.todo_type;
            item.date = input.date;
            item.updated_at = now;
        }
    }

    // ---- 写盘前全量复检 ----
    for item in &items {
        validate_item(item)?;
    }

    sort_todos(&mut items);
    write_all(dir, &items)?;
    Ok(items)
}

/// 删除待办；幂等：id 不存在返回 `Ok(false)`，不报错。
/// id 非 UUID → `InvalidInput`（先于任何文件访问）。
pub fn delete(dir: &Path, id: &str) -> AppResult<bool> {
    if uuid::Uuid::parse_str(id).is_err() {
        return Err(AppError::InvalidInput(format!(
            "待办 id 不是合法 UUID: {id}"
        )));
    }
    let mut items = list(dir)?;
    let before = items.len();
    items.retain(|item| item.id != id);
    if items.len() == before {
        return Ok(false);
    }
    write_all(dir, &items)?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// 内部：单文件原子写
// ---------------------------------------------------------------------------

/// 全量原子写：ensure 目录 + tmp + fsync + replace（Windows 安全）。
/// 调用方保证 `items` 已逐条校验并排序。
fn write_all(dir: &Path, items: &[TodoItem]) -> AppResult<()> {
    ensure_dir(dir)?;
    let path = todos_file_path(dir);
    let tmp = dir.join(format!("{TODOS_FILE_NAME}.tmp"));
    let json = serde_json::to_string_pretty(items)
        .map_err(|err| AppError::Storage(format!("序列化待办数据失败: {err}")))?;
    files::write_tmp_fsync(&tmp, &json)?;
    files::replace_file(&tmp, &path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir {
        _guard: tempfile::TempDir,
        path: PathBuf,
    }

    fn temp_dir() -> Dir {
        let guard = tempfile::tempdir().unwrap();
        let path = guard.path().join("todos");
        Dir { _guard: guard, path }
    }

    fn input(title: &str, todo_type: TodoType, date: Option<&str>) -> UpsertTodoInput {
        UpsertTodoInput {
            id: None,
            title: title.to_string(),
            done: false,
            todo_type,
            date: date.map(str::to_string),
        }
    }

    fn file_names(dir: &Dir) -> Vec<String> {
        fs::read_dir(&dir.path)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect()
    }

    // ---- list 三态：缺失 / 正常 / 损坏 ----
    #[test]
    fn list_missing_file_returns_empty_vec() {
        let dir = temp_dir();
        assert!(list(&dir.path).unwrap().is_empty(), "文件缺失返回空列表");
        assert!(!dir.path.exists(), "list 不应创建任何目录或文件");
    }

    #[test]
    fn list_corrupt_json_is_storage_error_naming_file() {
        let dir = temp_dir();
        fs::create_dir_all(&dir.path).unwrap();
        fs::write(dir.path.join("todos.json"), "{ 不是 JSON").unwrap();
        let err = list(&dir.path).unwrap_err();
        match err {
            AppError::Storage(msg) => {
                assert!(msg.contains("todos.json"), "错误应指名文件: {msg}");
            }
            other => panic!("损坏 JSON 应为 Storage 错误: {other:?}"),
        }
    }

    // ---- upsert 全链路：新建 → 更新 → 排序 ----
    #[test]
    fn upsert_create_update_full_chain_with_ordering() {
        let dir = temp_dir();
        // 先建无日期项（更早创建），再建有日期项 → 无日期排最后
        let created = upsert(&dir.path, input("整理书桌", TodoType::Normal, None)).unwrap();
        assert_eq!(created.len(), 1);
        let no_date_id = created[0].id.clone();
        assert!(
            uuid::Uuid::parse_str(&no_date_id).is_ok(),
            "新建应分配 UUID"
        );
        assert!(created[0].created_at > 0, "createdAt 应为毫秒 epoch");
        assert_eq!(created[0].updated_at, created[0].created_at);

        let late = upsert(&dir.path, input("写周报", TodoType::ImportantUrgent, Some("2026-12-10"))).unwrap();
        let early = upsert(
            &dir.path,
            input("回复邮件", TodoType::UrgentNotImportant, Some("2026-12-08")),
        )
        .unwrap();
        let same_day = upsert(
            &dir.path,
            input("准备评审", TodoType::ImportantNotUrgent, Some("2026-12-08")),
        )
        .unwrap();
        assert_eq!(same_day.len(), 4);

        // 中间态：仅 2 项时已有日期在前、无日期最后
        let late_titles: Vec<&str> = late.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(late_titles, vec!["写周报", "整理书桌"]);

        // 排序：date 升序（null 最后），同 date 按 createdAt 升序
        let titles: Vec<&str> = same_day.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(
            titles,
            vec!["回复邮件", "准备评审", "写周报", "整理书桌"],
            "date 升序（null 最后），同日期按 createdAt 升序"
        );
        // 重新 list（读路径）排序一致
        let reread = list(&dir.path).unwrap();
        let reread_titles: Vec<&str> = reread.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(reread_titles, titles);

        // 更新：title/done/type/date 全量替换，created_at 保留
        let target = early
            .iter()
            .find(|t| t.title == "回复邮件")
            .unwrap()
            .clone();
        let updated = upsert(
            &dir.path,
            UpsertTodoInput {
                id: Some(target.id.clone()),
                title: "回复重要邮件".to_string(),
                done: true,
                todo_type: TodoType::ImportantNotUrgent,
                date: Some("2026-12-09".to_string()),
            },
        )
        .unwrap();
        let updated_item = updated.iter().find(|t| t.id == target.id).unwrap();
        assert_eq!(updated_item.title, "回复重要邮件");
        assert!(updated_item.done);
        assert_eq!(updated_item.todo_type, TodoType::ImportantNotUrgent);
        assert_eq!(updated_item.date.as_deref(), Some("2026-12-09"));
        assert_eq!(updated_item.created_at, target.created_at, "created_at 保留");
        assert!(updated_item.updated_at >= target.updated_at);

        // 删除走 delete；无日期项 id 仍可定位（null date 不影响更新/删除）
        assert!(delete(&dir.path, &no_date_id).unwrap());
        assert_eq!(list(&dir.path).unwrap().len(), 3);
    }

    #[test]
    fn upsert_update_missing_id_is_invalid_input_todo_not_found() {
        let dir = temp_dir();
        let ghost = uuid::Uuid::new_v4().to_string();
        let err = upsert(
            &dir.path,
            UpsertTodoInput {
                id: Some(ghost),
                title: "幽灵待办".to_string(),
                done: false,
                todo_type: TodoType::Normal,
                date: None,
            },
        )
        .unwrap_err();
        match err {
            AppError::InvalidInput(msg) => {
                assert!(msg.contains("todo not found"), "消息应含 todo not found: {msg}");
            }
            other => panic!("更新不存在 id 应为 InvalidInput: {other:?}"),
        }
        assert!(
            !dir.path.join("todos.json").exists(),
            "失败不应落盘任何文件"
        );
    }

    #[test]
    fn upsert_rejects_non_uuid_id_before_any_file_access() {
        let dir = temp_dir();
        // 注意：id 为 None/空白串语义上是新建（见契约），此处仅覆盖非空非 UUID
        for bad in ["abc", "../escape"] {
            let err = upsert(
                &dir.path,
                UpsertTodoInput {
                    id: Some(bad.to_string()),
                    title: "x".to_string(),
                    done: false,
                    todo_type: TodoType::Normal,
                    date: None,
                },
            )
            .unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        assert!(!dir.path.exists(), "校验失败不应创建目录或文件");
        // 空白 id = 新建语义（契约），不报错
        let created = upsert(
            &dir.path,
            UpsertTodoInput {
                id: Some("   ".to_string()),
                title: "空白 id 视为新建".to_string(),
                done: false,
                todo_type: TodoType::Normal,
                date: None,
            },
        )
        .unwrap();
        assert_eq!(created.len(), 1);
        assert!(
            uuid::Uuid::parse_str(&created[0].id).is_ok(),
            "空白 id 新建仍分配 UUID"
        );
    }

    // ---- 入参校验矩阵（AC6：先于任何文件写）----
    #[test]
    fn upsert_validation_matrix_rejects_before_any_write() {
        let dir = temp_dir();
        let bad_inputs = vec![
            input("", TodoType::Normal, None),
            input("   ", TodoType::Normal, None),
            input("x", TodoType::Normal, Some("2026-13-01")),
            input("x", TodoType::Normal, Some("2026-02-30")),
            input("x", TodoType::Normal, Some("2026-2-1")),
            input("x", TodoType::Normal, Some("abc")),
            input("x", TodoType::Normal, Some("")),
        ];
        for bad in bad_inputs {
            let err = upsert(&dir.path, bad).unwrap_err();
            assert!(
                matches!(err, AppError::InvalidInput(_)),
                "应为 InvalidInput: {err:?}"
            );
        }
        assert!(!dir.path.exists(), "校验失败不应创建目录或文件");
    }

    #[test]
    fn upsert_accepts_real_dates_only_shape_strict() {
        let dir = temp_dir();
        upsert(&dir.path, input("x", TodoType::Normal, Some("2026-12-07"))).unwrap();
        let items = list(&dir.path).unwrap();
        assert_eq!(items[0].date.as_deref(), Some("2026-12-07"));
    }

    // ---- 损坏文件：显式报错且不静默清库 ----
    #[test]
    fn upsert_on_corrupt_file_errors_and_preserves_file() {
        let dir = temp_dir();
        fs::create_dir_all(&dir.path).unwrap();
        let corrupt = "[{\"id\":\"坏数据\"";
        fs::write(dir.path.join("todos.json"), corrupt).unwrap();
        let err = upsert(&dir.path, input("新待办", TodoType::Normal, None)).unwrap_err();
        assert!(matches!(err, AppError::Storage(_)));
        assert_eq!(
            fs::read_to_string(dir.path.join("todos.json")).unwrap(),
            corrupt,
            "失败不得覆盖原文件（防静默清库）"
        );
    }

    // ---- delete：幂等 + 非 UUID 拒绝 ----
    #[test]
    fn delete_is_idempotent_and_rejects_non_uuid_before_file_access() {
        let dir = temp_dir();
        let created = upsert(&dir.path, input("待删除", TodoType::Normal, None)).unwrap();
        let id = created[0].id.clone();

        assert!(delete(&dir.path, &id).unwrap());
        assert!(!delete(&dir.path, &id).unwrap(), "重复删除幂等");
        assert!(list(&dir.path).unwrap().is_empty());

        // 非 UUID 先于任何文件访问被拒绝：目录尚不存在也不被创建
        let untouched = temp_dir();
        for bad in ["../escape", "not-a-uuid", ""] {
            let err = delete(&untouched.path, bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        assert!(!untouched.path.exists(), "拒绝不得触发任何文件访问");
    }

    // ---- 原子写：无 .tmp 残留 ----
    #[test]
    fn write_creates_missing_dir_and_leaves_no_tmp_behind() {
        let dir = temp_dir();
        assert!(!dir.path.exists());
        upsert(&dir.path, input("惰性建目录", TodoType::Normal, None)).unwrap();
        assert!(dir.path.is_dir());
        delete(&dir.path, &{
            let items = list(&dir.path).unwrap();
            items[0].id.clone()
        })
        .unwrap();
        let leftovers: Vec<String> = file_names(&dir)
            .into_iter()
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留 tmp: {leftovers:?}");
    }

    // ---- serde 契约：camelCase 字段 + kebab-case type ----
    #[test]
    fn serde_serializes_camel_case_and_kebab_case_type() {
        let item = TodoItem {
            id: "11111111-2222-4333-8444-555555555555".to_string(),
            title: "写周报".to_string(),
            done: false,
            todo_type: TodoType::ImportantNotUrgent,
            date: Some("2026-12-08".to_string()),
            created_at: 1_765_000_000_000,
            updated_at: 1_765_000_000_001,
            completed_at: None,
        };
        let json = serde_json::to_value(&item).unwrap();
        assert_eq!(json["type"], "important-not-urgent");
        assert_eq!(json["createdAt"], 1_765_000_000_000u64);
        assert_eq!(json["updatedAt"], 1_765_000_000_001u64);
        assert_eq!(json["date"], "2026-12-08");
        assert_eq!(json["completedAt"], serde_json::Value::Null);
        assert!(json.get("todoType").is_none(), "不得出现 todoType 键");
        assert!(json.get("todo_type").is_none());

        let parsed: TodoItem = serde_json::from_value(json).unwrap();
        assert_eq!(parsed, item);

        // 四个枚举值的 kebab-case 字符串往返
        for (raw, value) in [
            ("important-urgent", TodoType::ImportantUrgent),
            ("important-not-urgent", TodoType::ImportantNotUrgent),
            ("urgent-not-important", TodoType::UrgentNotImportant),
            ("normal", TodoType::Normal),
        ] {
            let parsed: TodoType = serde_json::from_value(serde_json::json!(raw)).unwrap();
            assert_eq!(parsed, value, "{raw}");
        }
        // 越界字符串反序列化即拒绝（type 枚举由类型系统守护）
        let bad: Result<TodoType, _> = serde_json::from_value(serde_json::json!("urgent-only"));
        assert!(bad.is_err());
        // date=null 往返
        let no_date: TodoItem =
            serde_json::from_str(r#"{"id":"11111111-2222-4333-8444-555555555555","title":"t","done":false,"type":"normal","date":null,"createdAt":1,"updatedAt":1}"#).unwrap();
        assert_eq!(no_date.date, None);
    }

    // ---- completed_at：旧 JSON 兼容 + upsert 推断三分支 ----
    #[test]
    fn old_json_without_completed_at_deserializes_with_none() {
        // 旧文件（无 completedAt 字段）反序列化兼容（serde default）
        let items: Vec<TodoItem> = serde_json::from_str(
            r#"[{"id":"11111111-2222-4333-8444-555555555555","title":"历史待办","done":true,
                 "type":"normal","date":null,"createdAt":1,"updatedAt":2}]"#,
        )
        .unwrap();
        assert_eq!(items.len(), 1);
        assert!(items[0].done);
        assert_eq!(items[0].completed_at, None, "旧数据不追溯完成时间");

        // 旧文件落地后重新保存且持续 done=true → 仍保留 None（不参与窗口收集）
        let dir = temp_dir();
        fs::create_dir_all(&dir.path).unwrap();
        fs::write(
            dir.path.join("todos.json"),
            r#"[{"id":"11111111-2222-4333-8444-555555555555","title":"历史待办","done":true,"type":"normal","date":null,"createdAt":1,"updatedAt":2}]"#,
        )
        .unwrap();
        let mut keep = input("历史待办", TodoType::Normal, None);
        keep.id = Some("11111111-2222-4333-8444-555555555555".to_string());
        keep.done = true;
        let kept = upsert(&dir.path, keep).unwrap();
        assert_eq!(
            kept[0].completed_at,
            None,
            "旧 done 条目持续 done 不回填完成时间（不追溯）"
        );
    }

    #[test]
    fn upsert_completed_at_inference_three_branches() {
        let dir = temp_dir();
        // 1) 新建即 done → completed_at = 创建时刻
        let mut first = input("立即完成", TodoType::Normal, None);
        first.done = true;
        let created = upsert(&dir.path, first).unwrap();
        assert!(created[0].completed_at.is_some());
        let id = created[0].id.clone();
        let first_completed = created[0].completed_at.unwrap();

        // 2) 持续 done=true（重新保存但未翻转）→ 保留首次完成时间
        let mut keep = input("立即完成", TodoType::Normal, None);
        keep.id = Some(id.clone());
        keep.done = true;
        std::thread::sleep(std::time::Duration::from_millis(5));
        let kept = upsert(&dir.path, keep).unwrap();
        let kept_item = kept.iter().find(|t| t.id == id).unwrap();
        assert_eq!(
            kept_item.completed_at,
            Some(first_completed),
            "持续 done 保留首次完成时间"
        );

        // 3) 翻转 done=true → false → 清空
        let mut reopen = input("立即完成", TodoType::Normal, None);
        reopen.id = Some(id.clone());
        reopen.done = false;
        let reopened = upsert(&dir.path, reopen).unwrap();
        assert_eq!(
            reopened.iter().find(|t| t.id == id).unwrap().completed_at,
            None
        );

        // 4) 再翻转 false → true → 记录新的完成时间
        let mut redo = input("立即完成", TodoType::Normal, None);
        redo.id = Some(id.clone());
        redo.done = true;
        std::thread::sleep(std::time::Duration::from_millis(5));
        let redone = upsert(&dir.path, redo).unwrap();
        let redone_at = redone
            .iter()
            .find(|t| t.id == id)
            .unwrap()
            .completed_at
            .unwrap();
        assert!(redone_at > first_completed, "重新完成记新的时间");
    }
}
