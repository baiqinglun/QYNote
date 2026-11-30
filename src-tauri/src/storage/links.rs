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
}
