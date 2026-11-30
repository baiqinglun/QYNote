//! 数据库初始 schema（迁移 v1），与 design.md §3 一一对应。
//!
//! 每个迁移脚本自带 BEGIN/COMMIT 并登记 schema_version，
//! 保证「建表」与「版本记录」原子生效。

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
