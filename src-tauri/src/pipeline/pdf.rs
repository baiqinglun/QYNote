//! PDF 文本提取（PRD D4/D5）：`pdf-extract` 纯 Rust 解析（仅文本层，OCR 明确 out of scope）。
//!
//! - 无文本层 / 空文本 → 可辨识错误「无可提取文本（扫描件不支持）」；
//! - >24k 字符截断，`truncated` 标注随结果返回（进度消息与运行摘要据此报告「已截断」）；
//! - 单文件解析用 `catch_unwind` 包裹：畸形 PDF 触发上游 panic 时降级为该文件
//!   失败（不拖垮批次，design.md §5 风险项）。

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

/// 单文件文本上限（字符数，PRD D5）。超出即截断并标注。
pub const MAX_TEXT_CHARS: usize = 24_000;

/// 无文本层的可辨识错误文案（验收标准原句）。
pub const NO_TEXT_LAYER_MESSAGE: &str = "无可提取文本（扫描件不支持）";

/// 提取结果：文本（可能已截断）与截断标注。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedText {
    pub text: String,
    pub truncated: bool,
}

/// 提取单个 PDF 文件的文本层。
///
/// 错误以用户可读文案返回（executor 直接作为该文件失败原因）：
/// 文件缺失 / 非 PDF / 解析 panic / 无文本层。
pub fn extract_pdf_text(path: &Path) -> Result<ExtractedText, String> {
    let display = path.display().to_string();
    if !path.is_file() {
        return Err(format!("文件不存在或不可读: {display}"));
    }
    // pdf-extract 对畸形文件可能 panic（非 UnwindSafe），显式断言后包裹
    let result = catch_unwind(AssertUnwindSafe(|| pdf_extract::extract_text(path)));
    match result {
        Ok(Ok(text)) => finish_extract(text),
        Ok(Err(err)) => Err(format!("PDF 解析失败: {err}")),
        Err(_) => Err("PDF 解析异常退出（文件可能损坏）".to_string()),
    }
}

/// Collect caption candidates separately from the text budget so a late results figure
/// can still be selected. Page numbers are physical PDF pages (one-based).
pub fn extract_figure_pages(path: &Path) -> Result<(ExtractedText, Vec<(usize, String)>), String> {
    let pages = catch_unwind(AssertUnwindSafe(|| {
        pdf_extract::extract_text_by_pages(path)
    }))
    .map_err(|_| "PDF 解析异常退出".to_string())?
    .map_err(|err| format!("PDF 解析失败: {err}"))?;
    let caption = regex::Regex::new(r"(?m)^[ \t]*((?i:fig(?:ure)?\.?|图)[ \t]*[Ss]?\d+[a-z]?)(?:[ \t]*[.:：|丨、．–—-][ \t]*|[ \t]+)([^\r\n]{1,220})")
        .expect("valid figure caption pattern");
    let mut figures = Vec::new();
    for (index, page) in pages.iter().enumerate() {
        if let Some(found) = caption.captures_iter(page).find(|m| {
            // A sentence starting “Fig. 2 shows …” is usually a cross-reference.
            let description = m[2].trim_start();
            ![
                "shows ",
                "illustrates ",
                "presents ",
                "depicts ",
                "is ",
                "and ",
            ]
            .iter()
            .any(|prefix| description.starts_with(prefix))
        }) {
            figures.push((index + 1, format!("{} {}", &found[1], &found[2])));
            if figures.len() == 32 {
                break;
            }
        }
    }
    Ok((finish_extract(pages.join("\n"))?, figures))
}

/// 截断与空文本判定（`extract_pdf_text` / 测试共用后处理）。
fn finish_extract(text: String) -> Result<ExtractedText, String> {
    if text.trim().is_empty() {
        return Err(NO_TEXT_LAYER_MESSAGE.to_string());
    }
    let total = text.chars().count();
    if total > MAX_TEXT_CHARS {
        let text: String = text.chars().take(MAX_TEXT_CHARS).collect();
        return Ok(ExtractedText {
            text,
            truncated: true,
        });
    }
    Ok(ExtractedText {
        text,
        truncated: false,
    })
}

/// panic 降级与截断的共用入口（单测直测，无需真实畸形文件）。
#[cfg(test)]
fn extract_guarded<F>(extract: F) -> Result<ExtractedText, String>
where
    F: FnOnce() -> Result<String, String>,
{
    match catch_unwind(AssertUnwindSafe(extract)) {
        Ok(Ok(text)) => finish_extract(text),
        Ok(Err(err)) => Err(err),
        Err(_) => Err("PDF 解析异常退出（文件可能损坏）".to_string()),
    }
}

// ---------------------------------------------------------------------------
// 测试：手工组装最小 PDF fixture（正确的 xref 偏移），双路径：
// 含文本层 → 提取成功；空内容流 → 无文本层错误；panic 闭包 → 降级。
// ---------------------------------------------------------------------------

/// 组装最小合法 PDF（1 页，给定内容流），
/// xref 表偏移按实际字节计算，保证 pdf-extract 可解析。
/// 供本模块与 executor 端到端单测复用（test-only）。
#[cfg(test)]
pub(crate) fn build_min_pdf(content_stream: &[u8]) -> Vec<u8> {
    // String 拼 xref 需 fmt::Write；Vec<u8> 落字节需 io::Write
    use std::fmt::Write as _;
    use std::io::Write as _;

    let mut buf: Vec<u8> = Vec::new();
    let mut offsets: [usize; 5] = [0; 5];

    buf.extend_from_slice(b"%PDF-1.4\n");

    let objects: [String; 5] = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n".to_string(),
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n".to_string(),
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] \
         /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n"
            .to_string(),
        format!(
            "4 0 obj\n<< /Length {} >>\nstream\n{}endstream\nendobj\n",
            content_stream.len(),
            String::from_utf8_lossy(content_stream)
        ),
        "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n".to_string(),
    ];
    for (idx, obj) in objects.iter().enumerate() {
        offsets[idx] = buf.len();
        buf.extend_from_slice(obj.as_bytes());
    }

    let xref_offset = buf.len();
    let mut xref = String::from("xref\n0 6\n0000000000 65535 f \n");
    for off in offsets {
        let _ = writeln!(xref, "{off:010} 00000 n ");
    }
    buf.extend_from_slice(xref.as_bytes());
    buf.extend_from_slice(b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n");
    let _ = write!(buf, "{xref_offset}\n%%EOF\n");
    buf
}

/// 把字节写为临时 PDF 文件（test-only）。
#[cfg(test)]
pub(crate) fn write_pdf(dir: &Path, name: &str, bytes: &[u8]) -> std::path::PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, bytes).unwrap();
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_text_from_pdf_with_text_layer() {
        let dir = tempfile::tempdir().unwrap();
        let stream = b"BT /F1 12 Tf 72 720 Td (Hello QYNote 2026) Tj ET\n";
        let path = write_pdf(dir.path(), "text.pdf", &build_min_pdf(stream));

        let extracted = extract_pdf_text(&path).unwrap();
        assert!(!extracted.truncated);
        let normalized: String = extracted
            .text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        assert!(
            normalized.contains("Hello"),
            "提取文本应含 Hello: {normalized:?}"
        );
        assert!(
            normalized.contains("QYNote"),
            "提取文本应含 QYNote: {normalized:?}"
        );
    }

    #[test]
    fn caption_page_is_derived_from_pdf_content() {
        let dir = tempfile::tempdir().unwrap();
        let stream = b"BT /F1 12 Tf 72 720 Td (Figure 2: Sample comparisons) Tj ET\n";
        let path = write_pdf(dir.path(), "fig.pdf", &build_min_pdf(stream));
        let (_, pages) = extract_figure_pages(&path).unwrap();
        assert_eq!(pages.len(), 1);
        assert_eq!(pages[0].0, 1);
        assert!(pages[0].1.contains("Figure 2"));
    }

    #[test]
    fn recognizes_caption_without_separator_after_figure_number() {
        let dir = tempfile::tempdir().unwrap();
        let stream = b"BT /F1 12 Tf 72 720 Td (Fig. 4  Sample distribution) Tj ET\n";
        let path = write_pdf(dir.path(), "fig.pdf", &build_min_pdf(stream));
        let (_, pages) = extract_figure_pages(&path).unwrap();
        assert_eq!(pages, vec![(1, "Fig. 4 Sample distribution".into())]);
    }

    #[test]
    fn reports_no_text_layer_for_empty_content_stream() {
        let dir = tempfile::tempdir().unwrap();
        let stream = b"1 0 0 RG 72 72 m 200 200 l S\n"; // 只有画线，无文本操作符
        let path = write_pdf(dir.path(), "empty.pdf", &build_min_pdf(stream));

        let err = extract_pdf_text(&path).unwrap_err();
        assert_eq!(err, NO_TEXT_LAYER_MESSAGE, "空文本应报扫描件文案: {err}");
    }

    #[test]
    fn reports_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let err = extract_pdf_text(&dir.path().join("不存在.pdf")).unwrap_err();
        assert!(err.contains("文件不存在"), "{err}");
    }

    #[test]
    fn panic_in_parser_degrades_to_failure() {
        let result = extract_guarded(|| panic!("模拟 pdf-extract 内部 panic"));
        let err = result.unwrap_err();
        assert!(err.contains("异常退出"), "panic 应降级为可读失败: {err}");
    }

    #[test]
    fn parser_error_passes_through_guard() {
        let result = extract_guarded(|| Err("上游错误".to_string()));
        assert_eq!(result.unwrap_err(), "上游错误");
    }

    #[test]
    fn truncates_beyond_limit_and_marks_flag() {
        // 恰好上限：不截断
        let exact: String = "字".repeat(MAX_TEXT_CHARS);
        let ok = finish_extract(exact.clone()).unwrap();
        assert_eq!(ok.text.chars().count(), MAX_TEXT_CHARS);
        assert!(!ok.truncated);

        // 超限：截断至上限并标注
        let long = format!("{exact}尾巴");
        let truncated = finish_extract(long).unwrap();
        assert!(truncated.truncated);
        assert_eq!(truncated.text.chars().count(), MAX_TEXT_CHARS);
        assert!(truncated.text.ends_with('字'));

        // 空白文本 → 无文本层
        assert_eq!(
            finish_extract("  \n\t".to_string()).unwrap_err(),
            NO_TEXT_LAYER_MESSAGE
        );
    }
}
