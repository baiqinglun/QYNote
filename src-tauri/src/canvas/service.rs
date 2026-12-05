//! 画布业务服务：画布实体（`canvases`，迁移 v7，多画布 D1）CRUD 与
//! `canvas_items` 全量读取（join 渲染数据）、创建、批量保存、删除与
//! 笔记删除失效联动；画布项读写全部按画布过滤（D6）。
//!
//! 另含白板手绘层（迁移 v8 `canvas_strokes`，design.md §3/§4）的独立函数区：
//! 笔画（path / text 两类）按画布的全量读取、批量 upsert 三态保存与批量删除。
//! 笔画与画布项互不掺杂——note 型 join 逻辑不进入笔画函数区，笔画也从不
//! 回读 notes；**后端零几何**：包围盒与点列（绝对世界坐标）由前端结算后
//! 传入，本域仅存取并校验 kind 与数据的对应关系。
//!
//! - `get_items` 一次 join notes / note_tags 并读取正文文件回填同源渲染数据
//!   （excerpt 口径与网格视图 `NoteGridItem` 完全一致）；
//! - `upsert_items` 在单个事务内做 read-modify-write 批量更新，全部补丁
//!   预校验通过后才开写（组不可嵌套等结构约束，design.md §4；补丁目标
//!   不属于目标画布 → InvalidInput）；
//! - `mark_stale` 供 `notes::service::delete_note` 成功路径调用：笔记删除前
//!   快照标题并置空 `note_id`，所有画布上的引用项转为「已失效」而非消失；
//! - `save_strokes` 与 `upsert_items` 同款「预校验通过才开写」模式：
//!   新 id 插入（kind 必带）、已有 id 合并更新（严格三态补丁），kind 与
//!   数据错配（path 无点列 / text 无内容）→ InvalidInput。

use std::collections::HashSet;
use std::path::Path;
use std::str::FromStr;

use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Deserializer, Serialize};

use crate::error::{AppError, AppResult};
use crate::notes::model::NoteKind;
use crate::notes::service::{make_excerpt, make_table_excerpt, now_rfc3339, query_all_note_tags};
use crate::storage::files;

/// 组型画布项的默认标题（PRD R4）。
const DEFAULT_GROUP_TITLE: &str = "分组";

/// 摘要截断长度：与网格视图 `list_note_cards` 同口径。
const EXCERPT_MAX_CHARS: usize = 140;

/// 画布项默认尺寸（与表默认一致，design.md §3）。
const DEFAULT_WIDTH: f64 = 280.0;
const DEFAULT_HEIGHT: f64 = 160.0;

// ---------------------------------------------------------------------------
// 模型（serde 全部 `rename_all = "camelCase"`，与 design.md §4 契约一一对照）
// ---------------------------------------------------------------------------

/// 画布实体（多画布 D1）：库内可存在多张命名画布，画布项与白板笔画
/// （后续迁移 v8）均归属其一。`id` 为 UUID；`name` 库内唯一；
/// `tags` 与 `status`（`draft` | `archived`，迁移 v10）与笔记保持一致。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasEntity {
    pub id: String,
    pub name: String,
    pub tags: Vec<String>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

/// 画布项类型：笔记引用卡片 / 组框（同级实体，组不可嵌套，D3）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CanvasItemType {
    Note,
    Group,
}

impl CanvasItemType {
    pub fn as_str(self) -> &'static str {
        match self {
            CanvasItemType::Note => "note",
            CanvasItemType::Group => "group",
        }
    }
}

impl FromStr for CanvasItemType {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "note" => Ok(CanvasItemType::Note),
            "group" => Ok(CanvasItemType::Group),
            other => Err(format!("未知的画布项类型: {other}")),
        }
    }
}

/// 画布项：位置、尺寸、成员关系 + join 出的同源渲染数据（design.md §4）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasItem {
    pub id: String,
    pub item_type: CanvasItemType,
    /// note 型引用的笔记 id；失效后为 NULL
    pub note_id: Option<String>,
    /// 笔记删除前的显示名快照（失效项用它渲染）
    pub stale_title: Option<String>,
    /// 单层成员关系：仅 note 型可指向 group，组自身必须为 NULL
    pub parent_group_id: Option<String>,
    /// 展示标题：存活笔记以 notes 表实时值为准（三视图同源），失效项用快照
    pub title: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    /// 叠放序，拖动置顶
    pub z: f64,
    /// 组颜色（主题色板 key）；note 型为 NULL
    pub color: Option<String>,
    /// note 型且笔记存在时的纯文本摘要；失效项 / 组为 None
    pub excerpt: Option<String>,
    /// note 型且笔记存在时的标签列表；其余为空
    pub tags: Vec<String>,
    /// note 型且笔记存在时的笔记类型；其余为 None
    pub kind: Option<NoteKind>,
    /// note 型时笔记是否仍存在（false = 已失效，灰显「已失效」标记）
    pub note_exists: bool,
}

/// `canvas_create_item` 入参（design.md §4）。位置由前端传视口中心附近坐标
/// （缺省 0,0），宽高缺省 280/160。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateItemInput {
    pub item_type: CanvasItemType,
    /// note 型必填且指向存在的笔记；组型必须为空
    #[serde(default)]
    pub note_id: Option<String>,
    /// 组标题；组型缺省为「分组」（note 型忽略，以 notes 表为准）
    #[serde(default)]
    pub title: Option<String>,
    /// 组颜色（主题色板 key）；组型可选
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(default)]
    pub z: Option<f64>,
}

/// JSON 里「字段存在且为 null」与「字段缺失」的可空值三态反序列化（泛型版，
/// 供 items / strokes 的可空列共用）：serde 默认会把 JSON `null` 反序列化成
/// 外层 `None`，与「字段缺失」无法区分，这里把「存在但为 null」包装成
/// `Some(None)`（显式置空）。目标元素类型由字段类型推断。
fn deserialize_present_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// `canvas_upsert_items` 的单项补丁：`None` 字段表示不变更。
/// `parentGroupId` / `color` 为可空列，用双层 Option 表达三态——
/// 字段缺失 = 未提及（`None`）；JSON `null` = 显式置空（`Some(None)`，如退出所在组）；
/// 有值 = 设值（`Some(Some(v))`）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertItemPatch {
    pub id: String,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(default)]
    pub z: Option<f64>,
    /// `Some(None)` 退出所在组；`Some(Some(id))` 加入指定组（结构校验见 `validate_parent`）
    #[serde(default, deserialize_with = "deserialize_present_nullable")]
    pub parent_group_id: Option<Option<String>>,
    /// 组标题改名（trim 后为空则忽略）；note 型忽略
    #[serde(default)]
    pub title: Option<String>,
    /// 组颜色：`Some(None)` 清空；note 型忽略
    #[serde(default, deserialize_with = "deserialize_present_nullable")]
    pub color: Option<Option<String>>,
}

/// `canvas_delete_items` 返回：实际删除的画布项数。
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteItemsResult {
    pub deleted: usize,
}

/// `canvas_delete` 返回：画布是否已删除。
/// 末张画布由服务层拒绝（`InvalidInput`），成功路径返回 `deleted = true`。
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteCanvasResult {
    pub deleted: bool,
}

// ---------------------------------------------------------------------------
// 白板手绘层模型（迁移 v8 `canvas_strokes`，PRD R1 / design.md §3；
// 独立于画布项，serde 全部 `rename_all = "camelCase"`）
// ---------------------------------------------------------------------------

/// 笔画默认颜色（与表默认一致，design.md §3；黑灰系默认黑）。
const DEFAULT_STROKE_COLOR: &str = "#1f2937";

/// 笔画默认粗细（与表默认一致；path = 线宽，text = 字号）。
const DEFAULT_STROKE_WIDTH: f64 = 2.0;

/// 笔画类型（design.md §3）：`path` = 手绘折线（存 points 点列），
/// `text` = 文字框（存 text 内容）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CanvasStrokeKind {
    Path,
    Text,
}

impl CanvasStrokeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            CanvasStrokeKind::Path => "path",
            CanvasStrokeKind::Text => "text",
        }
    }
}

impl FromStr for CanvasStrokeKind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "path" => Ok(CanvasStrokeKind::Path),
            "text" => Ok(CanvasStrokeKind::Text),
            other => Err(format!("未知的笔画类型: {other}")),
        }
    }
}

/// 画布手绘笔画（`canvas_strokes` 行）：白板手绘层的最小持久化单元。
/// **后端零几何**——包围盒 (x,y,w,h) 与点列（绝对世界坐标）均由前端结算
/// 传入，这里只存取；kind 与数据的对应（path↔points、text↔text）由
/// `save_strokes` 保存路径校验。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanvasStroke {
    pub id: String,
    /// 归属画布（多画布 D1）
    pub canvas_id: String,
    pub kind: CanvasStrokeKind,
    /// 笔画颜色（CSS 色值）；text 型为文字色
    pub color: String,
    /// path = 线宽；text = 字号
    pub width: f64,
    /// kind='text' 的内容；path 型为 None
    pub text: Option<String>,
    /// kind='path' 的绝对世界坐标点列 [[x,y],…]；text 型为 None
    pub points: Option<Vec<[f64; 2]>>,
    /// 包围盒左上角（世界坐标，前端结算）
    pub x: f64,
    pub y: f64,
    /// 包围盒宽高（世界坐标，前端结算）
    pub w: f64,
    pub h: f64,
    /// 叠放序（返回按 z 升序）
    pub z: f64,
}

/// `canvas_save_strokes` 的单项补丁（design.md §4）：批量 upsert——新 id
/// 插入（`kind` 必带）、已有 id 合并更新（`None` = 不变更）。
/// `text` / `points` 为可空数据列，双层 Option 表达严格三态——
/// 字段缺失 = 未提及（`None`）；JSON `null` = 显式清空（`Some(None)`）；
/// 有值 = 设值（`Some(Some(v))`）。kind 与数据在合并后的最终状态上校验：
/// path 必带非空 points、text 必带非空 text，错配 → InvalidInput。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StrokePatch {
    pub id: String,
    /// 新笔画必带；已有笔画缺省 = 不变更（笔画类型创建后不切换）
    #[serde(default)]
    pub kind: Option<CanvasStrokeKind>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub width: Option<f64>,
    /// `Some(None)` 清空内容（仅配合 kind 切换到 path 时合法，见保存校验）
    #[serde(default, deserialize_with = "deserialize_present_nullable")]
    pub text: Option<Option<String>>,
    /// `Some(None)` 清空点列（仅配合 kind 切换到 text 时合法，见保存校验）
    #[serde(default, deserialize_with = "deserialize_present_nullable")]
    pub points: Option<Option<Vec<[f64; 2]>>>,
    /// 包围盒（前端结算透传，后端零几何）
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub w: Option<f64>,
    #[serde(default)]
    pub h: Option<f64>,
    #[serde(default)]
    pub z: Option<f64>,
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

/// 指定画布的全量画布项（D6 按画布过滤）：一次 join notes / note_tags 并
/// 读取正文文件回填渲染数据（单画布项数量级 ≤ 千，全量拉取合理，design.md §4）。
pub fn get_items(
    conn: &Connection,
    canvas_id: &str,
    notes_dir: &Path,
) -> AppResult<Vec<CanvasItem>> {
    let mut tags_map = query_all_note_tags(conn)?;
    let mut stmt = conn.prepare(
        "SELECT ci.id, ci.item_type, ci.note_id, ci.stale_title, ci.parent_group_id, \
         ci.title, ci.x, ci.y, ci.width, ci.height, ci.z, ci.color, \
         n.id, n.kind, n.title \
         FROM canvas_items ci LEFT JOIN notes n ON n.id = ci.note_id \
         WHERE ci.canvas_id = ?1 \
         ORDER BY ci.z ASC, ci.created_at ASC, ci.id ASC",
    )?;
    let rows = stmt.query_map(params![canvas_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, String>(5)?,
            row.get::<_, f64>(6)?,
            row.get::<_, f64>(7)?,
            row.get::<_, f64>(8)?,
            row.get::<_, f64>(9)?,
            row.get::<_, f64>(10)?,
            row.get::<_, Option<String>>(11)?,
            row.get::<_, Option<String>>(12)?,
            row.get::<_, Option<String>>(13)?,
            row.get::<_, Option<String>>(14)?,
        ))
    })?;

    let mut items = Vec::new();
    for row in rows {
        let (
            id,
            item_type_raw,
            note_id,
            stale_title,
            parent_group_id,
            stored_title,
            x,
            y,
            width,
            height,
            z,
            color,
            note_row_id,
            note_kind_raw,
            note_title,
        ) = row?;
        let item_type = parse_item_type(&item_type_raw)?;
        let note_exists = note_row_id.is_some();
        let kind = match note_kind_raw {
            Some(raw) => Some(
                NoteKind::from_str(&raw)
                    .map_err(|err| AppError::Storage(format!("数据库中的笔记类型非法: {err}")))?,
            ),
            None => None,
        };
        // 同源渲染数据：仅存活笔记回填摘要与标签（失效项灰显，不再读文件）
        let (excerpt, tags) = if note_exists {
            let nid = note_id.as_deref().unwrap_or_default();
            let content = read_note_content(notes_dir, nid)?;
            let excerpt = if kind == Some(NoteKind::Table) {
                make_table_excerpt(&content, EXCERPT_MAX_CHARS)
            } else {
                make_excerpt(&content, EXCERPT_MAX_CHARS)
            };
            let tags = tags_map.remove(nid).unwrap_or_default();
            (Some(excerpt), tags)
        } else {
            (None, Vec::new())
        };
        let title = if note_exists {
            note_title.unwrap_or(stored_title)
        } else {
            stale_title.clone().unwrap_or(stored_title)
        };
        items.push(CanvasItem {
            id,
            item_type,
            note_id,
            stale_title,
            parent_group_id,
            title,
            x,
            y,
            width,
            height,
            z,
            color,
            excerpt,
            tags,
            kind,
            note_exists,
        });
    }
    Ok(items)
}

/// 读取笔记正文（失效防御：非 UUID id 不参与路径拼接）；文件缺失按空内容处理
/// （与 `list_note_cards` 同口径）。
fn read_note_content(notes_dir: &Path, note_id: &str) -> AppResult<String> {
    if uuid::Uuid::parse_str(note_id).is_err() {
        return Ok(String::new());
    }
    let path = files::note_file_path(notes_dir, note_id);
    match files::read_file(&path) {
        Ok(text) => Ok(text),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(err) => Err(AppError::Io(err)),
    }
}

// ---------------------------------------------------------------------------
// 创建
// ---------------------------------------------------------------------------

/// 在指定画布创建画布项（D6）：
/// - note 型：校验 `noteId` 指向存在的笔记（否则 `NoteNotFound`）且未在该画布上
///   （唯一索引按画布分桶 → `InvalidInput`「已在画布上」；同一笔记可进其他画布）；
/// - group 型：不引用笔记，标题缺省「分组」。
///
/// 新项不携带成员关系（进组由前端结算后经 `upsert_items` 提交）。
pub fn create_item(
    conn: &Connection,
    canvas_id: &str,
    notes_dir: &Path,
    input: CreateItemInput,
) -> AppResult<CanvasItem> {
    let now = now_rfc3339();
    let (note_id, title) = match input.item_type {
        CanvasItemType::Note => {
            let note_id = input
                .note_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::InvalidInput("笔记型画布项必须提供 noteId".to_string()))?;
            let note_title: String = conn
                .query_row(
                    "SELECT title FROM notes WHERE id = ?1",
                    params![note_id],
                    |row| row.get(0),
                )
                .map_err(|err| match err {
                    rusqlite::Error::QueryReturnedNoRows => AppError::NoteNotFound(note_id.clone()),
                    other => other.into(),
                })?;
            let occupied: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM canvas_items WHERE canvas_id = ?1 AND note_id = ?2)",
                params![canvas_id, note_id],
                |row| row.get(0),
            )?;
            if occupied {
                return Err(AppError::InvalidInput("该笔记已在画布上".to_string()));
            }
            (Some(note_id), note_title)
        }
        CanvasItemType::Group => {
            if input
                .note_id
                .as_deref()
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
            {
                return Err(AppError::InvalidInput("组型画布项不引用笔记".to_string()));
            }
            let title = input
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_GROUP_TITLE)
                .to_string();
            (None, title)
        }
    };

    let id = uuid::Uuid::new_v4().to_string();
    let color = input
        .color
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    conn.execute(
        "INSERT INTO canvas_items \
         (id, canvas_id, item_type, note_id, stale_title, parent_group_id, title, \
          x, y, width, height, z, color, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12)",
        params![
            id,
            canvas_id,
            input.item_type.as_str(),
            note_id,
            title,
            input.x,
            input.y,
            input.width.unwrap_or(DEFAULT_WIDTH),
            input.height.unwrap_or(DEFAULT_HEIGHT),
            input.z.unwrap_or(0.0),
            color,
            now,
        ],
    )?;

    // 复用全量查询回填 join 渲染数据，保证返回结构与 canvas_get 一致
    get_items(conn, canvas_id, notes_dir)?
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| AppError::Storage("画布项创建后读取失败".to_string()))
}

// ---------------------------------------------------------------------------
// 批量保存
// ---------------------------------------------------------------------------

/// 批量保存指定画布的画布项（design.md §4 + D6）：事务内逐补丁
/// read-modify-write，全部补丁预校验通过后才开写，任何一条失败整体回滚。
/// 补丁目标不属于该画布 → `InvalidInput`（跨画布 patch 拒绝）。
/// 返回保存后该画布的全量画布项。
pub fn upsert_items(
    conn: &mut Connection,
    canvas_id: &str,
    patches: &[UpsertItemPatch],
    notes_dir: &Path,
) -> AppResult<Vec<CanvasItem>> {
    if patches.is_empty() {
        // 空批次（防抖 flush 可能产生）：无变更，直接返回当前全量
        return get_items(conn, canvas_id, notes_dir);
    }

    // 预校验：id 存在性 + 归属画布 + 成员关系结构约束（全部通过前不落任何写）
    let mut validated_types = Vec::with_capacity(patches.len());
    {
        let mut stmt =
            conn.prepare("SELECT item_type, canvas_id FROM canvas_items WHERE id = ?1")?;
        for patch in patches {
            let (item_type_raw, item_canvas): (String, String) = stmt
                .query_row(params![patch.id], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(|err| match err {
                    rusqlite::Error::QueryReturnedNoRows => {
                        AppError::InvalidInput(format!("画布项不存在: {}", patch.id))
                    }
                    other => other.into(),
                })?;
            if item_canvas != canvas_id {
                return Err(AppError::InvalidInput(format!(
                    "画布项不属于该画布: {}",
                    patch.id
                )));
            }
            let item_type = parse_item_type(&item_type_raw)?;
            validate_parent(conn, canvas_id, patch, item_type)?;
            validated_types.push(item_type);
        }
    }

    let now = now_rfc3339();
    {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (patch, item_type) in patches.iter().zip(&validated_types) {
            let current: (
                f64,
                f64,
                f64,
                f64,
                f64,
                String,
                Option<String>,
                Option<String>,
            ) = tx.query_row(
                "SELECT x, y, width, height, z, title, color, parent_group_id \
                     FROM canvas_items WHERE id = ?1",
                params![patch.id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                    ))
                },
            )?;
            let (cx, cy, cw, ch, cz, ctitle, ccolor, cparent) = current;
            let x = patch.x.unwrap_or(cx);
            let y = patch.y.unwrap_or(cy);
            let width = patch.width.unwrap_or(cw);
            let height = patch.height.unwrap_or(ch);
            let z = patch.z.unwrap_or(cz);
            // 标题与颜色仅对组型生效：note 型展示以 notes 表实时值为准（同源一致）
            let (title, color) = if *item_type == CanvasItemType::Group {
                let title = patch
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or(ctitle);
                let color = match &patch.color {
                    Some(Some(c)) => {
                        let trimmed = c.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(trimmed.to_string())
                        }
                    }
                    Some(None) => None,
                    None => ccolor,
                };
                (title, color)
            } else {
                (ctitle, ccolor)
            };
            let parent_group_id = match &patch.parent_group_id {
                Some(set) => set.clone(),
                None => cparent,
            };
            tx.execute(
                "UPDATE canvas_items SET x = ?1, y = ?2, width = ?3, height = ?4, z = ?5, \
                 title = ?6, color = ?7, parent_group_id = ?8, updated_at = ?9 WHERE id = ?10",
                params![
                    x,
                    y,
                    width,
                    height,
                    z,
                    title,
                    color,
                    parent_group_id,
                    now,
                    patch.id
                ],
            )?;
        }
        tx.commit()?;
    }

    get_items(conn, canvas_id, notes_dir)
}

/// 成员关系结构校验（design.md §3/§4：组不可嵌套 + D6 跨画布拒绝）：
/// - 组型项不允许被设 parent（组不能成为另一个组的成员）；
/// - 目标必须存在、为组型且属于同一画布；
/// - 目标组自身 parent 必须为 NULL（禁止两级嵌套）。
fn validate_parent(
    conn: &Connection,
    canvas_id: &str,
    patch: &UpsertItemPatch,
    item_type: CanvasItemType,
) -> AppResult<()> {
    let Some(Some(group_id)) = patch.parent_group_id.as_ref() else {
        return Ok(());
    };
    if item_type == CanvasItemType::Group {
        return Err(AppError::InvalidInput(
            "组不可嵌套：组框不能加入另一个组".to_string(),
        ));
    }
    let (target_type, target_parent, target_canvas): (String, Option<String>, String) = conn
        .query_row(
            "SELECT item_type, parent_group_id, canvas_id FROM canvas_items WHERE id = ?1",
            params![group_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => {
                AppError::InvalidInput(format!("成员组不存在: {group_id}"))
            }
            other => other.into(),
        })?;
    if target_canvas != canvas_id {
        return Err(AppError::InvalidInput(format!(
            "成员组不属于该画布: {group_id}"
        )));
    }
    if parse_item_type(&target_type)? != CanvasItemType::Group {
        return Err(AppError::InvalidInput(format!(
            "成员关系只能指向组: {group_id}"
        )));
    }
    if target_parent.is_some() {
        return Err(AppError::InvalidInput(
            "组不可嵌套：目标组已属于另一个组".to_string(),
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 删除与失效联动
// ---------------------------------------------------------------------------

/// 批量删除指定画布的画布项（D6 按画布过滤：跨画布 id 静默跳过）。
/// 组删除时成员 `parent_group_id` 由外键 `ON DELETE SET NULL`
/// 自动置 NULL（成员保留原位，仅解除成员关系，D3）；失效项清理走同一命令。
/// 返回实际删除数（不属于该画布或已不存在的 id 计 0）。
pub fn delete_items(
    conn: &mut Connection,
    canvas_id: &str,
    ids: &[String],
) -> AppResult<DeleteItemsResult> {
    if ids.is_empty() {
        return Ok(DeleteItemsResult { deleted: 0 });
    }
    let mut deleted: usize = 0;
    {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for id in ids {
            deleted += tx.execute(
                "DELETE FROM canvas_items WHERE id = ?1 AND canvas_id = ?2",
                params![id, canvas_id],
            )?;
        }
        tx.commit()?;
    }
    Ok(DeleteItemsResult { deleted })
}

/// 笔记删除联动（R2）：把引用该笔记的画布项标记失效——快照 `stale_title`
/// 并置空 `note_id`。由 `notes::service::delete_note` 在删除 notes 行**之前**
/// 调用（行删除触发外键 SET NULL 后将无法定位需失效的项）；
/// 同一笔记可存在于多张画布，此处**跨画布全量**失效。
/// 没有任何画布引用该笔记时为幂等空操作。
pub fn mark_stale(conn: &Connection, note_id: &str, stale_title: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE canvas_items SET stale_title = ?2, note_id = NULL, updated_at = ?3 \
         WHERE note_id = ?1",
        params![note_id, stale_title, now_rfc3339()],
    )?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 白板手绘笔画 CRUD（迁移 v8 `canvas_strokes`，design.md §4；独立函数区：
// 不触碰 canvas_items / notes，前端结算几何，此处仅存取）
// ---------------------------------------------------------------------------

fn parse_stroke_kind(value: &str) -> AppResult<CanvasStrokeKind> {
    CanvasStrokeKind::from_str(value)
        .map_err(|err| AppError::Storage(format!("数据库中的笔画类型非法: {err}")))
}

/// 预校验合并产物：已有行以当前值为底座、新行以表默认值为底座，
/// 应用补丁后的最终状态（写入前统一校验，任何一条失败整体拒绝）。
struct MergedStroke {
    kind: CanvasStrokeKind,
    color: String,
    width: f64,
    text: Option<String>,
    points_json: Option<String>,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    z: f64,
    created_at: String,
}

/// kind 与数据匹配校验（design.md §4）：path 必带非空点列、text 必带非空
/// 内容；在补丁合并后的最终状态上调用，错配 → `InvalidInput`。
fn validate_stroke_data(
    kind: CanvasStrokeKind,
    text: Option<&str>,
    points_json: Option<&str>,
) -> AppResult<()> {
    let matches = match kind {
        CanvasStrokeKind::Path => points_json.is_some_and(|json| {
            serde_json::from_str::<Vec<[f64; 2]>>(json)
                .map(|points| !points.is_empty())
                .unwrap_or(false)
        }),
        CanvasStrokeKind::Text => text.is_some_and(|t| !t.trim().is_empty()),
    };
    if !matches {
        return Err(AppError::InvalidInput(match kind {
            CanvasStrokeKind::Path => "path 型笔画必须携带非空点列 points".to_string(),
            CanvasStrokeKind::Text => "text 型笔画必须携带非空内容 text".to_string(),
        }));
    }
    Ok(())
}

/// 指定画布的全量手绘笔画（z 升序，design.md §4）：`points_json` 解析回
/// 点列返回（JSON 损坏 → Storage，防御脏数据）；text / points 按 kind 对应。
pub fn get_strokes(conn: &Connection, canvas_id: &str) -> AppResult<Vec<CanvasStroke>> {
    let mut stmt = conn.prepare(
        "SELECT id, canvas_id, kind, color, width, text, points_json, x, y, w, h, z \
         FROM canvas_strokes WHERE canvas_id = ?1 \
         ORDER BY z ASC, created_at ASC, id ASC",
    )?;
    let rows = stmt.query_map(params![canvas_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
            row.get::<_, f64>(4)?,
            row.get::<_, Option<String>>(5)?,
            row.get::<_, Option<String>>(6)?,
            row.get::<_, f64>(7)?,
            row.get::<_, f64>(8)?,
            row.get::<_, f64>(9)?,
            row.get::<_, f64>(10)?,
            row.get::<_, f64>(11)?,
        ))
    })?;

    let mut strokes = Vec::new();
    for row in rows {
        let (id, row_canvas, kind_raw, color, width, text, points_json, x, y, w, h, z) = row?;
        let kind = parse_stroke_kind(&kind_raw)?;
        let points = match points_json {
            Some(json) => {
                if kind == CanvasStrokeKind::Path {
                    let parsed: Vec<[f64; 2]> = serde_json::from_str(&json)
                        .map_err(|err| AppError::Storage(format!("笔画点列 JSON 损坏: {err}")))?;
                    Some(parsed)
                } else {
                    None
                }
            }
            None => None,
        };
        strokes.push(CanvasStroke {
            id,
            canvas_id: row_canvas,
            kind,
            color,
            width,
            text,
            points,
            x,
            y,
            w,
            h,
            z,
        });
    }
    Ok(strokes)
}

/// 批量保存指定画布的手绘笔画（design.md §4）：与 `upsert_items` 同款
/// 「全部补丁预校验通过才开写」模式——新 id 插入（kind 必带，缺省字段取
/// 表默认值）、已有 id 合并更新（三态补丁；合并基于库中当前值）。
/// 同一批次内同一 id 出现多个补丁时，各补丁的合并基线均为库中当前值
/// （按序 UPSERT，后补丁整体覆盖前补丁的效果）；前端 diff 保证每笔画
/// 至多一个补丁，此为幂等兜底语义。
/// - 补丁目标（已有行）不属于该画布 → `InvalidInput`（拒绝静默跨画布改写，
///   与 upsert_items 同语义）；
/// - kind 与数据错配（合并后 path 无非空点列 / text 无非空内容）→
///   `InvalidInput`；
/// - 已有行保留原 `created_at`，更新只刷新 `updated_at`。
/// 返回保存后该画布的全量笔画（z 升序）。
pub fn save_strokes(
    conn: &mut Connection,
    canvas_id: &str,
    patches: &[StrokePatch],
) -> AppResult<Vec<CanvasStroke>> {
    if patches.is_empty() {
        // 空批次（防抖 flush 可能产生）：无变更，直接返回当前全量
        return get_strokes(conn, canvas_id);
    }

    // 预校验 + 合并（全部通过前不落任何写）
    let now = now_rfc3339();
    let mut merged: Vec<MergedStroke> = Vec::with_capacity(patches.len());
    {
        let mut stmt = conn.prepare(
            "SELECT kind, color, width, text, points_json, x, y, w, h, z, created_at, canvas_id \
             FROM canvas_strokes WHERE id = ?1",
        )?;
        for patch in patches {
            let existing: Option<(
                String,
                String,
                f64,
                Option<String>,
                Option<String>,
                f64,
                f64,
                f64,
                f64,
                f64,
                String,
                String,
            )> = match stmt.query_row(params![patch.id], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                    row.get(10)?,
                    row.get(11)?,
                ))
            }) {
                Ok(values) => Some(values),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(err) => return Err(err.into()),
            };

            let is_existing = existing.is_some();
            let mut m = match existing {
                Some((
                    kind_raw,
                    color,
                    width,
                    text,
                    points_json,
                    x,
                    y,
                    w,
                    h,
                    z,
                    created_at,
                    row_canvas,
                )) => {
                    if row_canvas != canvas_id {
                        return Err(AppError::InvalidInput(format!(
                            "笔画不属于该画布: {}",
                            patch.id
                        )));
                    }
                    MergedStroke {
                        kind: parse_stroke_kind(&kind_raw)?,
                        color,
                        width,
                        text,
                        points_json,
                        x,
                        y,
                        w,
                        h,
                        z,
                        created_at,
                    }
                }
                None => MergedStroke {
                    kind: CanvasStrokeKind::Path, // 占位：新行缺 kind 在下方显式报错
                    color: DEFAULT_STROKE_COLOR.to_string(),
                    width: DEFAULT_STROKE_WIDTH,
                    text: None,
                    points_json: None,
                    x: 0.0,
                    y: 0.0,
                    w: 0.0,
                    h: 0.0,
                    z: 0.0,
                    created_at: now.clone(),
                },
            };

            if let Some(kind) = patch.kind {
                m.kind = kind;
            } else if !is_existing {
                return Err(AppError::InvalidInput(format!(
                    "新笔画必须提供 kind: {}",
                    patch.id
                )));
            }
            if let Some(color) = &patch.color {
                let trimmed = color.trim();
                if trimmed.is_empty() {
                    return Err(AppError::InvalidInput(format!(
                        "笔画颜色不能为空白: {}",
                        patch.id
                    )));
                }
                m.color = trimmed.to_string();
            }
            if let Some(width) = patch.width {
                m.width = width;
            }
            if let Some(set) = &patch.text {
                m.text = set.clone();
            }
            match &patch.points {
                Some(Some(points)) => {
                    m.points_json =
                        Some(serde_json::to_string(points).map_err(|err| {
                            AppError::Storage(format!("笔画点列序列化失败: {err}"))
                        })?);
                }
                Some(None) => m.points_json = None,
                None => {}
            }
            if let Some(v) = patch.x {
                m.x = v;
            }
            if let Some(v) = patch.y {
                m.y = v;
            }
            if let Some(v) = patch.w {
                m.w = v;
            }
            if let Some(v) = patch.h {
                m.h = v;
            }
            if let Some(v) = patch.z {
                m.z = v;
            }
            validate_stroke_data(m.kind, m.text.as_deref(), m.points_json.as_deref())?;
            merged.push(m);
        }
    }

    // 写入：UPSERT 全字段覆写（id 主键冲突 = 更新分支，保留原 created_at）。
    // merged 与 patches 预校验时严格同序推进，zip 取对应补丁 id。
    let now = now_rfc3339();
    {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (patch, m) in patches.iter().zip(&merged) {
            tx.execute(
                "INSERT INTO canvas_strokes \
                 (id, canvas_id, kind, color, width, text, points_json, \
                  x, y, w, h, z, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14) \
                 ON CONFLICT(id) DO UPDATE SET \
                   kind = excluded.kind, color = excluded.color, width = excluded.width, \
                   text = excluded.text, points_json = excluded.points_json, \
                   x = excluded.x, y = excluded.y, w = excluded.w, h = excluded.h, \
                   z = excluded.z, updated_at = excluded.updated_at",
                params![
                    patch.id,
                    canvas_id,
                    m.kind.as_str(),
                    m.color,
                    m.width,
                    m.text,
                    m.points_json,
                    m.x,
                    m.y,
                    m.w,
                    m.h,
                    m.z,
                    m.created_at,
                    now,
                ],
            )?;
        }
        tx.commit()?;
    }

    get_strokes(conn, canvas_id)
}

/// 批量删除指定画布的手绘笔画（跨画布 id 静默跳过，与 `delete_items`
/// 同语义；画布删除的级联清空由外键 `ON DELETE CASCADE` 兜底）。
/// 返回实际删除数（不属于该画布或已不存在的 id 计 0）。
pub fn delete_strokes(
    conn: &mut Connection,
    canvas_id: &str,
    ids: &[String],
) -> AppResult<DeleteItemsResult> {
    if ids.is_empty() {
        return Ok(DeleteItemsResult { deleted: 0 });
    }
    let mut deleted: usize = 0;
    {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        for id in ids {
            deleted += tx.execute(
                "DELETE FROM canvas_strokes WHERE id = ?1 AND canvas_id = ?2",
                params![id, canvas_id],
            )?;
        }
        tx.commit()?;
    }
    Ok(DeleteItemsResult { deleted })
}

// ---------------------------------------------------------------------------
// 画布实体 CRUD（多画布 D1/D4；迁移 v7 建表并插入默认画布「画布」）
// ---------------------------------------------------------------------------

fn normalize_canvas_tags(tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let trimmed = raw.trim().trim_start_matches('#').trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn parse_canvas_tags(raw_json: &str) -> Vec<String> {
    match serde_json::from_str::<Vec<String>>(raw_json) {
        Ok(items) => normalize_canvas_tags(&items),
        Err(_) => Vec::new(),
    }
}

fn normalize_canvas_status(raw: &str) -> AppResult<String> {
    match raw.trim() {
        "draft" => Ok("draft".to_string()),
        "archived" => Ok("archived".to_string()),
        other => Err(AppError::InvalidInput(format!(
            "不支持的画布状态「{other}」（仅支持 draft / archived）"
        ))),
    }
}

/// 全部画布实体，按 `created_at` 升序（迁移后默认画布恒为第一张）。
pub fn list_canvases(conn: &Connection) -> AppResult<Vec<CanvasEntity>> {
    let mut stmt = conn.prepare(
        "SELECT id, name, tags_json, status, created_at, updated_at \
         FROM canvases ORDER BY created_at ASC, id ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        let tags_raw: String = row.get(2)?;
        Ok(CanvasEntity {
            id: row.get(0)?,
            name: row.get(1)?,
            tags: parse_canvas_tags(&tags_raw),
            status: row.get(3)?,
            created_at: row.get(4)?,
            updated_at: row.get(5)?,
        })
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// 解析目标画布 id（D6 缺省语义，供命令层统一入口）：
/// - 显式传入：必须指向存在的画布，否则 `InvalidInput`「画布不存在」；
/// - 缺省 / 空白：取第一张画布（`created_at` 最早，迁移后即默认画布「画布」），
///   兼容前端多画布改造完成前的过渡期调用。
pub fn resolve_canvas_id(conn: &Connection, canvas_id: Option<&str>) -> AppResult<String> {
    match canvas_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM canvases WHERE id = ?1)",
                params![id],
                |row| row.get(0),
            )?;
            if !exists {
                return Err(AppError::InvalidInput(format!("画布不存在: {id}")));
            }
            Ok(id.to_string())
        }
        None => conn
            .query_row(
                "SELECT id FROM canvases ORDER BY created_at ASC, id ASC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .map_err(|err| match err {
                rusqlite::Error::QueryReturnedNoRows => {
                    AppError::Storage("库中不存在任何画布".to_string())
                }
                other => other.into(),
            }),
    }
}

/// 画布名规整：trim；空白名 → `InvalidInput`。
fn normalize_canvas_name(name: &str) -> AppResult<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppError::InvalidInput("画布名不能为空".to_string()));
    }
    Ok(trimmed.to_string())
}

/// 目标名与其他画布冲突时自动追加 `-2`、`-3`… 后缀（D1）；`skip` 供 rename
/// 跳过自身（改名到当前名不加后缀）。
fn unique_canvas_name(conn: &Connection, base: &str, skip: Option<&str>) -> AppResult<String> {
    let mut candidate = base.to_string();
    let mut n = 2;
    loop {
        let taken: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM canvases WHERE name = ?1 AND (?2 IS NULL OR id != ?2))",
            params![candidate, skip],
            |row| row.get(0),
        )?;
        if !taken {
            return Ok(candidate);
        }
        candidate = format!("{base}-{n}");
        n += 1;
    }
}

/// 新建画布（D1）：重名自动 `-2` 后缀。返回完整实体。
pub fn create_canvas(conn: &Connection, name: &str) -> AppResult<CanvasEntity> {
    let base = normalize_canvas_name(name)?;
    let name = unique_canvas_name(conn, &base, None)?;
    let now = now_rfc3339();
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO canvases (id, name, tags_json, status, created_at, updated_at) VALUES (?1, ?2, '[]', 'draft', ?3, ?3)",
        params![id, name, now],
    )?;
    Ok(CanvasEntity {
        id,
        name,
        tags: Vec::new(),
        status: "draft".to_string(),
        created_at: now.clone(),
        updated_at: now,
    })
}

/// 重命名画布（D4）：目标名与其他画布冲突时自动 `-2` 后缀（跳过自身）；
/// 画布不存在 → `InvalidInput`。返回改名后的实体。
pub fn rename_canvas(conn: &Connection, id: &str, name: &str) -> AppResult<CanvasEntity> {
    let base = normalize_canvas_name(name)?;
    let (tags_raw, status, created_at): (String, String, String) = conn
        .query_row(
            "SELECT tags_json, status, created_at FROM canvases WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => {
                AppError::InvalidInput(format!("画布不存在: {id}"))
            }
            other => other.into(),
        })?;
    let name = unique_canvas_name(conn, &base, Some(id))?;
    let now = now_rfc3339();
    conn.execute(
        "UPDATE canvases SET name = ?1, updated_at = ?2 WHERE id = ?3",
        params![name, now, id],
    )?;
    Ok(CanvasEntity {
        id: id.to_string(),
        name,
        tags: parse_canvas_tags(&tags_raw),
        status,
        created_at,
        updated_at: now,
    })
}

/// 更新画布元数据（标签与草稿/归档状态），并将新增标签写入公用 `tags` 表。
pub fn update_canvas_meta(
    conn: &Connection,
    id: &str,
    tags: Option<Vec<String>>,
    status: Option<String>,
) -> AppResult<CanvasEntity> {
    let (name, existing_tags_raw, existing_status, created_at): (String, String, String, String) =
        conn.query_row(
            "SELECT name, tags_json, status, created_at FROM canvases WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => {
                AppError::InvalidInput(format!("画布不存在: {id}"))
            }
            other => other.into(),
        })?;

    let next_tags = match tags {
        Some(list) => normalize_canvas_tags(&list),
        None => parse_canvas_tags(&existing_tags_raw),
    };
    let next_status = match status {
        Some(raw) => normalize_canvas_status(&raw)?,
        None => existing_status,
    };
    let tags_json = serde_json::to_string(&next_tags)
        .map_err(|err| AppError::Storage(format!("序列化画布标签失败: {err}")))?;
    let now = now_rfc3339();

    conn.execute(
        "UPDATE canvases SET tags_json = ?1, status = ?2, updated_at = ?3 WHERE id = ?4",
        params![tags_json, next_status, now, id],
    )?;
    for tag in &next_tags {
        conn.execute(
            "INSERT OR IGNORE INTO tags (name) VALUES (?1)",
            params![tag],
        )?;
    }

    Ok(CanvasEntity {
        id: id.to_string(),
        name,
        tags: next_tags,
        status: next_status,
        created_at,
        updated_at: now,
    })
}

/// 删除画布（D4）：至少保留一张（删末张 → `InvalidInput`「至少保留一张画布」）；
/// 画布项随 `canvas_items.canvas_id` 外键 `ON DELETE CASCADE` 一并删除。
/// 画布不存在 → `InvalidInput`。成功返回 `DeleteCanvasResult { deleted: true }`
/// （与 `canvas_delete_items` / `flowcharts_delete` 等删除命令的返回形态一致）。
pub fn delete_canvas(conn: &Connection, id: &str) -> AppResult<DeleteCanvasResult> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM canvases WHERE id = ?1)",
        params![id],
        |row| row.get(0),
    )?;
    if !exists {
        return Err(AppError::InvalidInput(format!("画布不存在: {id}")));
    }
    let total: i64 = conn.query_row("SELECT COUNT(*) FROM canvases", [], |row| row.get(0))?;
    if total <= 1 {
        return Err(AppError::InvalidInput("至少保留一张画布".to_string()));
    }
    conn.execute("DELETE FROM canvases WHERE id = ?1", params![id])?;
    Ok(DeleteCanvasResult { deleted: true })
}

fn parse_item_type(value: &str) -> AppResult<CanvasItemType> {
    CanvasItemType::from_str(value)
        .map_err(|err| AppError::Storage(format!("数据库中的画布项类型非法: {err}")))
}

// ---------------------------------------------------------------------------
// 测试（implement.md Step 1：CRUD、唯一冲突、组删除、失效快照、嵌套拒绝、空库容错）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::model::{CreateNoteInput, NoteDetail};
    use crate::notes::service as notes_service;
    use crate::storage::db;
    use std::path::PathBuf;

    struct TestEnv {
        _dir: tempfile::TempDir,
        conn: Connection,
        notes_dir: PathBuf,
    }

    fn setup() -> TestEnv {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_connection(&dir.path().join("qynote.db")).unwrap();
        db::run_migrations(&conn).unwrap();
        let notes_dir = dir.path().join("notes");
        std::fs::create_dir_all(&notes_dir).unwrap();
        TestEnv {
            _dir: dir,
            conn,
            notes_dir,
        }
    }

    fn create_card(env: &mut TestEnv, title: &str, content: &str, tags: &[&str]) -> NoteDetail {
        notes_service::create_note(
            &mut env.conn,
            &env.notes_dir,
            CreateNoteInput {
                kind: NoteKind::Card,
                title: title.to_string(),
                content: Some(content.to_string()),
                tags: tags.iter().map(|t| t.to_string()).collect(),
                properties: vec![],
            },
        )
        .unwrap()
    }

    /// 迁移后库中第一张画布（= 默认画布「画布」）的 id。
    fn first_canvas(env: &TestEnv) -> String {
        resolve_canvas_id(&env.conn, None).unwrap()
    }

    fn create_note_item(env: &TestEnv, canvas: &str, note: &NoteDetail) -> CanvasItem {
        create_item(
            &env.conn,
            canvas,
            &env.notes_dir,
            CreateItemInput {
                item_type: CanvasItemType::Note,
                note_id: Some(note.summary.id.clone()),
                title: None,
                color: None,
                x: 0.0,
                y: 0.0,
                width: None,
                height: None,
                z: None,
            },
        )
        .unwrap()
    }

    fn create_group(env: &TestEnv, canvas: &str, title: Option<&str>) -> CanvasItem {
        create_item(
            &env.conn,
            canvas,
            &env.notes_dir,
            CreateItemInput {
                item_type: CanvasItemType::Group,
                note_id: None,
                title: title.map(ToString::to_string),
                color: Some("blue".to_string()),
                x: 0.0,
                y: 0.0,
                width: None,
                height: None,
                z: None,
            },
        )
        .unwrap()
    }

    fn geometry_patch(id: &str) -> UpsertItemPatch {
        UpsertItemPatch {
            id: id.to_string(),
            x: None,
            y: None,
            width: None,
            height: None,
            z: None,
            parent_group_id: None,
            title: None,
            color: None,
        }
    }

    // 空库容错：无画布项时返回空列表
    #[test]
    fn get_items_on_empty_library_returns_empty() {
        let mut env = setup();
        let cid = first_canvas(&env);
        let items = get_items(&env.conn, &cid, &env.notes_dir).unwrap();
        assert!(items.is_empty());

        // 空批次 upsert / 空删除同样安全
        let after = upsert_items(&mut env.conn, &cid, &[], &env.notes_dir).unwrap();
        assert!(after.is_empty());
        let deleted = delete_items(&mut env.conn, &cid, &[]).unwrap();
        assert_eq!(deleted.deleted, 0);
    }

    // CRUD 正常路径：note 型带 join 渲染数据，组型默认标题与缺省几何
    #[test]
    fn create_items_roundtrip_with_joined_render_data() {
        let mut env = setup();
        let cid = first_canvas(&env);
        let note = create_card(
            &mut env,
            "画布上的卡片",
            "第一段正文\n第二段正文",
            &["画布", "测试"],
        );

        let item = create_item(
            &env.conn,
            &cid,
            &env.notes_dir,
            CreateItemInput {
                item_type: CanvasItemType::Note,
                note_id: Some(note.summary.id.clone()),
                title: None,
                color: None,
                x: 42.5,
                y: -7.0,
                width: Some(320.0),
                height: Some(200.0),
                z: Some(3.0),
            },
        )
        .unwrap();
        assert_eq!(item.item_type, CanvasItemType::Note);
        assert_eq!(item.note_id.as_deref(), Some(note.summary.id.as_str()));
        assert!(item.note_exists);
        assert_eq!(item.title, "画布上的卡片");
        assert_eq!(item.x, 42.5);
        assert_eq!(item.y, -7.0);
        assert_eq!(item.width, 320.0);
        assert_eq!(item.height, 200.0);
        assert_eq!(item.z, 3.0);
        assert_eq!(item.color, None);
        assert_eq!(item.kind, Some(NoteKind::Card));
        // 标签与网格视图同一查询口径（ORDER BY name 二进制序）
        assert_eq!(item.tags, vec!["测试".to_string(), "画布".to_string()]);
        assert!(item
            .excerpt
            .as_deref()
            .is_some_and(|e| e.contains("第一段正文")));

        let group = create_group(&env, &cid, None);
        assert_eq!(group.item_type, CanvasItemType::Group);
        assert_eq!(group.title, "分组");
        assert_eq!(group.color.as_deref(), Some("blue"));
        assert_eq!(group.width, DEFAULT_WIDTH);
        assert_eq!(group.height, DEFAULT_HEIGHT);
        assert_eq!(group.note_id, None);
        assert_eq!(group.excerpt, None);
        assert!(group.tags.is_empty());
        assert_eq!(group.kind, None);
        assert!(!group.note_exists);

        // 全量读取包含两类项，组型标题可自定义（trim 掉首尾空白）
        let renamed = create_group(&env, &cid, Some("  重点整理  "));
        let all = get_items(&env.conn, &cid, &env.notes_dir).unwrap();
        assert_eq!(all.len(), 3);
        let found = all.iter().find(|i| i.id == renamed.id).unwrap();
        assert_eq!(found.title, "重点整理");
    }

    // 创建校验：note 不存在 / 重复上画布 / 类型与 noteId 组合非法
    #[test]
    fn create_item_rejects_missing_duplicate_and_illegal_type_note_pairs() {
        let mut env = setup();
        let cid = first_canvas(&env);
        let note = create_card(&mut env, "唯一性", "正文", &[]);

        // note 不存在 → NoteNotFound
        let missing = create_item(
            &env.conn,
            &cid,
            &env.notes_dir,
            CreateItemInput {
                item_type: CanvasItemType::Note,
                note_id: Some("00000000-0000-4000-8000-000000000000".to_string()),
                title: None,
                color: None,
                x: 0.0,
                y: 0.0,
                width: None,
                height: None,
                z: None,
            },
        )
        .unwrap_err();
        assert!(matches!(missing, AppError::NoteNotFound(_)));

        // note 型缺 noteId → InvalidInput
        let no_id = create_item(
            &env.conn,
            &cid,
            &env.notes_dir,
            CreateItemInput {
                item_type: CanvasItemType::Note,
                note_id: None,
                title: None,
                color: None,
                x: 0.0,
                y: 0.0,
                width: None,
                height: None,
                z: None,
            },
        )
        .unwrap_err();
        assert!(matches!(no_id, AppError::InvalidInput(_)));

        create_note_item(&env, &cid, &note);

        // 同一笔记重复上同一画布 → InvalidInput「已在画布上」
        let dup = create_item(
            &env.conn,
            &cid,
            &env.notes_dir,
            CreateItemInput {
                item_type: CanvasItemType::Note,
                note_id: Some(note.summary.id.clone()),
                title: None,
                color: None,
                x: 0.0,
                y: 0.0,
                width: None,
                height: None,
                z: None,
            },
        )
        .unwrap_err();
        assert!(matches!(dup, AppError::InvalidInput(msg) if msg.contains("已在画布上")));

        // 组型携带 noteId → InvalidInput
        let group_with_note = create_item(
            &env.conn,
            &cid,
            &env.notes_dir,
            CreateItemInput {
                item_type: CanvasItemType::Group,
                note_id: Some(note.summary.id.clone()),
                title: None,
                color: None,
                x: 0.0,
                y: 0.0,
                width: None,
                height: None,
                z: None,
            },
        )
        .unwrap_err();
        assert!(matches!(group_with_note, AppError::InvalidInput(_)));

        // 全库仍只有这一个画布项（部分唯一索引兜底）
        let count: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM canvas_items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    // upsert 正常路径：几何 / z / 成员关系 / 组标题颜色的合并更新
    #[test]
    fn upsert_updates_geometry_membership_and_group_fields() {
        let mut env = setup();
        let cid = first_canvas(&env);
        let note_a = create_card(&mut env, "成员A", "A 正文", &["组内"]);
        let note_b = create_card(&mut env, "成员B", "", &[]);
        let group = create_group(&env, &cid, Some("初始组"));
        let item_a = create_note_item(&env, &cid, &note_a);
        let item_b = create_note_item(&env, &cid, &note_b);

        // 移动 A 并入组；组改名换色
        let patches = vec![
            UpsertItemPatch {
                parent_group_id: Some(Some(group.id.clone())),
                ..geometry_patch(&item_a.id)
            },
            UpsertItemPatch {
                x: Some(100.0),
                y: Some(50.0),
                z: Some(9.0),
                ..geometry_patch(&item_a.id)
            },
            UpsertItemPatch {
                title: Some("  新组名  ".to_string()),
                color: Some(Some("red".to_string())),
                ..geometry_patch(&group.id)
            },
        ];
        let after = upsert_items(&mut env.conn, &cid, &patches, &env.notes_dir).unwrap();
        let a = after.iter().find(|i| i.id == item_a.id).unwrap();
        assert_eq!(a.parent_group_id.as_deref(), Some(group.id.as_str()));
        assert_eq!(a.x, 100.0);
        assert_eq!(a.y, 50.0);
        assert_eq!(a.z, 9.0);
        // 未提及的字段保持不变
        assert_eq!(a.width, DEFAULT_WIDTH);
        let g = after.iter().find(|i| i.id == group.id).unwrap();
        assert_eq!(g.title, "新组名");
        assert_eq!(g.color.as_deref(), Some("red"));
        // 未补丁的 B 不受影响
        let b = after.iter().find(|i| i.id == item_b.id).unwrap();
        assert_eq!(b.parent_group_id, None);
        assert_eq!(b.x, 0.0);

        // 退出组：Some(None) 置空 parent；组颜色 Some(None) 清空
        let patches = vec![
            UpsertItemPatch {
                parent_group_id: Some(None),
                ..geometry_patch(&item_a.id)
            },
            UpsertItemPatch {
                color: Some(None),
                ..geometry_patch(&group.id)
            },
        ];
        let after = upsert_items(&mut env.conn, &cid, &patches, &env.notes_dir).unwrap();
        let a = after.iter().find(|i| i.id == item_a.id).unwrap();
        assert_eq!(a.parent_group_id, None);
        let g = after.iter().find(|i| i.id == group.id).unwrap();
        assert_eq!(g.color, None);
        assert_eq!(g.title, "新组名");

        // note 型补丁携带 title/color 被忽略（展示以 notes 表为准），不报错
        let patches = vec![UpsertItemPatch {
            title: Some("不应生效".to_string()),
            color: Some(Some("green".to_string())),
            ..geometry_patch(&item_a.id)
        }];
        let after = upsert_items(&mut env.conn, &cid, &patches, &env.notes_dir).unwrap();
        let a = after.iter().find(|i| i.id == item_a.id).unwrap();
        assert_eq!(a.title, "成员A");
        assert_eq!(a.color, None);
    }

    // upsert 校验：未知 id / 组不可嵌套 / parent 指向非组
    #[test]
    fn upsert_rejects_unknown_ids_and_illegal_parents() {
        let mut env = setup();
        let cid = first_canvas(&env);
        let note_a = create_card(&mut env, "A", "", &[]);
        let note_b = create_card(&mut env, "B", "", &[]);
        let outer = create_group(&env, &cid, Some("外层组"));
        let item_a = create_note_item(&env, &cid, &note_a);
        let item_b = create_note_item(&env, &cid, &note_b);

        // 未知 id → InvalidInput
        let err = upsert_items(
            &mut env.conn,
            &cid,
            &[geometry_patch("ghost-id")],
            &env.notes_dir,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("画布项不存在")));

        // note 的 parent 指向另一个 note → InvalidInput（只能指向组）
        let err = upsert_items(
            &mut env.conn,
            &cid,
            &[UpsertItemPatch {
                parent_group_id: Some(Some(item_b.id.clone())),
                ..geometry_patch(&item_a.id)
            }],
            &env.notes_dir,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("只能指向组")));

        // 组型项设 parent → InvalidInput（组不可嵌套）
        let err = upsert_items(
            &mut env.conn,
            &cid,
            &[UpsertItemPatch {
                parent_group_id: Some(Some(outer.id.clone())),
                ..geometry_patch(&outer.id)
            }],
            &env.notes_dir,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("组不可嵌套")));

        // 目标组自身已在另一个组内 → InvalidInput。
        // 该状态只能通过绕过 service 的写入构造（service 层已拒绝产生它），
        // 此处用裸 SQL 造出嵌套组以验证防御性校验。
        let nested = uuid::Uuid::new_v4().to_string();
        env.conn
            .execute(
                "INSERT INTO canvas_items \
                 (id, canvas_id, item_type, note_id, parent_group_id, title, created_at, updated_at) \
                 VALUES (?1, ?2, 'group', NULL, ?3, '嵌套组', 'x', 'x')",
                params![nested, cid, outer.id],
            )
            .unwrap();
        let err = upsert_items(
            &mut env.conn,
            &cid,
            &[UpsertItemPatch {
                parent_group_id: Some(Some(nested.clone())),
                ..geometry_patch(&item_a.id)
            }],
            &env.notes_dir,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("组不可嵌套")));

        // 不存在的目标组 → InvalidInput
        let err = upsert_items(
            &mut env.conn,
            &cid,
            &[UpsertItemPatch {
                parent_group_id: Some(Some("missing-group".to_string())),
                ..geometry_patch(&item_a.id)
            }],
            &env.notes_dir,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("成员组不存在")));

        // 校验失败不产生任何写入（预校验整体拒绝）
        let count: i64 = env
            .conn
            .query_row(
                "SELECT COUNT(*) FROM canvas_items WHERE parent_group_id IS NOT NULL \
                 AND item_type = 'note'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }

    // 删除：组删除 → 成员 parent 置 NULL（成员保留原位），返回实际删除数
    #[test]
    fn delete_items_nulls_member_parent_and_counts() {
        let mut env = setup();
        let cid = first_canvas(&env);
        let note_a = create_card(&mut env, "成员A", "", &[]);
        let note_b = create_card(&mut env, "成员B", "", &[]);
        let group = create_group(&env, &cid, None);
        let item_a = create_note_item(&env, &cid, &note_a);
        let item_b = create_note_item(&env, &cid, &note_b);
        upsert_items(
            &mut env.conn,
            &cid,
            &[
                UpsertItemPatch {
                    parent_group_id: Some(Some(group.id.clone())),
                    ..geometry_patch(&item_a.id)
                },
                UpsertItemPatch {
                    parent_group_id: Some(Some(group.id.clone())),
                    ..geometry_patch(&item_b.id)
                },
                UpsertItemPatch {
                    x: Some(500.0),
                    ..geometry_patch(&item_b.id)
                },
            ],
            &env.notes_dir,
        )
        .unwrap();

        // 删除组 + 一个成员 + 一个不存在的 id
        let result = delete_items(
            &mut env.conn,
            &cid,
            &[group.id.clone(), item_a.id.clone(), "ghost".to_string()],
        )
        .unwrap();
        assert_eq!(result.deleted, 2);

        let after = get_items(&env.conn, &cid, &env.notes_dir).unwrap();
        // 组与成员 A 已删除，成员 B 保留且 parent 为 NULL、位置不变
        assert_eq!(after.len(), 1);
        let b = &after[0];
        assert_eq!(b.id, item_b.id);
        assert_eq!(b.parent_group_id, None);
        assert_eq!(b.x, 500.0);
    }

    // 笔记删除联动：画布项转为失效（stale_title 快照、note_id 置 NULL）
    #[test]
    fn delete_note_marks_canvas_items_stale() {
        let mut env = setup();
        let cid = first_canvas(&env);
        let on_canvas = create_card(&mut env, "将失效的卡片", "失效前的正文", &["标签A"]);
        let off_canvas = create_card(&mut env, "不在画布的卡片", "", &[]);
        let stale_item = create_note_item(&env, &cid, &on_canvas);
        create_note_item(&env, &cid, &off_canvas);

        // 删除画布上的笔记 → 引用项灰显失效而非消失
        notes_service::delete_note(&mut env.conn, &env.notes_dir, &on_canvas.summary.id).unwrap();
        let after = get_items(&env.conn, &cid, &env.notes_dir).unwrap();
        let item = after.iter().find(|i| i.id == stale_item.id).unwrap();
        assert!(!item.note_exists);
        assert_eq!(item.note_id, None);
        assert_eq!(item.stale_title.as_deref(), Some("将失效的卡片"));
        assert_eq!(item.title, "将失效的卡片"); // 展示名回落到失效快照
        assert_eq!(item.excerpt, None);
        assert!(item.tags.is_empty());
        assert_eq!(item.kind, None);

        // 清理失效项：走同一 delete 命令
        let result = delete_items(&mut env.conn, &cid, &[stale_item.id.clone()]).unwrap();
        assert_eq!(result.deleted, 1);
        let after = get_items(&env.conn, &cid, &env.notes_dir).unwrap();
        assert_eq!(after.len(), 1); // 只剩不在画布的引用项

        // 删除未上画布的笔记：mark_stale 幂等空操作，不影响其余项
        notes_service::delete_note(&mut env.conn, &env.notes_dir, &off_canvas.summary.id).unwrap();
        let final_items = get_items(&env.conn, &cid, &env.notes_dir).unwrap();
        assert_eq!(final_items.len(), 1);
    }

    // serde 契约：camelCase 字段名与 design.md §4 一致
    #[test]
    fn canvas_item_serializes_camel_case() {
        let item = CanvasItem {
            id: "i1".to_string(),
            item_type: CanvasItemType::Note,
            note_id: Some("n1".to_string()),
            stale_title: None,
            parent_group_id: Some("g1".to_string()),
            title: "标题".to_string(),
            x: 1.0,
            y: 2.0,
            width: 280.0,
            height: 160.0,
            z: 0.0,
            color: None,
            excerpt: Some("摘要".to_string()),
            tags: vec!["t".to_string()],
            kind: Some(NoteKind::Card),
            note_exists: true,
        };
        let json = serde_json::to_value(&item).unwrap();
        assert_eq!(json["itemType"], "note");
        assert_eq!(json["noteId"], "n1");
        assert_eq!(json["parentGroupId"], "g1");
        assert_eq!(json["noteExists"], true);
        assert_eq!(json["staleTitle"], serde_json::Value::Null);
        assert_eq!(json["excerpt"], "摘要");

        let patch: UpsertItemPatch =
            serde_json::from_str(r#"{"id":"i1","parentGroupId":null}"#).unwrap();
        assert_eq!(patch.parent_group_id, Some(None)); // 显式置空三态
        let patch_set: UpsertItemPatch =
            serde_json::from_str(r#"{"id":"i1","parentGroupId":"g1","color":null}"#).unwrap();
        assert_eq!(patch_set.parent_group_id, Some(Some("g1".to_string())));
        assert_eq!(patch_set.color, Some(None));
        let patch_absent: UpsertItemPatch = serde_json::from_str(r#"{"id":"i1"}"#).unwrap();
        assert_eq!(patch_absent.parent_group_id, None); // 未提及

        // 画布实体同样 camelCase（D1 契约）
        let entity = CanvasEntity {
            id: "c1".to_string(),
            name: "画布".to_string(),
            tags: vec!["设计".to_string()],
            status: "draft".to_string(),
            created_at: "t1".to_string(),
            updated_at: "t2".to_string(),
        };
        let json = serde_json::to_value(&entity).unwrap();
        assert_eq!(json["id"], "c1");
        assert_eq!(json["name"], "画布");
        assert_eq!(json["tags"], serde_json::json!(["设计"]));
        assert_eq!(json["status"], "draft");
        assert_eq!(json["createdAt"], "t1");
        assert_eq!(json["updatedAt"], "t2");
    }

    // 多画布 CRUD（D1/D4）：默认画布唯一、重名 -2 后缀、rename 同名检测与
    // 不存在拒绝、末张拒绝
    #[test]
    fn canvas_crud_create_rename_delete_with_guards() {
        let env = setup();

        // 迁移后恰有一张默认画布「画布」
        let initial = list_canvases(&env.conn).unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].name, "画布");

        // 新建：重名自动 -2、-3
        let first = create_canvas(&env.conn, "工作").unwrap();
        let second = create_canvas(&env.conn, "工作").unwrap();
        let third = create_canvas(&env.conn, "工作").unwrap();
        assert_eq!(first.name, "工作");
        assert_eq!(second.name, "工作-2");
        assert_eq!(third.name, "工作-3");

        // list 按 created_at 升序：默认画布恒排第一
        let all = list_canvases(&env.conn).unwrap();
        assert_eq!(all.len(), 4);
        assert_eq!(all[0].id, initial[0].id);
        assert_eq!(all[1].id, first.id);
        assert_eq!(all[2].id, second.id);
        assert_eq!(all[3].id, third.id);

        // rename：目标名与他画布冲突 → 后缀；改名到当前名 → 不加后缀
        let renamed = rename_canvas(&env.conn, &third.id, "随笔").unwrap();
        assert_eq!(renamed.name, "随笔");
        let same = rename_canvas(&env.conn, &third.id, "  随笔  ").unwrap();
        assert_eq!(same.name, "随笔");

        // rename 不存在的画布 / 空白名 → InvalidInput
        let missing = rename_canvas(&env.conn, "ghost", "x").unwrap_err();
        assert!(matches!(missing, AppError::InvalidInput(msg) if msg.contains("画布不存在")));
        assert!(create_canvas(&env.conn, "   ").is_err());

        // 删除非末张正常；末张拒绝；不存在的 id 拒绝
        assert!(delete_canvas(&env.conn, &first.id).unwrap().deleted);
        assert!(delete_canvas(&env.conn, &second.id).unwrap().deleted);
        assert!(delete_canvas(&env.conn, &third.id).unwrap().deleted);
        let last = delete_canvas(&env.conn, &initial[0].id).unwrap_err();
        assert!(matches!(last, AppError::InvalidInput(msg) if msg.contains("至少保留一张画布")));
        let ghost = delete_canvas(&env.conn, "ghost").unwrap_err();
        assert!(matches!(ghost, AppError::InvalidInput(msg) if msg.contains("画布不存在")));
        assert_eq!(list_canvases(&env.conn).unwrap().len(), 1);
    }

    #[test]
    fn canvas_update_meta_persists_tags_and_status_and_syncs_tags_table() {
        let env = setup();
        let canvas = create_canvas(&env.conn, "带标签画布").unwrap();
        assert_eq!(canvas.status, "draft");
        assert!(canvas.tags.is_empty());

        let updated = update_canvas_meta(
            &env.conn,
            &canvas.id,
            Some(vec![
                " 架构 ".to_string(),
                "#规划".to_string(),
                "架构".to_string(),
            ]),
            Some("archived".to_string()),
        )
        .unwrap();
        assert_eq!(updated.tags, vec!["架构".to_string(), "规划".to_string()]);
        assert_eq!(updated.status, "archived");

        // 重命名保留 tags 与 status
        let renamed = rename_canvas(&env.conn, &canvas.id, "架构总览").unwrap();
        assert_eq!(renamed.tags, updated.tags);
        assert_eq!(renamed.status, "archived");

        // 公用 tags 表应同步写入标签
        let all = list_canvases(&env.conn).unwrap();
        let found = all.into_iter().find(|c| c.id == canvas.id).unwrap();
        assert_eq!(found.tags, vec!["架构".to_string(), "规划".to_string()]);
        assert_eq!(found.status, "archived");

        let tag_count: i64 = env
            .conn
            .query_row(
                "SELECT COUNT(*) FROM tags WHERE name IN ('架构', '规划')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tag_count, 2);

        // 非法状态拒绝
        let err = update_canvas_meta(&env.conn, &canvas.id, None, Some("deleted".to_string()))
            .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    // 删除画布：项随外键 CASCADE 一并清除（D4）
    #[test]
    fn delete_canvas_cascades_items() {
        let mut env = setup();
        let cid = create_canvas(&env.conn, "临时").unwrap().id;
        let note = create_card(&mut env, "临时画布上的卡片", "", &[]);
        create_note_item(&env, &cid, &note);
        create_group(&env, &cid, Some("临时组"));
        assert_eq!(get_items(&env.conn, &cid, &env.notes_dir).unwrap().len(), 2);

        delete_canvas(&env.conn, &cid).unwrap();

        // 画布与其全部项一并消失，默认画布不受影响
        assert_eq!(list_canvases(&env.conn).unwrap().len(), 1);
        let total: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM canvas_items", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 0);
        assert!(get_items(&env.conn, &cid, &env.notes_dir)
            .unwrap()
            .is_empty());
    }

    // resolve_canvas_id：缺省 = 第一张画布（D6 过渡语义），显式 id 必须存在
    #[test]
    fn resolve_canvas_id_defaults_to_first_and_validates_explicit() {
        let env = setup();
        let default_id = list_canvases(&env.conn).unwrap()[0].id.clone();
        let later = create_canvas(&env.conn, "第二画布").unwrap();

        // 缺省 / 空白 → created_at 最早的默认画布
        assert_eq!(resolve_canvas_id(&env.conn, None).unwrap(), default_id);
        assert_eq!(
            resolve_canvas_id(&env.conn, Some("   ")).unwrap(),
            default_id
        );
        // 显式存在的 id 原样返回
        assert_eq!(
            resolve_canvas_id(&env.conn, Some(&later.id)).unwrap(),
            later.id
        );
        // 显式不存在的 id → InvalidInput
        let err = resolve_canvas_id(&env.conn, Some("ghost")).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("画布不存在")));
    }

    // 唯一索引按画布分桶（D5）：同笔记可分别进两张画布；命令按画布过滤
    #[test]
    fn same_note_can_live_on_two_canvases_and_commands_filter_by_canvas() {
        let mut env = setup();
        let cid_a = first_canvas(&env);
        let cid_b = create_canvas(&env.conn, "第二画布").unwrap().id;
        let note = create_card(&mut env, "共享卡片", "正文", &[]);

        let item_a = create_note_item(&env, &cid_a, &note);
        let item_b = create_note_item(&env, &cid_b, &note);
        assert_ne!(item_a.id, item_b.id);

        // 同画布重复 → 已在该画布上；另一画布不受影响
        let dup = create_item(
            &env.conn,
            &cid_a,
            &env.notes_dir,
            CreateItemInput {
                item_type: CanvasItemType::Note,
                note_id: Some(note.summary.id.clone()),
                title: None,
                color: None,
                x: 0.0,
                y: 0.0,
                width: None,
                height: None,
                z: None,
            },
        )
        .unwrap_err();
        assert!(matches!(dup, AppError::InvalidInput(msg) if msg.contains("已在画布上")));

        // get_items 只返回各自画布的项
        let a = get_items(&env.conn, &cid_a, &env.notes_dir).unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].id, item_a.id);
        let b = get_items(&env.conn, &cid_b, &env.notes_dir).unwrap();
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].id, item_b.id);

        // delete_items 跨画布 id 静默跳过（D6 过滤语义）
        let result = delete_items(
            &mut env.conn,
            &cid_a,
            &[item_a.id.clone(), item_b.id.clone()],
        )
        .unwrap();
        assert_eq!(result.deleted, 1);
        assert_eq!(
            get_items(&env.conn, &cid_a, &env.notes_dir).unwrap().len(),
            0
        );
        assert_eq!(
            get_items(&env.conn, &cid_b, &env.notes_dir).unwrap().len(),
            1
        );
    }

    // 跨画布 patch 拒绝（D6）：目标项 / 成员组不属于当前画布 → InvalidInput
    #[test]
    fn upsert_rejects_patches_from_another_canvas() {
        let mut env = setup();
        let cid_a = first_canvas(&env);
        let cid_b = create_canvas(&env.conn, "第二画布").unwrap().id;
        let note = create_card(&mut env, "A画布卡片", "", &[]);
        let item_a = create_note_item(&env, &cid_a, &note);
        let group_b = create_group(&env, &cid_b, Some("B画布组"));

        // patch 目标属于另一画布 → InvalidInput，且无任何写入
        let err = upsert_items(
            &mut env.conn,
            &cid_b,
            &[UpsertItemPatch {
                x: Some(9.0),
                ..geometry_patch(&item_a.id)
            }],
            &env.notes_dir,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("画布项不属于该画布")));

        // 成员组属于另一画布 → InvalidInput
        let err = upsert_items(
            &mut env.conn,
            &cid_a,
            &[UpsertItemPatch {
                parent_group_id: Some(Some(group_b.id.clone())),
                ..geometry_patch(&item_a.id)
            }],
            &env.notes_dir,
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("成员组不属于该画布")));

        // 校验失败不产生任何写入
        let unchanged: f64 = env
            .conn
            .query_row(
                "SELECT x FROM canvas_items WHERE id = ?1",
                params![item_a.id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(unchanged, 0.0);
    }

    // -----------------------------------------------------------------------
    // 白板手绘笔画（迁移 v8 canvas_strokes，design.md §3/§4）
    // -----------------------------------------------------------------------

    /// 全 None 的空补丁（只带 id，用于逐字段覆盖）。
    fn empty_stroke_patch(id: &str) -> StrokePatch {
        StrokePatch {
            id: id.to_string(),
            kind: None,
            color: None,
            width: None,
            text: None,
            points: None,
            x: None,
            y: None,
            w: None,
            h: None,
            z: None,
        }
    }

    /// path 型新笔画补丁（三点折线 + 前端结算的包围盒）。
    fn path_stroke_patch(points: &[[f64; 2]], z: f64) -> StrokePatch {
        StrokePatch {
            kind: Some(CanvasStrokeKind::Path),
            color: Some("#111827".to_string()),
            width: Some(3.0),
            text: None,
            points: Some(Some(points.to_vec())),
            x: Some(points[0][0]),
            y: Some(points[0][1]),
            w: Some(120.0),
            h: Some(80.0),
            z: Some(z),
            ..empty_stroke_patch(&uuid::Uuid::new_v4().to_string())
        }
    }

    /// text 型新笔画补丁。
    fn text_stroke_patch(text: &str, z: f64) -> StrokePatch {
        StrokePatch {
            kind: Some(CanvasStrokeKind::Text),
            color: Some("#0f766e".to_string()),
            width: Some(16.0),
            text: Some(Some(text.to_string())),
            points: None,
            x: Some(1.0),
            y: Some(2.0),
            w: Some(100.0),
            h: Some(24.0),
            z: Some(z),
            ..empty_stroke_patch(&uuid::Uuid::new_v4().to_string())
        }
    }

    /// 换补丁 id（其余字段沿用），用于构造「id 指定」的补丁。
    fn patch_with_id(patch: StrokePatch, id: &str) -> StrokePatch {
        StrokePatch {
            id: id.to_string(),
            ..patch
        }
    }

    // CRUD 正常路径：空画布容错、批量插入全量返回、z 升序、字段往返
    #[test]
    fn strokes_crud_roundtrip_batch_save_and_z_order() {
        let mut env = setup();
        let cid = first_canvas(&env);

        // 空画布 / 空批次：全量返回空列表，安全
        assert!(get_strokes(&env.conn, &cid).unwrap().is_empty());
        let after = save_strokes(&mut env.conn, &cid, &[]).unwrap();
        assert!(after.is_empty());

        // 一批插入 path + text 两笔，z 乱序给出
        let pts = [[10.0, 20.0], [30.5, -4.25], [50.0, 60.0]];
        let path_patch = path_stroke_patch(&pts, 5.0);
        let text_patch = text_stroke_patch("白板文字", 1.0);
        let after = save_strokes(&mut env.conn, &cid, &[path_patch, text_patch]).unwrap();

        // 返回保存后全量，按 z 升序
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].kind, CanvasStrokeKind::Text);
        assert_eq!(after[0].z, 1.0);
        assert_eq!(after[1].kind, CanvasStrokeKind::Path);
        assert_eq!(after[1].z, 5.0);

        // path 字段往返：点列 / 颜色 / 宽度 / 包围盒 / 归属画布
        let path = &after[1];
        assert_eq!(path.points.as_deref(), Some(&pts[..]));
        assert_eq!(path.text, None);
        assert_eq!(path.color, "#111827");
        assert_eq!(path.width, 3.0);
        assert_eq!(path.x, 10.0);
        assert_eq!(path.y, 20.0);
        assert_eq!(path.w, 120.0);
        assert_eq!(path.h, 80.0);
        assert_eq!(path.canvas_id, cid);

        // text 字段往返：内容 / 字号，points 为 None
        let text = &after[0];
        assert_eq!(text.text.as_deref(), Some("白板文字"));
        assert_eq!(text.points, None);
        assert_eq!(text.width, 16.0);
        assert_eq!(text.color, "#0f766e");

        // get_strokes 与 save 返回一致（独立读取路径）
        let reread = get_strokes(&env.conn, &cid).unwrap();
        assert_eq!(reread.len(), 2);
        assert_eq!(reread[0].id, after[0].id);
        assert_eq!(reread[1].points.as_deref(), Some(&pts[..]));
    }

    // 合并更新严格三态：缺省 = 不变、有值 = 设值、null = 清空（仅合法组合）
    #[test]
    fn save_strokes_tristate_merge_semantics() {
        let mut env = setup();
        let cid = first_canvas(&env);
        let pts = [[0.0, 0.0], [10.0, 10.0]];
        let created = save_strokes(&mut env.conn, &cid, &[path_stroke_patch(&pts, 2.0)]).unwrap();
        let sid = created[0].id.clone();

        // 缺省字段全部不变：只改 z
        let after = save_strokes(
            &mut env.conn,
            &cid,
            &[StrokePatch {
                z: Some(9.0),
                ..empty_stroke_patch(&sid)
            }],
        )
        .unwrap();
        let s = &after[0];
        assert_eq!(s.z, 9.0);
        assert_eq!(s.points.as_deref(), Some(&pts[..]));
        assert_eq!(s.color, "#111827");
        assert_eq!(s.width, 3.0);
        assert_eq!(s.x, 0.0);

        // 有值 = 设值：改色 / 改宽 / 改点列 / 改包围盒，其余不变
        let new_pts = [[5.0, 5.0], [6.0, 7.0], [8.0, 9.0]];
        let after = save_strokes(
            &mut env.conn,
            &cid,
            &[StrokePatch {
                color: Some("#dc2626".to_string()),
                width: Some(5.5),
                points: Some(Some(new_pts.to_vec())),
                x: Some(5.0),
                y: Some(5.0),
                w: Some(3.0),
                h: Some(4.0),
                ..empty_stroke_patch(&sid)
            }],
        )
        .unwrap();
        let s = &after[0];
        assert_eq!(s.color, "#dc2626");
        assert_eq!(s.width, 5.5);
        assert_eq!(s.points.as_deref(), Some(&new_pts[..]));
        assert_eq!((s.x, s.y, s.w, s.h), (5.0, 5.0, 3.0, 4.0));
        assert_eq!(s.z, 9.0); // 未提及，保持上一轮的值
        assert_eq!(s.kind, CanvasStrokeKind::Path);

        // JSON null = 显式置空：path 的 text 本就为 NULL → 合法无变化
        let after = save_strokes(
            &mut env.conn,
            &cid,
            &[
                serde_json::from_str::<StrokePatch>(&format!(r#"{{"id":"{sid}","text":null}}"#))
                    .unwrap(),
            ],
        )
        .unwrap();
        let s = &after[0];
        assert_eq!(s.text, None);
        assert_eq!(s.points.as_deref(), Some(&new_pts[..]));

        // text 型笔画：text 改值生效；points null 置空对 text 型合法（本就无点列）
        let created = save_strokes(&mut env.conn, &cid, &[text_stroke_patch("旧字", 3.0)]).unwrap();
        let tid = created
            .iter()
            .find(|s| s.kind == CanvasStrokeKind::Text)
            .unwrap()
            .id
            .clone();
        let after = save_strokes(
            &mut env.conn,
            &cid,
            &[StrokePatch {
                text: Some(Some("新字".to_string())),
                ..empty_stroke_patch(&tid)
            }],
        )
        .unwrap();
        let t = after.iter().find(|s| s.id == tid).unwrap();
        assert_eq!(t.text.as_deref(), Some("新字"));
        assert_eq!(t.points, None);
        assert_eq!(t.kind, CanvasStrokeKind::Text);

        // points null 置空对 text 型合法（无点列可清），text 内容不受影响
        let after = save_strokes(
            &mut env.conn,
            &cid,
            &[
                serde_json::from_str::<StrokePatch>(&format!(r#"{{"id":"{tid}","points":null}}"#))
                    .unwrap(),
            ],
        )
        .unwrap();
        let t = after.iter().find(|s| s.id == tid).unwrap();
        assert_eq!(t.text.as_deref(), Some("新字"));
        assert_eq!(t.points, None);
    }

    // kind 与数据错配 / 非法输入 → InvalidInput，且预校验整体拒绝（零写入）
    #[test]
    fn save_strokes_rejects_kind_data_mismatch_and_invalid_without_write() {
        let mut env = setup();
        let cid = first_canvas(&env);

        // 新行 kind=path 无 points → InvalidInput
        let err = save_strokes(
            &mut env.conn,
            &cid,
            &[StrokePatch {
                points: None,
                ..path_stroke_patch(&[[0.0, 0.0]], 0.0)
            }],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("非空点列")));

        // 新行 kind=path 空点列 → InvalidInput
        let err = save_strokes(
            &mut env.conn,
            &cid,
            &[StrokePatch {
                points: Some(Some(Vec::new())),
                ..path_stroke_patch(&[[0.0, 0.0]], 0.0)
            }],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("非空点列")));

        // 新行 kind=text 无 text → InvalidInput
        let err = save_strokes(
            &mut env.conn,
            &cid,
            &[StrokePatch {
                text: None,
                ..text_stroke_patch("占位", 0.0)
            }],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("非空内容")));

        // 新行 kind=text 空白文本 → InvalidInput
        let err = save_strokes(&mut env.conn, &cid, &[text_stroke_patch("   ", 0.0)]).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("非空内容")));

        // 新行缺 kind → InvalidInput
        let err = save_strokes(&mut env.conn, &cid, &[empty_stroke_patch("no-kind")]).unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("必须提供 kind")));

        // 非法 kind 字面量在反序列化层即被拒绝
        assert!(serde_json::from_str::<StrokePatch>(r#"{"id":"x","kind":"line"}"#).is_err());

        // 更新路径错配：把 path 的点列清空（kind 未变仍为 path）→ InvalidInput
        let created = save_strokes(
            &mut env.conn,
            &cid,
            &[path_stroke_patch(&[[1.0, 2.0]], 1.0)],
        )
        .unwrap();
        let sid = created
            .iter()
            .find(|s| s.kind == CanvasStrokeKind::Path)
            .unwrap()
            .id
            .clone();
        let err = save_strokes(
            &mut env.conn,
            &cid,
            &[
                serde_json::from_str::<StrokePatch>(&format!(r#"{{"id":"{sid}","points":null}}"#))
                    .unwrap(),
            ],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("非空点列")));

        // 更新路径错配：把 text 的内容清空 → InvalidInput
        let created = save_strokes(&mut env.conn, &cid, &[text_stroke_patch("字", 1.0)]).unwrap();
        let tid = created
            .iter()
            .find(|s| s.kind == CanvasStrokeKind::Text)
            .unwrap()
            .id
            .clone();
        let err = save_strokes(
            &mut env.conn,
            &cid,
            &[
                serde_json::from_str::<StrokePatch>(&format!(r#"{{"id":"{tid}","text":null}}"#))
                    .unwrap(),
            ],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("非空内容")));

        // 空白颜色 → InvalidInput
        let err = save_strokes(
            &mut env.conn,
            &cid,
            &[StrokePatch {
                color: Some("   ".to_string()),
                ..empty_stroke_patch(&sid)
            }],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("颜色不能为空白")));

        // 合法 + 非法混批：预校验整体拒绝，合法的也不写入
        let err = save_strokes(
            &mut env.conn,
            &cid,
            &[
                path_stroke_patch(&[[7.0, 7.0]], 2.0),
                StrokePatch {
                    points: None,
                    ..path_stroke_patch(&[[0.0, 0.0]], 3.0)
                },
            ],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
        let total: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM canvas_strokes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 2); // 仅此前两次成功创建的行，混批零写入
    }

    // 跨画布防御：补丁目标 / 新 id 撞他画布行 → InvalidInput 且不产生静默移动
    #[test]
    fn save_strokes_rejects_cross_canvas_patches() {
        let mut env = setup();
        let cid_a = first_canvas(&env);
        let cid_b = create_canvas(&env.conn, "第二画布").unwrap().id;

        let created = save_strokes(
            &mut env.conn,
            &cid_a,
            &[path_stroke_patch(&[[1.0, 1.0]], 1.0)],
        )
        .unwrap();
        let sid_a = created[0].id.clone();
        let created_b = save_strokes(
            &mut env.conn,
            &cid_b,
            &[text_stroke_patch("B画布的字", 1.0)],
        )
        .unwrap();
        let sid_b = created_b[0].id.clone();

        // 对 B 提交 A 的笔画补丁 → InvalidInput，A 中的笔画不变
        let err = save_strokes(
            &mut env.conn,
            &cid_b,
            &[StrokePatch {
                x: Some(99.0),
                ..empty_stroke_patch(&sid_a)
            }],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("笔画不属于该画布")));
        let still: f64 = env
            .conn
            .query_row(
                "SELECT x FROM canvas_strokes WHERE id = ?1",
                params![sid_a],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(still, 1.0);

        // 对 A 提交 id 已存在于 B 的「新」笔画 → 同样拒绝（不静默挪到 A）
        let err = save_strokes(
            &mut env.conn,
            &cid_a,
            &[patch_with_id(text_stroke_patch("想挪去A", 2.0), &sid_b)],
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(msg) if msg.contains("笔画不属于该画布")));

        // 两画布各自的笔画原样保留
        assert_eq!(get_strokes(&env.conn, &cid_a).unwrap().len(), 1);
        assert_eq!(get_strokes(&env.conn, &cid_b).unwrap().len(), 1);
    }

    // 删除：跨画布 id 静默跳过、返回实际删除数、空 ids 幂等
    #[test]
    fn delete_strokes_skips_cross_canvas_and_counts() {
        let mut env = setup();
        let cid_a = first_canvas(&env);
        let cid_b = create_canvas(&env.conn, "第二画布").unwrap().id;

        let created = save_strokes(
            &mut env.conn,
            &cid_a,
            &[
                path_stroke_patch(&[[0.0, 0.0]], 1.0),
                text_stroke_patch("留", 2.0),
            ],
        )
        .unwrap();
        let sid_del = created[0].id.clone();
        let created_b = save_strokes(
            &mut env.conn,
            &cid_b,
            &[path_stroke_patch(&[[9.0, 9.0]], 1.0)],
        )
        .unwrap();
        let sid_b = created_b[0].id.clone();

        // 按画布 A 删 [A的一笔, B的一笔, 幽灵id] → 仅 A 的一笔生效
        let result = delete_strokes(
            &mut env.conn,
            &cid_a,
            &[sid_del.clone(), sid_b.clone(), "ghost".to_string()],
        )
        .unwrap();
        assert_eq!(result.deleted, 1);

        let left_a = get_strokes(&env.conn, &cid_a).unwrap();
        assert_eq!(left_a.len(), 1);
        assert_eq!(left_a[0].text.as_deref(), Some("留"));
        assert_eq!(get_strokes(&env.conn, &cid_b).unwrap().len(), 1);

        // 空 ids / 重复删除幂等
        assert_eq!(
            delete_strokes(&mut env.conn, &cid_a, &[]).unwrap().deleted,
            0
        );
        let again = delete_strokes(&mut env.conn, &cid_a, &[sid_del]).unwrap();
        assert_eq!(again.deleted, 0);
    }

    // 删除画布：笔画随外键 CASCADE 一并清空（与 canvas_items 同语义）
    #[test]
    fn delete_canvas_cascades_strokes() {
        let mut env = setup();
        let cid = create_canvas(&env.conn, "临时").unwrap().id;
        save_strokes(
            &mut env.conn,
            &cid,
            &[
                path_stroke_patch(&[[1.0, 1.0]], 1.0),
                text_stroke_patch("临时字", 2.0),
            ],
        )
        .unwrap();
        let default_id = first_canvas(&env);
        save_strokes(
            &mut env.conn,
            &default_id,
            &[text_stroke_patch("默认画布的字", 0.0)],
        )
        .unwrap();

        delete_canvas(&env.conn, &cid).unwrap();

        let total: i64 = env
            .conn
            .query_row("SELECT COUNT(*) FROM canvas_strokes", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 1);
        let left = get_strokes(&env.conn, &default_id).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].text.as_deref(), Some("默认画布的字"));
        assert!(get_strokes(&env.conn, &cid).unwrap().is_empty());
    }

    // serde 契约：CanvasStroke camelCase 键名 + StrokePatch 三态解析
    #[test]
    fn strokes_serializes_camel_case_and_patch_tristate() {
        let stroke = CanvasStroke {
            id: "s1".to_string(),
            canvas_id: "c1".to_string(),
            kind: CanvasStrokeKind::Path,
            color: "#111827".to_string(),
            width: 3.0,
            text: None,
            points: Some(vec![[1.5, 2.0], [3.0, -4.0]]),
            x: 1.5,
            y: -4.0,
            w: 1.5,
            h: 6.0,
            z: 0.0,
        };
        let json = serde_json::to_value(&stroke).unwrap();
        assert_eq!(json["canvasId"], "c1");
        assert_eq!(json["kind"], "path");
        assert_eq!(json["color"], "#111827");
        assert_eq!(json["width"], 3.0);
        assert_eq!(json["text"], serde_json::Value::Null);
        assert_eq!(json["points"], serde_json::json!([[1.5, 2.0], [3.0, -4.0]]));
        assert_eq!(json["x"], 1.5);
        assert_eq!(json["w"], 1.5);
        assert_eq!(json["z"], 0.0);

        // 三态解析：缺省 = None、null = Some(None)、有值 = Some(Some(v))
        let absent: StrokePatch = serde_json::from_str(r#"{"id":"s1"}"#).unwrap();
        assert_eq!(absent.text, None);
        assert_eq!(absent.points, None);
        let clearing: StrokePatch =
            serde_json::from_str(r#"{"id":"s1","text":null,"points":null}"#).unwrap();
        assert_eq!(clearing.text, Some(None));
        assert_eq!(clearing.points, Some(None));
        let setting: StrokePatch =
            serde_json::from_str(r#"{"id":"s1","points":[[1,2],[3.5,4]],"text":"你好"}"#).unwrap();
        assert_eq!(setting.points, Some(Some(vec![[1.0, 2.0], [3.5, 4.0]])));
        assert_eq!(setting.text, Some(Some("你好".to_string())));

        // kind 字面量：path / text 合法，其余拒绝
        let kinded: StrokePatch = serde_json::from_str(r#"{"id":"s1","kind":"text"}"#).unwrap();
        assert_eq!(kinded.kind, Some(CanvasStrokeKind::Text));
        assert!(serde_json::from_str::<StrokePatch>(r#"{"id":"s1","kind":"line"}"#).is_err());
    }
}
