//! 大纲树 ↔ markdown 嵌套列表互转纯函数（design.md §1）。
//!
//! 文档形态：可选 frontmatter（仅 `title:` 单值，容错缺失）+ 嵌套无序列表正文。
//!
//! 解析容错（R1）：
//! - 缩进 2/4 空格与 Tab 归一——Tab 按 2 空格折算，2 空格 = 一层（向下取整）；
//! - 非法超缩进（深于父级 + 1）挂到最近合法父级；
//! - 空行与非列表行忽略；空文档 / 仅 frontmatter → 空树。
//!
//! 序列化规范输出：2 空格缩进、`- 文本`，往返无损
//! （`parse(serialize(nodes)) == nodes`，单测覆盖）。

use crate::error::{AppError, AppResult};

/// frontmatter 围栏行。
const FRONTMATTER_DELIMITER: &str = "---";
/// 一层缩进的空格数；Tab 亦按此宽度折算。
const INDENT_UNIT: usize = 2;

/// 大纲节点（后端内部透传结构；id 是前端态，不落盘不传输）。
///
/// `get` 返回原始 markdown、树解析在前端做（前端 OutlineNode 需要自带 id），
/// 因此后端这套树互转纯函数仅服务于保存校验口径与单测（Step 2 前端
/// 另行实现自己的解析/序列化），非测试构建下按契约镜像保留。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
#[allow(dead_code)]
pub struct OutlineNode {
    pub text: String,
    pub children: Vec<OutlineNode>,
}

// ---------------------------------------------------------------------------
// frontmatter
// ---------------------------------------------------------------------------

/// frontmatter 元数据（title + tags + status）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlowchartMeta {
    pub title: String,
    pub tags: Vec<String>,
    pub status: String,
}

impl Default for FlowchartMeta {
    fn default() -> Self {
        Self {
            title: String::new(),
            tags: Vec::new(),
            status: "draft".to_string(),
        }
    }
}

pub fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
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

fn unquote_scalar(value: &str) -> String {
    let bytes = value.as_bytes();
    if bytes.len() >= 2
        && ((bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"')
            || (bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\''))
    {
        value[1..value.len() - 1].to_string()
    } else {
        value.to_string()
    }
}

fn parse_flow_tags(value: &str) -> Vec<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let inner = if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() >= 2 {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    };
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
                    items.push(unquote_scalar(current.trim()));
                    current.clear();
                }
                _ => current.push(ch),
            },
        }
    }
    items.push(unquote_scalar(current.trim()));
    normalize_tags(&items)
}

fn normalize_status_lenient(raw: &str) -> String {
    match unquote_scalar(raw.trim()).trim() {
        "archived" => "archived".to_string(),
        _ => "draft".to_string(),
    }
}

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

/// 拆分 frontmatter：返回 `(FlowchartMeta, 正文)`。
pub fn split_frontmatter_meta(md: &str) -> AppResult<(FlowchartMeta, String)> {
    let mut lines = md.lines();
    let first = match lines.next() {
        Some(line) => line,
        None => return Ok((FlowchartMeta::default(), String::new())),
    };
    if first.trim_end() != FRONTMATTER_DELIMITER {
        return Ok((FlowchartMeta::default(), md.to_string()));
    }

    let mut meta = FlowchartMeta::default();
    let mut body_lines: Vec<&str> = Vec::new();
    let mut in_frontmatter = true;
    for line in lines {
        if in_frontmatter {
            if line.trim_end() == FRONTMATTER_DELIMITER {
                in_frontmatter = false;
                continue;
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some((key, value)) = trimmed.split_once(':') else {
                return Err(AppError::InvalidInput(format!(
                    "frontmatter 行格式非法（应为 key: value）: {trimmed}"
                )));
            };
            match key.trim() {
                "title" => {
                    meta.title = unquote_scalar(value.trim());
                }
                "tags" => {
                    meta.tags = parse_flow_tags(value);
                }
                "status" => {
                    meta.status = normalize_status_lenient(value);
                }
                _ => {}
            }
        } else {
            body_lines.push(line);
        }
    }
    if in_frontmatter {
        return Err(AppError::InvalidInput(
            "frontmatter 未闭合（缺少结束 ---）".to_string(),
        ));
    }
    Ok((meta, body_lines.join("\n")))
}

/// 宽松提取 frontmatter 元数据（供列表 / 读取展示）：坏 frontmatter 返回默认值。
pub fn extract_meta(md: &str) -> FlowchartMeta {
    split_frontmatter_meta(md)
        .map(|(meta, _)| meta)
        .unwrap_or_default()
}

/// 拆分 frontmatter：返回 `(title, 正文)`。
pub fn split_frontmatter(md: &str) -> AppResult<(String, String)> {
    split_frontmatter_meta(md).map(|(meta, body)| (meta.title, body))
}

/// 宽松提取 frontmatter 标题（供列表 / 读取展示）：坏 frontmatter 返回空串。
#[allow(dead_code)]
pub fn extract_title(md: &str) -> String {
    extract_meta(md).title
}

/// 组装全文：规范 frontmatter（title + 可选 tags + 非默认 status）+ 正文。
pub fn compose_markdown_with_meta(
    title: &str,
    tags: &[String],
    status: &str,
    body: &str,
) -> String {
    let mut out = String::from(FRONTMATTER_DELIMITER);
    out.push_str("\ntitle: ");
    out.push_str(title.trim());
    let clean_tags = normalize_tags(tags);
    if !clean_tags.is_empty() {
        out.push_str("\ntags: [");
        let rendered: Vec<String> = clean_tags.iter().map(|tag| render_tag(tag)).collect();
        out.push_str(&rendered.join(", "));
        out.push(']');
    }
    if status.trim() == "archived" {
        out.push_str("\nstatus: archived");
    }
    out.push('\n');
    out.push_str(FRONTMATTER_DELIMITER);
    out.push('\n');

    let body = body.trim_matches('\n');
    if body.is_empty() {
        out.push('\n');
        return out;
    }
    out.push('\n');
    out.push_str(body);
    out.push('\n');
    out
}

/// 组装全文：规范 frontmatter（仅 title）+ 正文；正文为空时仅含 frontmatter
/// （一个根节点都没有的空树 = 只有 frontmatter）。
#[allow(dead_code)]
pub fn compose_markdown(title: &str, body: &str) -> String {
    compose_markdown_with_meta(title, &[], "draft", body)
}

// ---------------------------------------------------------------------------
// 树 ↔ markdown
// ---------------------------------------------------------------------------

/// 解析文档为大纲树：frontmatter（可选，坏格式报错）+ 嵌套无序列表正文。
#[allow(dead_code)]
pub fn parse_outline(md: &str) -> AppResult<Vec<OutlineNode>> {
    let (_title, body) = split_frontmatter(md)?;
    Ok(parse_body(&body))
}

/// 规范序列化：2 空格缩进、`- 文本`，多根依次展开；空树 → 空串。
/// 节点文本中的换行替换为空格（换行会破坏「一行一节点」的往返无损）。
#[allow(dead_code)]
pub fn serialize_outline(nodes: &[OutlineNode]) -> String {
    let mut out = String::new();
    write_nodes(nodes, 0, &mut out);
    out
}

fn write_nodes(nodes: &[OutlineNode], level: usize, out: &mut String) {
    for node in nodes {
        for _ in 0..level {
            out.push_str("  ");
        }
        out.push_str("- ");
        out.push_str(&node.text.replace(['\r', '\n'], " "));
        out.push('\n');
        write_nodes(&node.children, level + 1, out);
    }
}

/// 识别列表项：前导缩进 + `- `（或独立 `-` / `-\t`）→ `(缩进原文, 文本)`；
/// 空行、非列表行与 `-无空格文本` 返回 `None`（宽松解析，忽略处理）。
fn split_list_item(line: &str) -> Option<(&str, &str)> {
    let trimmed_start = line.trim_start();
    let indent = &line[..line.len() - trimmed_start.len()];
    let rest = trimmed_start.strip_prefix('-')?;
    if !(rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t')) {
        return None;
    }
    let text = rest.trim_start();
    Some((indent, text.trim_end()))
}

/// 缩进折算层级：空格 1 列、Tab 2 列（`INDENT_UNIT`），2 列 = 一层（向下取整）。
fn indent_level(indent: &str) -> usize {
    let mut cols = 0usize;
    for ch in indent.chars() {
        cols += if ch == '\t' { INDENT_UNIT } else { 1 };
    }
    cols / INDENT_UNIT
}

/// 解析正文嵌套列表为树（栈式挂载）。
///
/// 栈内保存 `(原文折算层级, 挂载层级, 节点)`：出栈比较用原文层级（后随
/// 浅缩进行可从超缩进行下正确恢复为兄弟），挂载层级决定父子深度——
/// 新节点挂载层级 = `min(原文层级, 父挂载层级 + 1)`，即非法超缩进
/// 收敛到最近合法父级；首个节点挂载 0 层。
fn parse_body(body: &str) -> Vec<OutlineNode> {
    let mut roots: Vec<OutlineNode> = Vec::new();
    let mut stack: Vec<(usize, usize, OutlineNode)> = Vec::new();
    for line in body.lines() {
        let Some((indent, text)) = split_list_item(line) else {
            continue;
        };
        let raw_level = indent_level(indent);
        while stack.last().is_some_and(|(raw, _, _)| *raw >= raw_level) {
            let (_, _, node) = stack.pop().expect("栈非空已由 is_some_and 检查");
            match stack.last_mut() {
                Some((_, _, parent)) => parent.children.push(node),
                None => roots.push(node),
            }
        }
        let eff_level = match stack.last() {
            None => 0,
            Some((_, eff, _)) => raw_level.min(eff + 1),
        };
        stack.push((
            raw_level,
            eff_level,
            OutlineNode {
                text: text.to_string(),
                children: Vec::new(),
            },
        ));
    }
    while let Some((_, _, node)) = stack.pop() {
        match stack.last_mut() {
            Some((_, _, parent)) => parent.children.push(node),
            None => roots.push(node),
        }
    }
    roots
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(text: &str, children: Vec<OutlineNode>) -> OutlineNode {
        OutlineNode {
            text: text.to_string(),
            children,
        }
    }

    // ---- round-trip：三层深度 / 多根 ----
    #[test]
    fn serialize_parse_roundtrip_three_levels_and_multiple_roots() {
        let tree = vec![
            node(
                "打开商城",
                vec![
                    node("浏览商品", vec![node("加入购物车", vec![])]),
                    node("搜索直达", vec![]),
                ],
            ),
            node(
                "登录校验",
                vec![
                    node("已登录 → 下单", vec![]),
                    node("未登录 → 登录/注册", vec![]),
                ],
            ),
            node("支付", vec![]),
        ];
        let md = serialize_outline(&tree);
        assert_eq!(
            md,
            "- 打开商城\n  - 浏览商品\n    - 加入购物车\n  - 搜索直达\n\
             - 登录校验\n  - 已登录 → 下单\n  - 未登录 → 登录/注册\n- 支付\n"
        );
        assert_eq!(parse_outline(&md).unwrap(), tree);
        // 二次往返仍无损
        assert_eq!(serialize_outline(&parse_outline(&md).unwrap()), md);
    }

    // ---- 混合缩进容错：Tab / 4 空格 / 2 空格混用 ----
    #[test]
    fn parses_mixed_tab_and_space_indentation() {
        // Tab 与 4 空格均按 2 空格一层折算，嵌套关系保持正确
        let md = "- A\n\t- B(tab)\n    - C(4空格)\n  - D(2空格)\n";
        let tree = parse_outline(md).unwrap();
        assert_eq!(
            tree,
            vec![node(
                "A",
                vec![
                    node("B(tab)", vec![node("C(4空格)", vec![])]),
                    node("D(2空格)", vec![]),
                ],
            )]
        );
    }

    // ---- 非法超缩进挂最近合法父级 ----
    #[test]
    fn over_indent_clamps_to_nearest_legal_parent() {
        // B 原文 2 层但 A 只有 0 层 → B 收敛挂到 A 下（1 层）；C 挂到 B 下
        let md = "- A\n    - B\n        - C\n";
        let tree = parse_outline(md).unwrap();
        assert_eq!(tree.len(), 1, "超缩进的 B 不应成为新根: {tree:?}");
        let a = &tree[0];
        assert_eq!(a.children.len(), 1, "超缩进的 B 应挂到 A 下: {tree:?}");
        assert_eq!(a.children[0].text, "B");
        assert_eq!(a.children[0].children[0].text, "C");
    }

    #[test]
    fn shallow_line_recovers_from_over_indented_sibling() {
        // C 超缩进收敛到 B 下之后，D 的浅缩进（原文 1 层）仍恢复为 B 的兄弟
        let md = "- A\n  - B\n      - C\n  - D\n";
        let tree = parse_outline(md).unwrap();
        let a = &tree[0];
        assert_eq!(a.children.len(), 2, "D 应恢复为 B 的兄弟: {tree:?}");
        assert_eq!(a.children[0].text, "B");
        assert_eq!(a.children[0].children[0].text, "C");
        assert_eq!(a.children[1].text, "D");
    }

    #[test]
    fn first_item_deep_indent_becomes_root() {
        // 首个节点无论缩进多深都视为根；其后浅缩进行同样为根
        let tree = parse_outline("      - 孤儿\n  - 次子\n").unwrap();
        assert_eq!(tree, vec![node("孤儿", vec![]), node("次子", vec![])]);
    }

    // ---- frontmatter ----
    #[test]
    fn parses_frontmatter_title_and_body() {
        let md = "---\ntitle: 用户下单流程\n---\n\n- 打开商城\n  - 浏览商品\n";
        let (title, tree) = (extract_title(md), parse_outline(md).unwrap());
        assert_eq!(title, "用户下单流程");
        assert_eq!(tree, vec![node("打开商城", vec![node("浏览商品", vec![])])]);
    }

    #[test]
    fn missing_or_empty_frontmatter_is_tolerated() {
        // 无 frontmatter
        assert_eq!(extract_title("- A\n"), "");
        assert_eq!(parse_outline("- A\n").unwrap(), vec![node("A", vec![])]);
        // 空 frontmatter
        let md = "---\n---\n\n- A\n";
        assert_eq!(extract_title(md), "");
        assert_eq!(parse_outline(md).unwrap(), vec![node("A", vec![])]);
        // title 缺失但 frontmatter 存在（容错缺失），未知键忽略
        let md = "---\nauthor: 某人\n---\n\n- A\n";
        assert_eq!(extract_title(md), "");
        assert_eq!(parse_outline(md).unwrap(), vec![node("A", vec![])]);
    }

    #[test]
    fn bad_frontmatter_is_rejected() {
        // 未闭合
        let err = parse_outline("---\ntitle: 未闭合\n- A\n").unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
        // 非 key: value 行
        let err = parse_outline("---\ntitle: X\n坏行\n---\n\n- A\n").unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    // ---- 空文档 ----
    #[test]
    fn empty_documents_parse_to_empty_tree() {
        assert_eq!(parse_outline("").unwrap(), vec![]);
        // 仅 frontmatter（新建文档的初始形态）
        assert_eq!(
            parse_outline(&compose_markdown("新文档", "")).unwrap(),
            vec![]
        );
        // 仅空行与非列表行
        assert_eq!(parse_outline("\n\n随便写点别的\n\n").unwrap(), vec![]);
    }

    // ---- 组装与往返 ----
    #[test]
    fn compose_then_parse_roundtrips_with_title() {
        let tree = vec![node("根", vec![node("子", vec![])])];
        let md = compose_markdown("标题", &serialize_outline(&tree));
        assert!(md.starts_with("---\ntitle: 标题\n---\n"));
        assert_eq!(parse_outline(&md).unwrap(), tree);
        assert_eq!(extract_title(&md), "标题");
    }

    #[test]
    fn serialize_sanitizes_newlines_in_text() {
        let tree = vec![node("两\n行", vec![])];
        let md = serialize_outline(&tree);
        assert_eq!(md, "- 两 行\n");
        // 序列化结果可无损往返（文本中换行已折为空格）
        assert_eq!(parse_outline(&md).unwrap(), vec![node("两 行", vec![])]);
    }

    #[test]
    fn bare_dash_is_empty_node_and_dash_without_space_is_ignored() {
        let tree = parse_outline("- \n-文本不是列表项\n- 实际项\n").unwrap();
        assert_eq!(tree.len(), 2, "-文本 不构成列表项: {tree:?}");
        assert_eq!(tree[0].text, "");
        assert_eq!(tree[1].text, "实际项");
    }
}
