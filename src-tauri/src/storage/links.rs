//! 用 pulldown-cmark 从 Markdown 正文提取库内笔记链接 `./<uuid>.md`。

use std::collections::HashSet;

use pulldown_cmark::{Event, Options, Parser, Tag};

/// 提取正文中的 `./<uuid>.md` 相对链接，去重后返回目标 uuid（小写）。
///
/// 只统计标准 Markdown 内联/引用链接（pulldown-cmark 解析为 `Tag::Link`）；
/// 外部链接与不合法目标一律忽略。
pub fn extract_note_links(content: &str) -> Vec<String> {
    let parser = Parser::new_ext(content, Options::empty());
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    for event in parser {
        if let Event::Start(Tag::Link { dest_url, .. }) = event {
            if let Some(uuid) = parse_internal_target(&dest_url) {
                if seen.insert(uuid.clone()) {
                    targets.push(uuid);
                }
            }
        }
    }
    targets
}

fn push_unique_uuid(raw: &str, seen: &mut HashSet<String>, targets: &mut Vec<String>) {
    let trimmed = raw.trim();
    if is_uuid(trimmed) {
        let lower = trimmed.to_ascii_lowercase();
        if seen.insert(lower.clone()) {
            targets.push(lower);
        }
    }
}

/// 从结构化表格 JSON 正文中提取所有关联笔记 UUID（`relation` 列及内链文本）。
pub fn extract_table_links(content: &str) -> Vec<String> {
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(content) else {
        return Vec::new();
    };
    let mut relation_cols = HashSet::new();
    if let Some(cols) = doc.get("columns").and_then(|v| v.as_array()) {
        for col in cols {
            if col.get("type").and_then(|v| v.as_str()) == Some("relation") {
                if let Some(id) = col.get("id").and_then(|v| v.as_str()) {
                    relation_cols.insert(id.to_string());
                }
            }
        }
    }

    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    let Some(rows) = doc.get("rows").and_then(|v| v.as_array()) else {
        return targets;
    };
    for row in rows {
        let Some(cells) = row.get("cells").and_then(|v| v.as_object()) else {
            continue;
        };
        for (col_id, val) in cells {
            if relation_cols.contains(col_id) {
                match val {
                    serde_json::Value::String(id) => push_unique_uuid(id, &mut seen, &mut targets),
                    serde_json::Value::Array(arr) => {
                        for item in arr {
                            if let Some(id) = item.as_str() {
                                push_unique_uuid(id, &mut seen, &mut targets);
                            }
                        }
                    }
                    _ => {}
                }
            } else if let Some(text) = val.as_str() {
                for uuid in extract_note_links(text) {
                    if seen.insert(uuid.clone()) {
                        targets.push(uuid);
                    }
                }
            }
        }
    }
    targets
}

/// 根据笔记类型统一提取库内笔记引用目标。
pub fn extract_links_by_kind(is_table: bool, content: &str) -> Vec<String> {
    if is_table {
        extract_table_links(content)
    } else {
        extract_note_links(content)
    }
}

/// 解析链接目标：仅接受 `./<uuid>.md`，uuid 为 8-4-4-4-12 十六进制（大小写不敏感），
/// 返回小写 uuid；其余返回 `None`。
fn parse_internal_target(dest_url: &str) -> Option<String> {
    let rest = dest_url.strip_prefix("./")?;
    let uuid = rest.strip_suffix(".md")?;
    if !is_uuid(uuid) {
        return None;
    }
    Some(uuid.to_ascii_lowercase())
}

/// 解析资料库引用目标：`resource://<uuid>`（协议前缀大小写不敏感），
/// 返回小写 uuid；其余返回 `None`。
fn parse_resource_target(dest_url: &str) -> Option<String> {
    let bytes = dest_url.as_bytes();
    if bytes.len() <= 11 || !bytes[..11].eq_ignore_ascii_case(b"resource://") {
        return None;
    }
    let target = &dest_url[11..];
    let uuid = match target.split_once("#page=") {
        Some((id, page)) if page.parse::<u32>().is_ok_and(|n| n > 0) => id,
        _ => target,
    };
    if !is_uuid(uuid) {
        return None;
    }
    Some(uuid.to_ascii_lowercase())
}

/// 解析表格 `relation` 列中的资料引用字符串：`resource:<uuid>`，返回小写 uuid。
fn parse_table_resource_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() <= 9 || !bytes[..9].eq_ignore_ascii_case(b"resource:") {
        return None;
    }
    let uuid = &trimmed[9..];
    if !is_uuid(uuid) {
        return None;
    }
    Some(uuid.to_ascii_lowercase())
}

/// 提取 Markdown 正文中的资料库引用 `resource://<uuid>`（含普通链接与图片嵌入），去重保序。
pub fn extract_resource_links(content: &str) -> Vec<String> {
    let parser = Parser::new_ext(content, Options::empty());
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    for event in parser {
        let dest = match event {
            Event::Start(Tag::Link { dest_url, .. }) => Some(dest_url),
            Event::Start(Tag::Image { dest_url, .. }) => Some(dest_url),
            _ => None,
        };
        if let Some(url) = dest {
            if let Some(uuid) = parse_resource_target(&url) {
                if seen.insert(uuid.clone()) {
                    targets.push(uuid);
                }
            }
        }
    }
    targets
}

/// 从结构化表格 JSON 正文中提取所有资料库引用 UUID（`relation` 列 `"resource:<uuid>"` 及文本内链 `resource://<uuid>`）。
pub fn extract_table_resource_links(content: &str) -> Vec<String> {
    let Ok(doc) = serde_json::from_str::<serde_json::Value>(content) else {
        return Vec::new();
    };
    let mut relation_cols = HashSet::new();
    if let Some(cols) = doc.get("columns").and_then(|v| v.as_array()) {
        for col in cols {
            if col.get("type").and_then(|v| v.as_str()) == Some("relation") {
                if let Some(id) = col.get("id").and_then(|v| v.as_str()) {
                    relation_cols.insert(id.to_string());
                }
            }
        }
    }

    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    let Some(rows) = doc.get("rows").and_then(|v| v.as_array()) else {
        return targets;
    };
    for row in rows {
        let Some(cells) = row.get("cells").and_then(|v| v.as_object()) else {
            continue;
        };
        for (col_id, val) in cells {
            if relation_cols.contains(col_id) {
                match val {
                    serde_json::Value::String(raw) => {
                        if let Some(uuid) = parse_table_resource_value(raw) {
                            if seen.insert(uuid.clone()) {
                                targets.push(uuid);
                            }
                        }
                    }
                    serde_json::Value::Array(arr) => {
                        for item in arr {
                            if let Some(raw) = item.as_str() {
                                if let Some(uuid) = parse_table_resource_value(raw) {
                                    if seen.insert(uuid.clone()) {
                                        targets.push(uuid);
                                    }
                                }
                            }
                        }
                    }
                    _ => {}
                }
            } else if let Some(text) = val.as_str() {
                for uuid in extract_resource_links(text) {
                    if seen.insert(uuid.clone()) {
                        targets.push(uuid);
                    }
                }
            }
        }
    }
    targets
}

/// 根据笔记类型统一提取库内资料引用目标。
pub fn extract_resource_links_by_kind(is_table: bool, content: &str) -> Vec<String> {
    if is_table {
        extract_table_resource_links(content)
    } else {
        extract_resource_links(content)
    }
}

/// 校验 UUID 文本形态：5 段、长度 8-4-4-4-12、全为 ASCII 十六进制字符。
fn is_uuid(value: &str) -> bool {
    const GROUP_LENGTHS: [usize; 5] = [8, 4, 4, 4, 12];
    let mut groups = value.split('-');
    let mut matched = 0;
    for expected_len in GROUP_LENGTHS {
        match groups.next() {
            Some(group) if group.len() == expected_len => {
                if !group.chars().all(|c| c.is_ascii_hexdigit()) {
                    return false;
                }
            }
            _ => return false,
        }
        matched += 1;
    }
    if groups.next().is_some() {
        return false;
    }
    matched == GROUP_LENGTHS.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0f0e0d0c-0b0a-4938-8273-6f6e65000001";
    const B: &str = "0f0e0d0c-0b0a-4938-8273-6f6e65000002";
    const A_UPPER: &str = "0F0E0D0C-0B0A-4938-8273-6F6E65000001";

    #[test]
    fn extracts_deduped_lowercase_internal_links() {
        let md = format!(
            "# 标题\n\n[一](./{A}.md) [大写](./{A_UPPER}.md) [二](./{B}.md) [重复一](./{A}.md)\n"
        );
        let links = extract_note_links(&md);
        assert_eq!(links, vec![A.to_string(), B.to_string()]);
    }

    #[test]
    fn ignores_external_and_malformed_targets() {
        let md = format!(
            "# t\n\n[网页](https://example.com) [相对目录](../{A}.md) [非md](./{B}.txt) \
             [短uuid](./abc.md) [多段](./zzzzzzzzz-0b0a-4938-8273-6f6e65000001.md) \
             [自动链接] <https://example.org>\n"
        );
        assert!(extract_note_links(&md).is_empty());
    }

    #[test]
    fn empty_and_linkless_content_yield_empty() {
        assert!(extract_note_links("").is_empty());
        assert!(extract_note_links("# 只有标题\n\n普通段落。\n").is_empty());
    }

    #[test]
    fn uuid_validator_shape() {
        assert!(is_uuid(A));
        assert!(!is_uuid("zzzzzzzz-0b0a-4938-8273-6f6e65000001")); // 非 hex
        assert!(!is_uuid("0f0e0d0c-0b0a-4938-8273")); // 缺段
        assert!(!is_uuid("0f0e0d0c-0b0a-4938-8273-6f6e65000001-extra")); // 多段
        assert!(!is_uuid("0f0e0d0-0b0a-4938-8273-6f6e65000001")); // 长度不符
    }

    #[test]
    fn extracts_links_from_table_relation_columns() {
        let json = format!(
            r#"{{
              "version": 1,
              "columns": [
                {{"id": "c1", "name": "名称", "type": "text"}},
                {{"id": "c2", "name": "关联", "type": "relation"}}
              ],
              "rows": [
                {{"id": "r1", "cells": {{"c1": "[备忘](./{B}.md)", "c2": ["{A_UPPER}", "bad-id", "{A}"]}}}},
                {{"id": "r2", "cells": {{"c2": "{B}"}}}}
              ]
            }}"#
        );
        let links = extract_table_links(&json);
        assert_eq!(links, vec![B.to_string(), A.to_string()]);
        assert!(extract_table_links("not json").is_empty());
    }

    #[test]
    fn extracts_deduped_resource_links_and_images() {
        let md = format!(
            "# 附件\n\n[论文PDF](resource://{A}) ![图表|400](RESOURCE://{A_UPPER}) \
             ![图二](resource://{B}) [外链](https://example.com) [坏](resource://bad-id)\n"
        );
        let resources = extract_resource_links(&md);
        assert_eq!(resources, vec![A.to_string(), B.to_string()]);
        assert!(extract_note_links(&md).is_empty());
    }

    #[test]
    fn extracts_table_resource_links_from_relation_and_text_cells() {
        let json = format!(
            r#"{{
              "version": 1,
              "columns": [
                {{"id": "c1", "name": "说明", "type": "text"}},
                {{"id": "c2", "name": "关联", "type": "relation"}}
              ],
              "rows": [
                {{"id": "r1", "cells": {{"c1": "[附件](resource://{B})", "c2": ["{A}", "resource:{A_UPPER}", "resource:bad"]}}}},
                {{"id": "r2", "cells": {{"c2": "resource:{B}"}}}}
              ]
            }}"#
        );
        let note_links = extract_table_links(&json);
        assert_eq!(note_links, vec![A.to_string()]);
        let res_links = extract_table_resource_links(&json);
        assert_eq!(res_links, vec![B.to_string(), A.to_string()]);
        assert!(extract_table_resource_links("not json").is_empty());
    }
}
