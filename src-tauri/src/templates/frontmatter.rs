//! 模板 frontmatter 的手写解析与规范序列化（design.md §1，纯函数可测）。
//!
//! 文件格式（人可读、可手编）：
//!
//! ```markdown
//! ---
//! kind: card
//! tags: [读书, 输出]
//! ---
//!
//! ## 正文（初始 markdown）
//! ```
//!
//! - 解析**宽松容错**：坏 kind 回落 card、坏 tags 回落空、未知键忽略、
//!   围栏未闭合按无 frontmatter 处理（全文即正文）——解析永不失败；
//! - `kind:` 单值（card|long|table，`NoteKind::from_str`，缺省 card）；
//! - `tags:` YAML 流式数组 `[a, b]`，支持引号包裹含逗号的标签
//!   （`["a, b", c]`）、无括号的裸逗号串（`a, b`）与空值；
//! - 正文 = 围栏闭合行之后的**原文切片**（逐字节保留，含前导空行），
//!   保证 parse ∘ compose 往返字节稳定，手改文件不会被意外改写；
//! - 规范序列化**恒写围栏**（kind 恒写、tags 仅非空时写）——单一
//!   序列化路径，文件永远自描述；无标签 card 模板省略 frontmatter
//!   与恒写在解析上等价，恒写实现更简单且往返可证。

use crate::notes::model::NoteKind;
use std::str::FromStr;

/// 围栏起始/结束行。
const FENCE: &str = "---";

/// 解析结果：kind / tags / 正文（围栏后原文切片，无围栏时为全文）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTemplate {
    pub kind: NoteKind,
    pub tags: Vec<String>,
    pub body: String,
}

/// 解析模板全文（宽松容错，永不失败）。
///
/// 首行为 `---` 且存在闭合围栏时按 frontmatter 解析；否则整篇为正文、
/// kind = card、tags = 空。
pub fn parse(raw: &str) -> ParsedTemplate {
    let lines: Vec<&str> = raw.split('\n').collect();
    let first = lines.first().map(|l| l.trim_end_matches('\r'));
    if first != Some(FENCE) {
        return ParsedTemplate {
            kind: NoteKind::Card,
            tags: Vec::new(),
            body: raw.to_string(),
        };
    }

    // 找闭合围栏行（允许行尾 \r 与尾随空白）
    let mut close_idx = None;
    for (i, line) in lines.iter().enumerate().skip(1) {
        if line.trim() == FENCE {
            close_idx = Some(i);
            break;
        }
    }
    let Some(close_idx) = close_idx else {
        // 围栏未闭合：按无 frontmatter 处理（宽松，全文即正文）
        return ParsedTemplate {
            kind: NoteKind::Card,
            tags: Vec::new(),
            body: raw.to_string(),
        };
    };

    let mut kind = NoteKind::Card;
    let mut tags = Vec::new();
    for line in &lines[1..close_idx] {
        let line = line.trim_end_matches('\r');
        let Some((key, value)) = line.split_once(':') else {
            continue; // 无冒号的行忽略
        };
        let key = key.trim();
        let value = value.trim();
        match key {
            "kind" => {
                // 非法值容错为 card
                kind = NoteKind::from_str(value).unwrap_or(NoteKind::Card);
            }
            "tags" => {
                tags = parse_flow_tags(value);
            }
            _ => {} // 其余 frontmatter 行忽略
        }
    }

    // 正文 = 闭合围栏行之后的原文（含行尾换行结构，逐字节保留）
    let body = lines[close_idx + 1..].join("\n");

    ParsedTemplate { kind, tags, body }
}

/// 解析 `tags:` 的值：YAML 流式数组 `[a, b]`，容忍无括号裸串；
/// 引号包裹的项可含逗号。空值 → 空数组。
fn parse_flow_tags(value: &str) -> Vec<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let inner = if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() >= 2 {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed // 裸串按逗号分隔宽容处理
    };
    split_flow_items(inner)
        .into_iter()
        .filter(|tag| !tag.is_empty())
        .collect()
}

/// 按逗号切分流式数组内容，引号内的逗号不切分；剥除项的成对引号与空白。
fn split_flow_items(inner: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    for ch in inner.chars() {
        match quote {
            Some(q) => {
                current.push(ch);
                if ch == q {
                    quote = None;
                }
            }
            None => match ch {
                '\'' | '"' => {
                    quote = Some(ch);
                    current.push(ch);
                }
                ',' => {
                    items.push(current.trim().to_string());
                    current.clear();
                }
                _ => current.push(ch),
            },
        }
    }
    items.push(current.trim().to_string());
    items
        .into_iter()
        .map(|item| strip_paired_quotes(&item))
        .collect()
}

/// 剥除项首尾成对的单/双引号（不做转义还原——模板标签场景足够）。
fn strip_paired_quotes(item: &str) -> String {
    let bytes = item.as_bytes();
    if bytes.len() >= 2
        && (bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\''
            || bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"')
    {
        item[1..item.len() - 1].to_string()
    } else {
        item.to_string()
    }
}

/// 规范序列化：恒写围栏（kind 恒写、tags 仅非空时写）+ 正文。
///
/// 正文为空或已带前导换行时不再补空行，保证 `compose(parse(x)) == x`
/// 字节稳定；含逗号/括号/引号/首尾空白的标签用双引号包裹（无转义处理——
/// 引号本身成对出现时解析仍能还原）。
pub fn compose(kind: NoteKind, tags: &[String], body: &str) -> String {
    let mut out = String::from("---\nkind: ");
    out.push_str(kind.as_str());
    if !tags.is_empty() {
        out.push_str("\ntags: [");
        let rendered: Vec<String> = tags.iter().map(|tag| render_tag(tag)).collect();
        out.push_str(&rendered.join(", "));
        out.push(']');
    }
    out.push_str("\n---\n");
    if !body.is_empty() && !body.starts_with('\n') && !body.starts_with("\r\n") {
        out.push('\n');
    }
    out.push_str(body);
    out
}

/// 标签序列化：YAML 流式标量里逗号/括号/引号/首尾空白必须带引号，
/// 其余原样（普通标签不加引号，保持人可读）。
fn render_tag(tag: &str) -> String {
    let needs_quotes = tag.contains(',')
        || tag.contains('[')
        || tag.contains(']')
        || tag.contains('"')
        || tag.trim() != tag;
    if needs_quotes {
        format!("\"{tag}\"")
    } else {
        tag.to_string()
    }
}

/// 剥除文本开头一个**完整闭合**的 frontmatter 围栏块，返回其后的正文；
/// 无围栏或围栏未闭合时原样返回（保存模板时防止把 frontmatter 嵌进正文）。
pub fn strip_leading_block(raw: &str) -> String {
    let parsed = parse(raw);
    if parsed.body.len() < raw.len() {
        parsed.body
    } else {
        raw.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_parts(raw: &str) -> (NoteKind, Vec<String>, String) {
        let p = parse(raw);
        (p.kind, p.tags, p.body)
    }

    // ---- 解析：完整/缺字段/坏值/无围栏 ----
    #[test]
    fn parses_complete_frontmatter_and_verbatim_body() {
        let raw = "---\nkind: long\ntags: [读书, 输出]\n---\n\n## 总结\n\n- 要点\n";
        let (kind, tags, body) = parse_parts(raw);
        assert_eq!(kind, NoteKind::Long);
        assert_eq!(tags, vec!["读书".to_string(), "输出".to_string()]);
        assert_eq!(body, "\n## 总结\n\n- 要点\n", "正文为围栏后原文切片");
    }

    #[test]
    fn missing_fields_default_to_card_and_empty_tags() {
        let raw = "---\n---\n正文";
        let (kind, tags, body) = parse_parts(raw);
        assert_eq!(kind, NoteKind::Card);
        assert!(tags.is_empty());
        assert_eq!(body, "正文");

        let (kind, tags, _) = parse_parts("---\nkind: card\n---\n内容");
        assert_eq!(kind, NoteKind::Card);
        assert!(tags.is_empty());
    }

    #[test]
    fn bad_kind_and_bad_tags_are_tolerated_as_defaults() {
        let (kind, tags, _) = parse_parts("---\nkind: 幻灯片\ntags: 不是数组\n---\n正文");
        assert_eq!(kind, NoteKind::Card, "非法 kind 容错为 card");
        assert_eq!(tags, vec!["不是数组".to_string()], "裸串按单标签宽容解析");

        let (kind, _, _) = parse_parts("---\nkind:\n---\n正文");
        assert_eq!(kind, NoteKind::Card, "空 kind 容错为 card");
    }

    #[test]
    fn no_fence_means_whole_text_is_body_with_defaults() {
        let raw = "## 纯正文模板\n\n- 要点\n";
        let (kind, tags, body) = parse_parts(raw);
        assert_eq!(kind, NoteKind::Card);
        assert!(tags.is_empty());
        assert_eq!(body, raw);
    }

    #[test]
    fn unclosed_fence_is_treated_as_plain_body() {
        let raw = "---\nkind: long\n没有闭合围栏";
        let (kind, tags, body) = parse_parts(raw);
        assert_eq!(kind, NoteKind::Card);
        assert!(tags.is_empty());
        assert_eq!(body, raw);
    }

    #[test]
    fn unknown_keys_and_other_lines_are_ignored() {
        let raw = "---\ntitle: 未知键\nauthor: 某人\nkind: table\ntags: [表格]\n---\n正文";
        let (kind, tags, body) = parse_parts(raw);
        assert_eq!(kind, NoteKind::Table);
        assert_eq!(tags, vec!["表格".to_string()]);
        assert_eq!(body, "正文");
    }

    // ---- 解析：YAML 流式数组变体 ----
    #[test]
    fn tags_array_variants_parse() {
        let cases: Vec<(&str, Vec<&str>)> = vec![
            ("[]", vec![]),
            ("[  ]", vec![]),
            ("[a]", vec!["a"]),
            ("[a, b]", vec!["a", "b"]),
            ("[ a , b ]", vec!["a", "b"]),
            ("[\"a, b\", c]", vec!["a, b", "c"]),
            ("['a, b', 'c']", vec!["a, b", "c"]),
            ("[读书, 输出]", vec!["读书", "输出"]),
            ("a, b", vec!["a", "b"]), // 无括号裸串宽容解析
            ("单个", vec!["单个"]),   // 无括号单值
        ];
        for (value, expected) in cases {
            let tags = parse_flow_tags(value);
            let expected: Vec<String> = expected.iter().map(|s| s.to_string()).collect();
            assert_eq!(tags, expected, "value = {value:?}");
        }
        assert!(parse_flow_tags("").is_empty());
        assert!(parse_flow_tags("   ").is_empty());
    }

    #[test]
    fn tags_quoted_tag_with_comma_survives_roundtrip_parse() {
        let raw = "---\nkind: card\ntags: [\"重要, 紧急\", 备忘]\n---\n正文";
        let (_, tags, _) = parse_parts(raw);
        assert_eq!(tags, vec!["重要, 紧急".to_string(), "备忘".to_string()]);
    }

    // ---- 序列化与往返 ----
    #[test]
    fn compose_writes_canonical_frontmatter() {
        let out = compose(
            NoteKind::Table,
            &["甲".to_string(), "乙".to_string()],
            "正文",
        );
        assert_eq!(out, "---\nkind: table\ntags: [甲, 乙]\n---\n\n正文");

        // 含逗号的标签序列化带引号，普通标签不带
        let quoted = compose(NoteKind::Card, &["重要, 紧急".to_string()], "");
        assert_eq!(quoted, "---\nkind: card\ntags: [\"重要, 紧急\"]\n---\n");

        // 空 tags 不写 tags 行；正文为空不补空行
        assert_eq!(compose(NoteKind::Card, &[], ""), "---\nkind: card\n---\n");
        assert_eq!(
            compose(NoteKind::Card, &[], "正文"),
            "---\nkind: card\n---\n\n正文"
        );
    }

    #[test]
    fn compose_parse_roundtrip_is_byte_stable() {
        let cases = [
            "---\nkind: card\n---\n",
            "---\nkind: card\n---\n\n正文\n",
            "---\nkind: long\ntags: [读书, 输出]\n---\n\n## 一句话总结\n\n## 三个要点\n\n- \n",
            "---\nkind: table\ntags: [\"a, b\"]\n---\n\n| 列 |\n|---|\n",
            "---\nkind: card\n---\n\n正文含---分隔线\n\n---\n\n尾段\n",
        ];
        for raw in cases {
            let parsed = parse(raw);
            assert_eq!(
                &compose(parsed.kind, &parsed.tags, &parsed.body),
                raw,
                "{raw:?}"
            );
        }
    }

    #[test]
    fn parse_ignores_crlf_line_endings_in_fence_and_keys() {
        // Windows 编辑器写入 CRLF：围栏与键值仍可识别，正文原样保留
        let raw = "---\r\nkind: long\r\ntags: [甲]\r\n---\r\n\r\n正文\r\n";
        let (kind, tags, body) = parse_parts(raw);
        assert_eq!(kind, NoteKind::Long);
        assert_eq!(tags, vec!["甲".to_string()]);
        assert_eq!(body, "\r\n正文\r\n");
    }

    // ---- strip_leading_block ----
    #[test]
    fn strip_leading_block_removes_only_complete_leading_fence() {
        assert_eq!(
            strip_leading_block("---\nkind: long\ntags: [x]\n---\n\n新正文"),
            "\n新正文"
        );
        assert_eq!(strip_leading_block("纯正文"), "纯正文");
        assert_eq!(
            strip_leading_block("---\nkind: long\n未闭合"),
            "---\nkind: long\n未闭合"
        );
        // 正文中间的围栏不受影响
        let raw = "---\nkind: card\n---\n\n开头\n\n---\n\n结尾";
        assert_eq!(strip_leading_block(raw), "\n开头\n\n---\n\n结尾");
    }
}
