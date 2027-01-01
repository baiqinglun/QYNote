//! 数据库初始 schema（迁移 v1），与 design.md §3 一一对应。
//!
//! 每个迁移脚本自带 BEGIN/COMMIT 并登记 schema_version，
//! 保证「建表」与「版本记录」原子生效。

/// 快照始终归属活动笔记或单次删除，避免同 UUID 后续同步回来时串用历史。
pub const SCHEMA_V17: &str = r#"
BEGIN;
CREATE TABLE note_trash (
  id TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  archive_json TEXT NOT NULL
);
CREATE INDEX idx_note_trash_deleted_at ON note_trash(deleted_at);
CREATE TABLE note_snapshots (
  note_id TEXT REFERENCES notes(id) ON DELETE CASCADE,
  trash_id TEXT REFERENCES note_trash(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  CHECK ((note_id IS NULL) <> (trash_id IS NULL)),
  UNIQUE(note_id, version),
  UNIQUE(trash_id, version)
);
INSERT INTO schema_version (version) VALUES (17);
COMMIT;
"#;

/// 本机文件链接；路径仅保存在本地数据库，不参与资料文件同步。
pub const SCHEMA_V13: &str = r#"
BEGIN;
ALTER TABLE resources ADD COLUMN source_path TEXT;
INSERT INTO schema_version (version) VALUES (13);
COMMIT;
"#;

/// 数据库迁移 v14：为 `resources` 表补充网页资源地址列 `url`。
///
/// 网页资源（category='web'）为纯 DB 条目：无盘上实体文件，`stored_name` 用合成值
/// `web-<uuid>`（永不含 `.`，与真实 `<uuid>.<ext>` 无碰撞），文件型资料 `url` 恒为空串。
pub const SCHEMA_V14: &str = r#"
BEGIN;
ALTER TABLE resources ADD COLUMN url TEXT NOT NULL DEFAULT '';
INSERT INTO schema_version (version) VALUES (14);
COMMIT;
"#;

/// 数据库迁移 v15：资料分类调整（design §10）——移除独立 `code` 分类（并入 other），
/// 原 `media` 按扩展名拆分为 `audio`/`video`，无法识别扩展/MIME 的回退 other。
pub const SCHEMA_V15: &str = r#"
BEGIN;
UPDATE resources SET category='other' WHERE category='code';
UPDATE resources SET category=CASE
  WHEN lower(extension) IN ('mp3','wav','flac','ogg','m4a','aac','wma','opus') THEN 'audio'
  WHEN lower(extension) IN ('mp4','mkv','avi','mov','webm','wmv','flv','m4v') THEN 'video'
  WHEN lower(mime_type) LIKE 'audio/%' THEN 'audio'
  WHEN lower(mime_type) LIKE 'video/%' THEN 'video'
  ELSE 'other' END
WHERE category='media';
INSERT INTO schema_version (version) VALUES (15);
COMMIT;
"#;

/// 数据库迁移 v16：管道定时任务（任务 prd/design §1；一次迁移建两表 + 两列，增量升级，v15 旧库无损）。
///
/// - `trigger_schedules`：调度配置（设备本地配置类数据，不同步，同 pipelines 先例）。
///   `trigger_kind` CHECK 约束 `daily|weekly`；`time_of_day` 为本地时区 `HH:MM`
///   （格式校验在 store 层，正则 + 真实时刻）；`weekday` 仅 weekly 有值
///   （0=周一 … 6=周日，daily 必须 NULL，约束由 store 层校验）；
///   `day_offset` 仅 daily 语义（目标日 = 触发日 + offset 天）；`last_slot` 为
///   最后一次已处置（触发或跳过）的槽位 `'YYYY-MM-DDTHH:MM'` 本地，槽位一次性消费；
/// - `trigger_runs`：触发历史。`schedule_id` **故意不加外键**——调度删除后历史仍列
///   （同 pipeline_runs 先例），`schedule_name` 快照保证可读；`outcome` CHECK 约束
///   `fired|catch_up|skipped|failed`；`run_id` 关联 pipeline_runs.id（fired/catch_up
///   且成功启动时写入，无外键，运行记录删除后触发历史仍列）；
/// - `pipeline_runs` 补两列：`source` 区分触发来源（manual|zotero|scheduled，默认
///   manual），`schedule_id` 反向关联调度（定时触发时写入，无外键）。
pub const SCHEMA_V16: &str = r#"
BEGIN;
CREATE TABLE trigger_schedules (
  id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL,
  name TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('daily','weekly')),
  time_of_day TEXT NOT NULL,
  weekday INTEGER,
  day_offset INTEGER NOT NULL DEFAULT -1,
  catch_up INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_slot TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_trigger_schedules_enabled ON trigger_schedules(enabled);

CREATE TABLE trigger_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  schedule_name TEXT NOT NULL,
  pipeline_id TEXT NOT NULL,
  planned_slot TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('fired','catch_up','skipped','failed')),
  detail TEXT NOT NULL DEFAULT '',
  run_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_trigger_runs_created_at ON trigger_runs(created_at DESC);
CREATE INDEX idx_trigger_runs_schedule ON trigger_runs(schedule_id, created_at DESC);

ALTER TABLE pipeline_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE pipeline_runs ADD COLUMN schedule_id TEXT;
INSERT INTO schema_version (version) VALUES (16);
COMMIT;
"#;

pub const SCHEMA_V1: &str = r#"
BEGIN;
CREATE TABLE notes (
  id TEXT PRIMARY KEY,                -- UUID
  kind TEXT NOT NULL CHECK (kind IN ('card','long')),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  save_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,           -- UTC ISO-8601
  updated_at TEXT NOT NULL
);
CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE note_tags (
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (note_id, tag_id)
);
CREATE TABLE properties (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('text','number','date','select','boolean')),
  options TEXT                        -- select 候选项 JSON 数组；其余为 NULL
);
CREATE TABLE note_property_values (
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  property_id INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  value_text TEXT, value_number REAL, value_date TEXT, value_bool INTEGER,
  PRIMARY KEY (note_id, property_id)
);
CREATE TABLE note_links (
  source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  PRIMARY KEY (source_id, target_id)
);  -- target 无 FK：目标删除后链接保留（里程碑2 展示失效链接）
CREATE TABLE saved_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  filter_json TEXT NOT NULL,
  sort_json TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE pending_file_operations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL,      -- 旧 save_version，恢复补提交时 +1
  new_file_hash TEXT NOT NULL,            -- 新正文 sha256 hex
  previous_file_hash TEXT NOT NULL,       -- 旧正文 sha256 hex
  pending_metadata_json TEXT NOT NULL,    -- SaveCommit JSON
  created_at TEXT NOT NULL
);
INSERT INTO schema_version (version) VALUES (1);
COMMIT;
"#;

/// 数据库迁移 v2：新增本地资料库 `resources` 表与索引。
pub const SCHEMA_V2: &str = r#"
BEGIN;
CREATE TABLE resources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  extension TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_resources_updated_at ON resources(updated_at DESC);
CREATE INDEX idx_resources_category ON resources(category);
INSERT INTO schema_version (version) VALUES (2);
COMMIT;
"#;

/// 数据库迁移 v3：新增每条笔记的版本修改说明表 `note_revisions`。
pub const SCHEMA_V3: &str = r#"
BEGIN;
CREATE TABLE note_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  summary TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  title_snapshot TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(note_id, version)
);
CREATE INDEX idx_note_revisions_note_version ON note_revisions(note_id, version DESC);
INSERT INTO schema_version (version) VALUES (3);
COMMIT;
"#;

/// 数据库迁移 v5：新增应用级键值设置表 `app_settings`（AI 配置等）。
pub const SCHEMA_V5: &str = r#"
BEGIN;
CREATE TABLE app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO schema_version (version) VALUES (5);
COMMIT;
"#;

/// 数据库迁移 v4：扩展 `notes.kind` 约束以支持同级 `table`（表格）类型。
pub const SCHEMA_V4: &str = r#"
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE notes_new (
  id TEXT PRIMARY KEY,                -- UUID
  kind TEXT NOT NULL CHECK (kind IN ('card','long','table')),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  save_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,           -- UTC ISO-8601
  updated_at TEXT NOT NULL
);
INSERT INTO notes_new (id, kind, title, status, save_version, created_at, updated_at)
  SELECT id, kind, title, status, save_version, created_at, updated_at FROM notes;
DROP TABLE notes;
ALTER TABLE notes_new RENAME TO notes;
INSERT INTO schema_version (version) VALUES (4);
COMMIT;
PRAGMA foreign_keys = ON;
"#;

/// 数据库迁移 v6：无限画布 `canvas_items` 表（design.md §3）。
///
/// - `note_id ON DELETE SET NULL` + service 层删除前快照 `stale_title` → 失效标记（R2）；
/// - `parent_group_id` 单层成员关系（组自身必须为 NULL → 组不可嵌套，D3）；
/// - 部分唯一索引只约束 note 型行，天然允许组行 `note_id` 为 NULL。
pub const SCHEMA_V6: &str = r#"
BEGIN;
CREATE TABLE canvas_items (
  id TEXT PRIMARY KEY,                      -- UUID
  canvas_id INTEGER NOT NULL DEFAULT 0,     -- 预留多画布（D2），MVP 恒 0
  item_type TEXT NOT NULL CHECK (item_type IN ('note','group')),
  note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
  stale_title TEXT,                         -- 笔记删除后的失效显示名（note_id 置 NULL 前快照）
  parent_group_id TEXT REFERENCES canvas_items(id) ON DELETE SET NULL,
                                            -- 仅 note 型可指向 group；group 必须为 NULL → 组不可嵌套
  title TEXT NOT NULL DEFAULT '',           -- 组标题（note 型冗余存当前标题，展示以 notes 表为准）
  x REAL NOT NULL DEFAULT 0,
  y REAL NOT NULL DEFAULT 0,
  width REAL NOT NULL DEFAULT 280,
  height REAL NOT NULL DEFAULT 160,
  z REAL NOT NULL DEFAULT 0,                -- 叠放序，拖动置顶
  color TEXT,                               -- 组颜色（主题色板 key），note 型 NULL
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_canvas_note_unique ON canvas_items(canvas_id, note_id)
  WHERE note_id IS NOT NULL;                -- 同一笔记在一张画布上只放一份
CREATE INDEX idx_canvas_parent ON canvas_items(parent_group_id);
INSERT INTO schema_version (version) VALUES (6);
COMMIT;
"#;

/// 默认画布 id（迁移 v7 插入的「画布」行，与 SCHEMA_V7 内的字面量保持一致；
/// 固定值保证迁移与测试的确定性引用，服务层一律经 `resolve_canvas_id` 动态解析）。
/// 当前仅测试断言引用（脚本内为字面量，一致性由迁移专测守卫）。
#[allow(dead_code)]
pub const DEFAULT_CANVAS_ID: &str = "00000000-0000-4000-8000-000000000001";

/// 数据库迁移 v7：画布升级为实体（多画布，PRD D1/D2）。
///
/// - 新建 `canvases` 表（id TEXT PK(uuid) / name UNIQUE / created_at / updated_at），
///   并插入默认画布「画布」（`DEFAULT_CANVAS_ID`）；
/// - `canvas_items` 按 SQLite 官方重建流程升级（与 v4 notes 重建同法）：
///   `canvas_id` INTEGER（恒 0）→ TEXT 且 `REFERENCES canvases(id) ON DELETE CASCADE`
///   （删除画布级联清空其全部项，D4）；存量行全部归入默认画布，数据零丢失；
/// - 唯一索引 `(canvas_id, note_id)` 随表重建，语义按画布分桶：
///   同一笔记可分别进入不同画布各一份（D5 维持此语义）。
///
/// 默认画布时间戳用 strftime 拼「UTC 微秒 + Z 后缀」，与 `now_rfc3339()`
/// （chrono `to_rfc3339_opts(Micros, true)`）逐字符同格式，保证 `list_canvases`
/// 按 created_at 字典序 = 时间序时默认画布恒排第一。
pub const SCHEMA_V7: &str = r#"
PRAGMA foreign_keys = OFF;
BEGIN;
CREATE TABLE canvases (
  id TEXT PRIMARY KEY,                -- UUID
  name TEXT NOT NULL UNIQUE,          -- 画布名，库内唯一（重名由 service 追加 -2 后缀）
  created_at TEXT NOT NULL,           -- UTC ISO-8601
  updated_at TEXT NOT NULL
);
INSERT INTO canvases (id, name, created_at, updated_at)
  VALUES ('00000000-0000-4000-8000-000000000001', '画布',
          strftime('%Y-%m-%dT%H:%M:%S','now') || '.000000Z',
          strftime('%Y-%m-%dT%H:%M:%S','now') || '.000000Z');
CREATE TABLE canvas_items_new (
  id TEXT PRIMARY KEY,                      -- UUID
  canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
                                            -- 归属画布；删画布级联清空其全部项
  item_type TEXT NOT NULL CHECK (item_type IN ('note','group')),
  note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
  stale_title TEXT,                         -- 笔记删除后的失效显示名（note_id 置 NULL 前快照）
  parent_group_id TEXT REFERENCES canvas_items(id) ON DELETE SET NULL,
                                            -- 仅 note 型可指向 group；group 必须为 NULL → 组不可嵌套
  title TEXT NOT NULL DEFAULT '',           -- 组标题（note 型冗余存当前标题，展示以 notes 表为准）
  x REAL NOT NULL DEFAULT 0,
  y REAL NOT NULL DEFAULT 0,
  width REAL NOT NULL DEFAULT 280,
  height REAL NOT NULL DEFAULT 160,
  z REAL NOT NULL DEFAULT 0,                -- 叠放序，拖动置顶
  color TEXT,                               -- 组颜色（主题色板 key），note 型 NULL
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO canvas_items_new (id, canvas_id, item_type, note_id, stale_title, parent_group_id, title, x, y, width, height, z, color, created_at, updated_at)
  SELECT id, '00000000-0000-4000-8000-000000000001', item_type, note_id, stale_title, parent_group_id, title, x, y, width, height, z, color, created_at, updated_at
  FROM canvas_items;
DROP TABLE canvas_items;
ALTER TABLE canvas_items_new RENAME TO canvas_items;
CREATE UNIQUE INDEX idx_canvas_note_unique ON canvas_items(canvas_id, note_id)
  WHERE note_id IS NOT NULL;                -- 同一笔记在同一张画布上只放一份（按画布分桶）
CREATE INDEX idx_canvas_parent ON canvas_items(parent_group_id);
INSERT INTO schema_version (version) VALUES (7);
COMMIT;
PRAGMA foreign_keys = ON;
"#;

/// 数据库迁移 v8：白板手绘层 `canvas_strokes` 表（PRD R1 / design.md §3）。
///
/// - 独立于 `canvas_items`（避免污染 note 型重 join，D1）；增量建表，v7 旧库无损；
/// - `canvas_id` 外键 `ON DELETE CASCADE`：删画布级联清空其全部笔画（同 items 的 D4 语义）；
/// - `kind` CHECK 约束 `path|text`；kind 与数据列（points/text）的匹配由
///   `canvas::service::save_strokes` 保存路径校验（path 必带点列、text 必带内容）；
/// - 后端零几何：`points_json` 存前端抽稀后的绝对世界坐标 `[[x,y],…]` JSON，
///   包围盒 (x,y,w,h) 由前端结算透传，本表仅存取。
pub const SCHEMA_V8: &str = r#"
BEGIN;
CREATE TABLE canvas_strokes (
  id TEXT PRIMARY KEY,                      -- UUID（前端生成）
  canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
                                            -- 归属画布；删画布级联清空其全部笔画
  kind TEXT NOT NULL CHECK (kind IN ('path','text')),
  color TEXT NOT NULL DEFAULT '#1f2937',    -- 笔画颜色（CSS 色值）；text 型为文字色
  width REAL NOT NULL DEFAULT 2,            -- path 线宽；text = 字号
  text TEXT,                                -- kind='text' 内容；path 为 NULL
  points_json TEXT,                         -- kind='path' 绝对世界坐标 [[x,y],…] JSON；text 为 NULL
  x REAL NOT NULL DEFAULT 0,                -- 包围盒（世界坐标，前端计算提供）
  y REAL NOT NULL DEFAULT 0,
  w REAL NOT NULL DEFAULT 0,
  h REAL NOT NULL DEFAULT 0,
  z REAL NOT NULL DEFAULT 0,                -- 叠放序（z 升序渲染）
  created_at TEXT NOT NULL,                 -- UTC ISO-8601
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_canvas_strokes_canvas ON canvas_strokes(canvas_id);
INSERT INTO schema_version (version) VALUES (8);
COMMIT;
"#;

/// 数据库迁移 v9：流程管道 `pipelines` 表与运行历史 `pipeline_runs` 表
/// （PRD D8；一次迁移建两表，增量建表，v8 旧库无损）。
///
/// - `pipelines`：管道定义（设备本地配置类数据，不同步，同 saved_views 先例）。
///   `steps_json` 存 `PipelineStep[]` JSON（serde camelCase，tag = "type"）；
///   `name` UNIQUE，重名由 service 层自动追加 `-2` 后缀去重；
/// - `pipeline_runs`：运行历史。`pipeline_id` **故意不加外键**——管道删除后
///   历史记录仍可列（快照名 `pipeline_name` 保证可读）；`status` CHECK 约束
///   `running|done|aborted|failed`；`summary_json` 为每文件结果
///   `[{fileName, ok, noteIds, error}]` 数组。
pub const SCHEMA_V9: &str = r#"
BEGIN;
CREATE TABLE pipelines (
  id TEXT PRIMARY KEY,                -- UUID
  name TEXT NOT NULL UNIQUE,          -- 管道名（重名由 service 层追加 -2 后缀去重）
  steps_json TEXT NOT NULL,           -- PipelineStep[] JSON（camelCase）
  created_at TEXT NOT NULL,           -- UTC ISO-8601
  updated_at TEXT NOT NULL
);
CREATE TABLE pipeline_runs (
  id TEXT PRIMARY KEY,                -- UUID
  pipeline_id TEXT,                   -- 无外键：管道删除后历史仍列
  pipeline_name TEXT NOT NULL,        -- 快照名（管道删除后历史仍可读）
  status TEXT NOT NULL CHECK (status IN ('running','done','aborted','failed')),
  total_files INTEGER NOT NULL DEFAULT 0,
  ok_files INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_pipeline_runs_created_at ON pipeline_runs(created_at DESC);
INSERT INTO schema_version (version) VALUES (9);
COMMIT;
"#;

/// 数据库迁移 v10：为 `canvases` 表补充标签列表 `tags_json` 与状态 `status`
/// （与笔记卡片、长笔记、表格及流程图保持统一的标签/草稿/归档模型）。
pub const SCHEMA_V10: &str = r#"
BEGIN;
ALTER TABLE canvases ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE canvases ADD COLUMN status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','archived'));
INSERT INTO schema_version (version) VALUES (10);
COMMIT;
"#;

/// 数据库迁移 v11：为 `resources` 表补充标签列表 `tags_json`，
/// 并新增笔记引用资料库文件关联表 `note_resource_links`。
///
/// - `source_id` 带外键 `ON DELETE CASCADE`：笔记删除时清理其对资料的引用记录；
/// - `resource_id` 不设外键：资料删除后保留引用关系以在正链面板提示「资料已删除」。
pub const SCHEMA_V11: &str = r#"
BEGIN;
ALTER TABLE resources ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
CREATE TABLE note_resource_links (
  source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  PRIMARY KEY (source_id, resource_id)
);
CREATE INDEX idx_note_resource_links_resource ON note_resource_links(resource_id);
INSERT INTO schema_version (version) VALUES (11);
COMMIT;
"#;

/// 数据库迁移 v12：为 `notes` 表补充自定义属性 JSON 列 `properties_json`。
/// 标签继续保留在 `note_tags` 关系表并在 UI 属性区内置展示；自定义属性
/// （如条目标题/作者/出版物/年份/DOI/网址等）存为结构化数组 `[{ key, type, value }]`。
pub const SCHEMA_V12: &str = r#"
BEGIN;
ALTER TABLE notes ADD COLUMN properties_json TEXT NOT NULL DEFAULT '[]';
INSERT INTO schema_version (version) VALUES (12);
COMMIT;
"#;
