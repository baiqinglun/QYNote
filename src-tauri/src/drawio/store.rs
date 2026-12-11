//! DrawIO 图存储：`<root>/drawio/<图名>.drawio` 文件 CRUD、文件名安全过滤
//! 与 XML 良构校验（task design.md §1，域结构镜像 `sketches::store`）。
//!
//! - 文件名即图名（stem，不含 `.drawio`）；内容为 mxfile XML 文本，
//!   无内部元数据键，列表元数据 = 文件大小 + mtime；
//! - 写入一律 tmp + fsync + 原子替换（复用 `storage::files`，Windows 安全）；
//! - save 语义为 upsert：fileName 有值即原名覆盖（不去重），空则按 title
//!   派生并自动追加 `-2`、`-3`… 后缀；title 仅作为命名来源，不写入文件；
//! - 内容校验（写入侧严格）：非空内容必须通过 XML 良构校验
//!   （`validate_xml`，手写轻量扫描器——项目既有依赖无 XML 解析能力，
//!   按 design §1 兜底方案不新增依赖）；空内容落最小合法 mxfile；
//! - rename = 读旧文件 → 原样写新文件 → 删旧文件（内容零改动，不做
//!   XML 校验；大小写改名在 Windows 上指向同一文件，按 `same_stem` 短路）；
//! - `get` 文件不存在返回 `exists: false` + 空 content，不报错（照 diary）；
//!   `delete` 文件不存在返回 `deleted: false`（幂等）。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::storage::files;

/// 图名兜底值：命名来源清洗后为空时使用。
pub const DEFAULT_DOC_NAME: &str = "未命名绘图";

/// 文件名禁止字符（Windows 保留字符集，与 sketches 同表）。
const FORBIDDEN_CHARS: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];
/// Windows 保留设备名（不区分大小写），不可作为图名。
const RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

// ---------------------------------------------------------------------------
// IPC 载荷（camelCase，前端 lib/api.ts / types.ts 按此镜像）
// ---------------------------------------------------------------------------

/// 图列表项（轻量：不返回正文，图数据走 `drawio_get`；按 updatedAt 降序）。
/// tags/status/thumb 来自伴随元数据文件 `<stem>.drawio.meta.json`（无则兜底）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawioMeta {
    pub file_name: String,
    /// 文件字节数。
    pub size_bytes: u64,
    /// 文件修改时间（RFC 3339，UTC；取不到为空串）。
    pub updated_at: String,
    /// 文件创建时间（RFC 3339，UTC；平台不支持 birthtime 时回退修改时间）。
    #[serde(default)]
    pub created_at: String,
    /// 标签（无伴随文件 = 空数组）。
    #[serde(default)]
    pub tags: Vec<String>,
    /// 状态：`draft` / `archived`（无伴随文件 = draft）。
    pub status: String,
    /// 缩略图 dataURL（从未编辑过或超限为 `None`，序列化时省略）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumb: Option<String>,
}

/// 单张图全文。文件不存在时 `exists = false`、`content` 为空串（不报错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawioFile {
    pub file_name: String,
    pub exists: bool,
    /// 文件原始 XML 全文；解析在前端 / iframe 编辑器做。
    pub content: String,
    /// 文件修改时间（RFC 3339，UTC；`exists = false` 时为空串）。
    pub updated_at: String,
}

/// 保存入参：fileName 有值 = 原名覆盖（upsert）；空 = 按 title 派生并自动去重。
/// `title` 仅作为命名来源（drawio 文件无内部标题键），不写入文件内容；
/// `content` 为 mxfile XML 文本，空串按「空白图」处理（落最小合法 mxfile）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDrawioInput {
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub content: String,
}

/// 写入结果：最终文件名（冲突自动改名 / 空名派生后的真实落盘名）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteResult {
    pub file_name: String,
}

/// 删除结果：文件不存在时 `deleted = false`（幂等，不报错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub deleted: bool,
}

// ---------------------------------------------------------------------------
// 伴随元数据（`<stem>.drawio.meta.json`；drawio XML 内塞扩展键会被编辑器
// 保存时丢弃，故标签/状态/缩略图落伴随文件。照 sketches 的缺省沿用语义）
// ---------------------------------------------------------------------------

/// 允许的状态值（对齐前端 NoteStatus）。
pub const DRAWIO_STATUSES: &[&str] = &["draft", "archived"];
const DEFAULT_DRAWIO_STATUS: &str = "draft";
/// 列表返回 thumb 的上限（超过按 None 返回，防单张异常大图撑爆列表）。
const MAX_THUMB_BYTES: usize = 64 * 1024;

/// 伴随元数据文件磁盘形态（字段全部可缺省，解析失败视为无文件）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DrawioMetaFile {
    pub tags: Vec<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumb: Option<String>,
}

/// `drawio_meta_save` 入参：`None` 字段沿用伴随文件既有值（`Some(vec![])`
/// 允许显式清空 tags）；`thumb` 传 dataURL（截断为 `None` 即删除缩略图）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDrawioMetaInput {
    pub file_name: String,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub thumb: Option<String>,
}

// ---------------------------------------------------------------------------
// 文件名安全（照 sketches 移植，扩展名剥 `.drawio`）
// ---------------------------------------------------------------------------

/// 文件名安全过滤（禁 `/\:*?"<>|` 与控制字符、首尾空白、`.`/`..`、
/// Windows 保留设备名；结尾 `.drawio` 剥除避免双扩展名）。
///
/// 清洗后为空 → 返回 `DEFAULT_DOC_NAME`；含非法字符 → `Err(InvalidInput)`。
pub fn sanitize_file_name(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    // 容忍调用方把扩展名一起传来
    let trimmed = trimmed.strip_suffix(".drawio").unwrap_or(trimmed).trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_DOC_NAME.to_string());
    }
    for ch in trimmed.chars() {
        if FORBIDDEN_CHARS.contains(&ch) {
            return Err(AppError::InvalidInput(format!(
                "图名不能包含 \\ / : * ? \" < > | 等字符（命中「{ch}」）"
            )));
        }
        if ch.is_control() {
            return Err(AppError::InvalidInput("图名不能包含控制字符".to_string()));
        }
    }
    if trimmed == "." || trimmed == ".." {
        return Err(AppError::InvalidInput("图名不能是 . 或 ..".to_string()));
    }
    if RESERVED_NAMES
        .iter()
        .any(|n| n.eq_ignore_ascii_case(trimmed))
    {
        return Err(AppError::InvalidInput(format!(
            "图名「{trimmed}」是系统保留名，请更换"
        )));
    }
    Ok(trimmed.to_string())
}

/// Windows 文件系统大小写不敏感：仅大小写不同的两个名字指向同一文件。
fn same_stem(a: &str, b: &str) -> bool {
    #[cfg(target_os = "windows")]
    {
        a.eq_ignore_ascii_case(b)
    }
    #[cfg(not(target_os = "windows"))]
    {
        a == b
    }
}

/// 图文件路径：`<dir>/<stem>.drawio`。
fn doc_path(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.drawio"))
}

/// 目标名冲突时自动追加 `-2`、`-3`… 后缀；`skip` 供 rename 跳过自身
/// （按文件系统大小写敏感性比较）。
fn unique_file_name(dir: &Path, stem: &str, skip: Option<&str>) -> String {
    let mut candidate = stem.to_string();
    let mut n = 2;
    loop {
        let taken = doc_path(dir, &candidate).exists()
            && !skip.is_some_and(|old| same_stem(old, &candidate));
        if !taken {
            return candidate;
        }
        candidate = format!("{stem}-{n}");
        n += 1;
    }
}

/// 从目录项提取图 stem：仅接受 `<stem>.drawio`（`*.tmp` 天然不匹配）。
fn drawio_stem(file_name: &std::ffi::OsStr) -> Option<String> {
    let name = file_name.to_string_lossy();
    let stem = name.strip_suffix(".drawio")?;
    if stem.is_empty() {
        return None;
    }
    Some(stem.to_string())
}

// ---------------------------------------------------------------------------
// 伴随元数据读写
// ---------------------------------------------------------------------------

/// 伴随元数据路径：`<dir>/<stem>.drawio.meta.json`。
fn meta_path(dir: &Path, stem: &str) -> PathBuf {
    dir.join(format!("{stem}.drawio.meta.json"))
}

/// 读取伴随元数据；文件不存在或解析失败一律 `None`（容错兜底，不报错）。
fn read_meta_file(dir: &Path, stem: &str) -> Option<DrawioMetaFile> {
    let raw = fs::read_to_string(meta_path(dir, stem)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 原子写伴随元数据（tmp + fsync + replace）。
fn write_meta_file(dir: &Path, stem: &str, meta: &DrawioMetaFile) -> AppResult<()> {
    ensure_dir(dir)?;
    let path = meta_path(dir, stem);
    let tmp = dir.join(format!("{stem}.drawio.meta.json.tmp"));
    let payload = serde_json::to_string(meta).map_err(|err| AppError::Storage(err.to_string()))?;
    files::write_tmp_fsync(&tmp, &payload)?;
    files::replace_file(&tmp, &path)?;
    Ok(())
}

/// 合并 patch 到既有 meta：`None` 沿用、`Some` 覆盖（`Some(vec![])` = 清空 tags）。
fn merge_meta(existing: Option<DrawioMetaFile>, patch: &SaveDrawioMetaInput) -> DrawioMetaFile {
    let DrawioMetaFile { mut tags, status, mut thumb } = existing.unwrap_or_default();
    let mut status = if status.is_empty() {
        DEFAULT_DRAWIO_STATUS.to_string()
    } else {
        status
    };
    if let Some(value) = &patch.tags {
        tags = value.clone();
    }
    if let Some(value) = &patch.status {
        status = value.clone();
    }
    if let Some(value) = &patch.thumb {
        // 空串 = 显式删除缩略图（避免 None 语义被「沿用」占用后无法清除）
        thumb = if value.is_empty() { None } else { Some(value.clone()) };
    }
    DrawioMetaFile { tags, status, thumb }
}

/// 校验状态值域（对齐前端 NoteStatus）。
fn validate_status(status: &str) -> AppResult<()> {
    if DRAWIO_STATUSES.contains(&status) {
        Ok(())
    } else {
        Err(AppError::InvalidInput(format!(
            "状态只能是 {}（命中「{status}」）",
            DRAWIO_STATUSES.join(" / ")
        )))
    }
}

// ---------------------------------------------------------------------------
// XML 良构校验（design §1：手写轻量扫描器，替代 sketches 的 JSON 校验）
// ---------------------------------------------------------------------------

/// XML 名称的起始字符（宽松版：字母 / `_` / `:`，含非 ASCII 字母）。
fn xml_name_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || c == ':'
}

/// XML 名称的后续字符（宽松版：起始字符 + 数字 / `-` / `.`）。
fn xml_name_char(c: char) -> bool {
    xml_name_start(c) || c.is_numeric() || c == '-' || c == '.'
}

/// 在 `src[from..]` 中查找字符序列 `pat`，返回起始下标。
fn find_seq(src: &[char], from: usize, pat: &[char]) -> Option<usize> {
    if pat.is_empty() {
        return Some(from);
    }
    if src.len() < pat.len() || from + pat.len() > src.len() {
        return None;
    }
    (from..=src.len() - pat.len()).find(|&i| src[i..i + pat.len()] == *pat)
}

/// `src[i..]` 是否以 `pat` 开头。
fn chars_at(src: &[char], i: usize, pat: &[char]) -> bool {
    i + pat.len() <= src.len() && src[i..i + pat.len()] == *pat
}

/// 校验 `src[start..]` 处 `&` 开头的实体引用 / 字符引用，返回 `;` 之后的下标。
/// 接受 `&#十进制;`、`&#x十六进制;` 与 `[A-Za-z_][A-Za-z0-9._-]*` 形状的
/// 命名实体（自定义 DTD 实体不做声明核对——校验器刻意宽松，只拒绝
/// 明显损坏的引用，避免误伤合法文件）。
fn entity_end(src: &[char], start: usize) -> Result<usize, String> {
    let n = src.len();
    let mut j = start + 1;
    if j >= n {
        return Err(format!("位置 {start}：实体引用未闭合"));
    }
    if src[j] == '#' {
        j += 1;
        if j < n && (src[j] == 'x' || src[j] == 'X') {
            j += 1;
            let digits_start = j;
            while j < n && src[j].is_ascii_hexdigit() {
                j += 1;
            }
            if j == digits_start {
                return Err(format!("位置 {start}：十六进制字符引用缺少数字"));
            }
        } else {
            let digits_start = j;
            while j < n && src[j].is_ascii_digit() {
                j += 1;
            }
            if j == digits_start {
                return Err(format!("位置 {start}：字符引用缺少数字"));
            }
        }
    } else {
        if j >= n || !xml_name_start(src[j]) {
            return Err(format!(
                "位置 {start}：\"&\" 后不是合法的实体引用（应为 &amp; 等或 &#123;）"
            ));
        }
        while j < n && xml_name_char(src[j]) {
            j += 1;
        }
    }
    if j >= n || src[j] != ';' {
        return Err(format!("位置 {start}：实体引用缺少结尾 \";\""));
    }
    Ok(j + 1)
}

/// 从 `src[j]` 处（属性名起始）解析一个属性，返回属性结束后的下标。
fn parse_attribute(src: &[char], start: usize) -> Result<usize, String> {
    let n = src.len();
    let mut j = start;
    if j >= n || !xml_name_start(src[j]) {
        return Err(format!("位置 {j}：属性名缺失或非法"));
    }
    while j < n && xml_name_char(src[j]) {
        j += 1;
    }
    while j < n && src[j].is_whitespace() {
        j += 1;
    }
    if j >= n || src[j] != '=' {
        return Err(format!("位置 {j}：属性缺少 \"=\""));
    }
    j += 1;
    while j < n && src[j].is_whitespace() {
        j += 1;
    }
    if j >= n || (src[j] != '"' && src[j] != '\'') {
        return Err(format!("位置 {j}：属性值必须用引号包裹"));
    }
    let quote = src[j];
    j += 1;
    loop {
        if j >= n {
            return Err(format!("位置 {start}：属性值未闭合"));
        }
        let c = src[j];
        if c == quote {
            return Ok(j + 1);
        }
        if c == '<' {
            return Err(format!("位置 {j}：属性值中不允许 \"<\""));
        }
        if c == '&' {
            j = entity_end(src, j)?;
            continue;
        }
        j += 1;
    }
}

/// 跳过 `<!DOCTYPE ...>`（可含 `[...]` 内部子集），返回 `>` 之后的下标。
fn doctype_end(src: &[char], start: usize) -> Option<usize> {
    let n = src.len();
    let mut j = start;
    let mut bracket_depth = 0i32;
    while j < n {
        match src[j] {
            '[' => bracket_depth += 1,
            ']' => bracket_depth -= 1,
            '>' if bracket_depth <= 0 => return Some(j + 1),
            _ => {}
        }
        j += 1;
    }
    None
}

/// 轻量 XML 良构校验：能否被 XML 解析器接受（design §1）。
///
/// 检查项：唯一根元素、开始/闭合标签配对（区分大小写）、自闭合标签、
/// 属性名与引号配对（值内禁 `<`、禁裸 `&`）、实体引用形状、
/// 注释 / CDATA / 处理指令 / DOCTYPE 闭合、文本中禁 `]]>`。
///
/// 对非 ASCII 名称、自定义实体等刻意宽松——校验失败即拒绝写入用户文件，
/// 宁可放过轻微不规范也不误伤合法 mxfile。空串由调用方按空白图处理。
pub fn validate_xml(input: &str) -> Result<(), String> {
    let s = input.trim_start_matches('\u{feff}').trim();
    let src: Vec<char> = s.chars().collect();
    let n = src.len();
    let mut i = 0usize;
    let mut stack: Vec<String> = Vec::new();
    let mut root_count = 0usize;

    while i < n {
        match src[i] {
            '<' => {
                if i + 1 >= n {
                    return Err(format!("位置 {i}：\"<\" 后内容缺失"));
                }
                match src[i + 1] {
                    '?' => {
                        // 处理指令 / XML 声明
                        let Some(end) = find_seq(&src, i + 2, &['?', '>']) else {
                            return Err(format!("位置 {i}：处理指令未闭合"));
                        };
                        i = end + 2;
                    }
                    '!' if chars_at(&src, i + 2, &['-', '-']) => {
                        // 注释：体内不允许出现连续连字符 "--"（XML 规范）
                        let body_start = i + 4;
                        let Some(end) = find_seq(&src, body_start, &['-', '-', '>']) else {
                            return Err(format!("位置 {i}：注释未闭合"));
                        };
                        let body = &src[body_start..end];
                        for w in body.windows(2) {
                            if w == ['-', '-'] {
                                return Err(format!(
                                    "位置 {i}：注释体内不允许出现连续连字符 \"--\""
                                ));
                            }
                        }
                        i = end + 3;
                    }
                    '!' if chars_at(
                        &src,
                        i + 2,
                        &['[', 'C', 'D', 'A', 'T', 'A', '['],
                    ) =>
                    {
                        // CDATA 段：体内内容不做标记解析
                        let body_start = i + 9;
                        let Some(end) = find_seq(&src, body_start, &[']', ']', '>']) else {
                            return Err(format!("位置 {i}：CDATA 段未闭合"));
                        };
                        i = end + 3;
                    }
                    '!' => {
                        // DOCTYPE（正常 drawio 文件不含；跳过即可）
                        let Some(end) = doctype_end(&src, i) else {
                            return Err(format!("位置 {i}：DOCTYPE 声明未闭合"));
                        };
                        i = end;
                    }
                    '/' => {
                        // 闭合标签 </name>
                        let mut j = i + 2;
                        let name_start = j;
                        while j < n && xml_name_char(src[j]) {
                            j += 1;
                        }
                        let name: String = src[name_start..j].iter().collect();
                        if name.is_empty() {
                            return Err(format!("位置 {i}：闭合标签缺少元素名"));
                        }
                        while j < n && src[j].is_whitespace() {
                            j += 1;
                        }
                        if j >= n || src[j] != '>' {
                            return Err(format!("位置 {i}：闭合标签 </{name}> 未以 \">\" 结束"));
                        }
                        let Some(top) = stack.pop() else {
                            return Err(format!("位置 {i}：多余的闭合标签 </{name}>"));
                        };
                        if top != name {
                            return Err(format!(
                                "位置 {i}：闭合标签 </{name}> 与打开的 <{top}> 不匹配"
                            ));
                        }
                        i = j + 1;
                    }
                    _ => {
                        // 开始标签 <name ...> 或 <name ... />
                        let mut j = i + 1;
                        if j >= n || !xml_name_start(src[j]) {
                            return Err(format!("位置 {i}：元素名缺失或非法"));
                        }
                        let name_start = j;
                        while j < n && xml_name_char(src[j]) {
                            j += 1;
                        }
                        let name: String = src[name_start..j].iter().collect();
                        let self_closing;
                        loop {
                            while j < n && src[j].is_whitespace() {
                                j += 1;
                            }
                            if j >= n {
                                return Err(format!("位置 {i}：标签 <{name}> 未闭合"));
                            }
                            match src[j] {
                                '>' => {
                                    self_closing = false;
                                    j += 1;
                                    break;
                                }
                                '/' => {
                                    j += 1;
                                    if j >= n || src[j] != '>' {
                                        return Err(format!("位置 {i}：自闭合标签 <{name}/> 缺少 \">\""));
                                    }
                                    self_closing = true;
                                    j += 1;
                                    break;
                                }
                                _ => {
                                    j = parse_attribute(&src, j)?;
                                }
                            }
                        }
                        if stack.is_empty() {
                            root_count += 1;
                            if root_count > 1 {
                                return Err("XML 必须恰有一个根元素".to_string());
                            }
                        }
                        if !self_closing {
                            stack.push(name);
                        }
                        i = j;
                    }
                }
            }
            '&' => {
                i = entity_end(&src, i)?;
            }
            ']' if chars_at(&src, i, &[']', ']', '>']) => {
                return Err(format!("位置 {i}：文本内容中不允许出现 \"]]>\""));
            }
            _ => {
                i += 1;
            }
        }
    }

    if let Some(top) = stack.last() {
        return Err(format!("存在未闭合的元素 <{top}>"));
    }
    if root_count == 0 {
        return Err("缺少根元素（不是合法的 XML 文档）".to_string());
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

/// 惰性创建 drawio 目录（库打开 / 切换 / 重置与写入前调用）。
pub fn ensure_dir(dir: &Path) -> AppResult<()> {
    fs::create_dir_all(dir)?;
    Ok(())
}

fn system_time_to_iso(t: std::io::Result<std::time::SystemTime>) -> Option<String> {
    let ts = t.ok()?;
    let dt: chrono::DateTime<chrono::Utc> = ts.into();
    Some(dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// 读取文件大小（取不到按 0 兜底）。
fn read_file_size(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

/// 读取创建 / 修改时间（created 取 birthtime，平台不支持时回退修改时间）。
fn read_doc_timestamps(path: &Path) -> (String, String) {
    let updated_at = system_time_to_iso(fs::metadata(path).and_then(|m| m.modified()))
        .unwrap_or_default();
    let created_at = system_time_to_iso(fs::metadata(path).and_then(|m| m.created()))
        .unwrap_or_else(|| updated_at.clone());
    (created_at, updated_at)
}

/// 列出全部图（按 updatedAt 降序，同刻按文件名升序）；
/// 只统计顶层 `*.drawio` 文件，跳过子目录与非 drawio 文件（含 `*.tmp`）。
pub fn list_drawios(dir: &Path) -> AppResult<Vec<DrawioMeta>> {
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(stem) = drawio_stem(entry.file_name().as_os_str()) else {
            continue;
        };
        let size_bytes = read_file_size(&path);
        let (created_at, updated_at) = read_doc_timestamps(&path);
        let meta = read_meta_file(dir, &stem);
        // thumb 超限按 None 返回（单张异常大图不撑爆列表）
        let thumb = meta
            .as_ref()
            .and_then(|m| m.thumb.clone())
            .filter(|data| data.len() <= MAX_THUMB_BYTES);
        out.push(DrawioMeta {
            file_name: stem,
            size_bytes,
            updated_at,
            created_at,
            tags: meta.as_ref().map(|m| m.tags.clone()).unwrap_or_default(),
            status: meta
                .as_ref()
                .map(|m| m.status.clone())
                .unwrap_or_else(|| DEFAULT_DRAWIO_STATUS.to_string()),
            thumb,
        });
    }
    out.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.file_name.cmp(&b.file_name))
    });
    Ok(out)
}

/// 读取单张图全文：不存在 → `exists: false` + 空 content（不报错，照 diary）。
pub fn get_drawio(dir: &Path, file_name: &str) -> AppResult<DrawioFile> {
    let stem = sanitize_file_name(file_name)?;
    let path = doc_path(dir, &stem);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DrawioFile {
                file_name: stem,
                exists: false,
                content: String::new(),
                updated_at: String::new(),
            });
        }
        Err(err) => return Err(AppError::Io(err)),
    };
    let (_, updated_at) = read_doc_timestamps(&path);
    Ok(DrawioFile {
        file_name: stem,
        exists: true,
        content: raw,
        updated_at,
    })
}

/// 最小合法空白图（mxfile 首页骨架，供 drawio embed 协议直接 load）。
fn compose_empty_mxfile() -> String {
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let id = uuid::Uuid::new_v4();
    format!(
        "<mxfile host=\"QYNote\" modified=\"{now}\" agent=\"QYNote\" \
         version=\"24.7.17\" type=\"device\">\n  \
         <diagram id=\"{id}\" name=\"页-1\">\n    \
         <mxGraphModel dx=\"800\" dy=\"600\" grid=\"1\" gridSize=\"10\" \
         guides=\"1\" tooltips=\"1\" connect=\"1\" arrows=\"1\" fold=\"1\" \
         page=\"1\" pageScale=\"1\" pageWidth=\"850\" pageHeight=\"1100\" \
         math=\"0\" shadow=\"0\">\n      \
         <root>\n        \
         <mxCell id=\"0\" />\n        \
         <mxCell id=\"1\" parent=\"0\" />\n      \
         </root>\n    \
         </mxGraphModel>\n  \
         </diagram>\n\
         </mxfile>\n"
    )
}

/// 保存图（upsert）：fileName 有值 → 原名覆盖；空 → 按 title 派生并自动去重。
/// `content` 为 XML 文本（写入严格：非空必须 XML 良构，否则 `InvalidInput`）；
/// 空串按「空白图」处理，落最小合法 mxfile。返回最终文件名。
pub fn save_drawio(dir: &Path, input: &SaveDrawioInput) -> AppResult<WriteResult> {
    let title = input.title.trim();
    let stem = if input.file_name.trim().is_empty() {
        let base = sanitize_file_name(title)?;
        unique_file_name(dir, &base, None)
    } else {
        sanitize_file_name(&input.file_name)?
    };
    let trimmed = input.content.trim();
    let content = if trimmed.is_empty() {
        compose_empty_mxfile()
    } else {
        validate_xml(trimmed)
            .map_err(|msg| AppError::InvalidInput(format!("绘图内容不是合法的 XML：{msg}")))?;
        trimmed.to_string()
    };
    write_drawio_raw(dir, &stem, &content)?;
    Ok(WriteResult { file_name: stem })
}

/// 删除图；文件不存在返回 `deleted: false`（幂等）。伴随元数据尽力删除
/// （失败仅日志，不改变主文件删除结果）。
pub fn delete_drawio(dir: &Path, file_name: &str) -> AppResult<DeleteResult> {
    let stem = sanitize_file_name(file_name)?;
    match fs::remove_file(doc_path(dir, &stem)) {
        Ok(()) => {
            if let Err(err) = fs::remove_file(meta_path(dir, &stem)) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    log::warn!("删除伴随元数据失败（{stem}）: {err}");
                }
            }
            Ok(DeleteResult { deleted: true })
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(DeleteResult { deleted: false })
        }
        Err(err) => Err(AppError::Io(err)),
    }
}

/// 保存伴随元数据（合并语义：`None` 沿用既有值，`Some` 覆盖）。
/// 主文件必须存在，否则 `InvalidInput`。返回最终文件名。
pub fn save_drawio_meta(dir: &Path, input: &SaveDrawioMetaInput) -> AppResult<WriteResult> {
    let stem = sanitize_file_name(&input.file_name)?;
    if !doc_path(dir, &stem).is_file() {
        return Err(AppError::InvalidInput(format!("绘图文件不存在: {stem}")));
    }
    let status = input
        .status
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(status) = &status {
        validate_status(status)?;
    }
    let patch = SaveDrawioMetaInput {
        file_name: stem.clone(),
        tags: input.tags.clone(),
        status,
        thumb: input.thumb.clone(),
    };
    let merged = merge_meta(read_meta_file(dir, &stem), &patch);
    write_meta_file(dir, &stem, &merged)?;
    Ok(WriteResult { file_name: stem })
}

/// 重命名：读旧文件 → 原样写新文件（冲突自动 `-2`，跳过自身）→ 删旧。
/// 内容零改动（不做 XML 校验——改名是文件操作，磁盘内容好坏不影响）。
/// 返回最终文件名。
pub fn rename_drawio(dir: &Path, file_name: &str, new_title: &str) -> AppResult<WriteResult> {
    let old_stem = sanitize_file_name(file_name)?;
    let base = sanitize_file_name(new_title.trim())?;
    let old_path = doc_path(dir, &old_stem);
    let raw = fs::read_to_string(&old_path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => AppError::Storage(format!("绘图文件不存在: {old_stem}")),
        _ => AppError::Io(err),
    })?;

    if same_stem(&base, &old_stem) {
        // 改名到自身（含 Windows 大小写改名，指向同一文件）：内容不动直接返回
        return Ok(WriteResult { file_name: old_stem });
    }

    let new_stem = unique_file_name(dir, &base, Some(&old_stem));
    write_drawio_raw(dir, &new_stem, &raw)?;
    // 伴随元数据跟随改名（无则跳过；覆盖新名既有伴随文件——新名此前不存在，
    // unique_file_name 已保证）
    let old_meta = meta_path(dir, &old_stem);
    if old_meta.is_file() {
        if let Err(err) = fs::rename(&old_meta, meta_path(dir, &new_stem)) {
            log::warn!("伴随元数据改名失败（{old_stem} → {new_stem}）: {err}");
        }
    }
    // 走到这里新旧文件必然不同（大小写改名已在上方按同一文件短路）；
    // NotFound 容忍极端竞态（旧文件已被并发清理）
    if let Err(err) = fs::remove_file(&old_path) {
        if err.kind() != std::io::ErrorKind::NotFound {
            return Err(AppError::Io(err));
        }
    }
    Ok(WriteResult { file_name: new_stem })
}

// ---------------------------------------------------------------------------
// 内部：原子写
// ---------------------------------------------------------------------------

/// 原子写图文件（tmp + fsync + replace，Windows 安全）。
fn write_drawio_raw(dir: &Path, stem: &str, content: &str) -> AppResult<()> {
    ensure_dir(dir)?;
    let path = doc_path(dir, stem);
    let tmp = dir.join(format!("{stem}.drawio.tmp"));
    files::write_tmp_fsync(&tmp, content)?;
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
        let path = guard.path().join("drawio");
        Dir {
            _guard: guard,
            path,
        }
    }

    fn read_raw(dir: &Dir, stem: &str) -> String {
        fs::read_to_string(doc_path(&dir.path, stem)).unwrap()
    }

    /// 合法 mxfile 样例（含一个元素）。
    fn sample_mxfile(cell_value: &str) -> String {
        format!(
            r#"<mxfile host="app.diagrams.net" modified="2026-12-08T00:00:00.000Z" agent="test" version="24.7.17" type="device">
  <diagram id="d1" name="页-1">
    <mxGraphModel dx="800" dy="600" grid="1" gridSize="10" page="1" pageWidth="850" pageHeight="1100">
      <root>
        <mxCell id="0" />
        <mxCell id="1" parent="0" />
        <mxCell id="2" value="{cell_value}" style="rounded=0;" vertex="1" parent="1">
          <mxGeometry x="100" y="80" width="120" height="60" as="geometry" />
        </mxCell>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>"#
        )
    }

    // ---- 文件名过滤 ----
    #[test]
    fn sanitize_rejects_forbidden_and_reserved_names() {
        for bad in [
            "a/b", "a\\b", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b",
        ] {
            let err = sanitize_file_name(bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        for bad in ["CON", "con", "Com1", "NUL", "lpt9"] {
            let err = sanitize_file_name(bad).unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        for bad in [".", ".."] {
            assert!(sanitize_file_name(bad).is_err(), "{bad}");
        }
        assert!(matches!(
            sanitize_file_name("含\u{7}控制符").unwrap_err(),
            AppError::InvalidInput(_)
        ));
    }

    #[test]
    fn sanitize_trims_and_applies_fallback_and_drawio_suffix() {
        assert_eq!(sanitize_file_name("  架构图  ").unwrap(), "架构图");
        assert_eq!(sanitize_file_name("\t系统 v1\t").unwrap(), "系统 v1");
        // 结尾 .drawio 剥除，避免双扩展名
        assert_eq!(sanitize_file_name("架构图.drawio").unwrap(), "架构图");
        // 清洗后为空 → 兜底名
        assert_eq!(sanitize_file_name("   ").unwrap(), DEFAULT_DOC_NAME);
        assert_eq!(sanitize_file_name(".drawio").unwrap(), DEFAULT_DOC_NAME);
        assert_eq!(sanitize_file_name("a b-c").unwrap(), "a b-c");
    }

    // ---- XML 良构校验矩阵（design §4）----
    #[test]
    fn validate_xml_accepts_valid_documents() {
        // 标准 mxfile（多页 + XML 声明 + 注释 + 实体 + 自闭合）
        validate_xml(&sample_mxfile("登录 &lt;-&gt; 校验")).unwrap();
        // XML 声明 + 多 diagram 页
        validate_xml(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<mxfile host="QYNote">
  <!-- 注释 -->
  <diagram id="a" name="页 1"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram>
  <diagram id="b" name="页 2"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram>
</mxfile>"#,
        )
        .unwrap();
        // 裸 mxGraphModel（无 mxfile 包装）也是合法输入
        validate_xml(r#"<mxGraphModel><root><mxCell id="0"/></root></mxGraphModel>"#).unwrap();
        // 压缩页内容（base64 文本）
        validate_xml(
            r#"<mxfile><diagram id="c" compressed="1">VPndN9owEP0</diagram></mxfile>"#,
        )
        .unwrap();
        // CDATA 段内容不做标记解析
        validate_xml(
            r#"<mxfile><diagram><![CDATA[<not_a_tag> & <raw>]]></diagram></mxfile>"#,
        )
        .unwrap();
        // 处理指令 + 单引号属性 + 十六进制字符引用
        validate_xml(
            r#"<mxfile><?custom instruction? here?><a x='1' b="&#x41;&#65;&amp;"/></mxfile>"#,
        )
        .unwrap();
        // DOCTYPE（含内部子集）跳过
        validate_xml(
            r#"<!DOCTYPE mxfile SYSTEM "mxfile.dtd" [<!ENTITY logo "L">]>
<mxfile><diagram name="&logo;"/></mxfile>"#,
        )
        .unwrap();
        // 标签间空白 / 首尾空白 / BOM 容忍
        validate_xml("  <mxfile>  <diagram/>  </mxfile>  ").unwrap();
        validate_xml("\u{feff}<mxfile/>").unwrap();
    }

    #[test]
    fn validate_xml_rejects_malformed_documents() {
        // 未闭合标签
        assert!(validate_xml("<mxfile><diagram></mxfile>").is_err());
        // 闭合标签大小写不匹配
        assert!(validate_xml("<mxFile></mxfile>").is_err());
        // 多余闭合
        assert!(validate_xml("<a/></b>").is_err());
        // 多个根元素
        assert!(validate_xml("<a/><b/>").is_err());
        // 无根元素（非 XML 的 JSON）
        assert!(validate_xml(r#"{"type":"excalidraw"}"#).is_err());
        assert!(validate_xml("[1,2,3]").is_err());
        // 含伪标签的 JSON
        assert!(validate_xml(r#"{"a":"<b>"}"#).is_err());
        // 文本中裸 &
        assert!(validate_xml("<a>黑 & 白</a>").is_err());
        // 实体引用缺结尾分号
        assert!(validate_xml("<a>&amp</a>").is_err());
        // 属性值缺引号
        assert!(validate_xml("<a b=1/>").is_err());
        // 属性值内 <
        assert!(validate_xml("<a b=\"<x>\"/>").is_err());
        // 注释未闭合 / 注释内 --
        assert!(validate_xml("<a><!-- 截断</a>").is_err());
        assert!(validate_xml("<a><!-- 含 -- 双连字符 --></a>").is_err());
        // CDATA 未闭合
        assert!(validate_xml("<a><![CDATA[oops</a>").is_err());
        // 文本中 ]]>
        assert!(validate_xml("<a>x]]></a>").is_err());
        // 元素名缺失
        assert!(validate_xml("<a><1abc/></a>").is_err());
        assert!(validate_xml("<").is_err());
        // 处理指令未闭合
        assert!(validate_xml("<a><?pi</a>").is_err());
    }

    // ---- save（upsert）与空白图兜底 ----
    #[test]
    fn save_with_empty_content_writes_minimal_mxfile_and_dedupes() {
        let dir = temp_dir();
        let first = save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: String::new(),
                title: "架构图".to_string(),
                content: String::new(),
            },
        )
        .unwrap();
        assert_eq!(first.file_name, "架构图");
        let raw = read_raw(&dir, "架构图");
        assert!(raw.starts_with("<mxfile"), "空内容落最小 mxfile: {raw}");
        assert!(raw.contains("<diagram id="));
        assert!(raw.contains("<mxGraphModel"));
        assert!(raw.contains("<mxCell id=\"0\""));

        let second = save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: String::new(),
                title: "架构图".to_string(),
                content: String::new(),
            },
        )
        .unwrap();
        assert_eq!(second.file_name, "架构图-2", "同名新建应自动 -2");

        // 空 title + 空 fileName → 兜底名
        let unnamed = save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: String::new(),
                title: String::new(),
                content: String::new(),
            },
        )
        .unwrap();
        assert_eq!(unnamed.file_name, DEFAULT_DOC_NAME);
    }

    #[test]
    fn save_with_file_name_overwrites_existing() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "图".to_string(),
                title: "图".to_string(),
                content: sample_mxfile("A"),
            },
        )
        .unwrap();

        // upsert：同名覆盖，元素更新，不产生 -2
        let result = save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "图".to_string(),
                title: "图".to_string(),
                content: sample_mxfile("B"),
            },
        )
        .unwrap();
        assert_eq!(result.file_name, "图");
        assert_eq!(list_drawios(&dir.path).unwrap().len(), 1);
        assert!(read_raw(&dir, "图").contains("value=\"B\""));
    }

    #[test]
    fn save_rejects_invalid_xml_and_forbidden_names() {
        let dir = temp_dir();

        // 非法 XML 拒绝（对位 sketches 的坏 JSON 拒绝）
        for bad in ["不是 XML", "{\"json\":true}", "<a><b></a>"] {
            let err = save_drawio(
                &dir.path,
                &SaveDrawioInput {
                    file_name: "图".to_string(),
                    title: "图".to_string(),
                    content: bad.to_string(),
                },
            )
            .unwrap_err();
            assert!(matches!(err, AppError::InvalidInput(_)), "{bad}");
        }
        assert!(!doc_path(&dir.path, "图").exists(), "失败不落盘");

        // 非法文件名拒绝
        let err = save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "坏/名字".to_string(),
                title: "x".to_string(),
                content: sample_mxfile("A"),
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
    }

    #[test]
    fn save_with_empty_file_name_derives_from_title_and_dedupes() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: String::new(),
                title: "流程".to_string(),
                content: sample_mxfile("A"),
            },
        )
        .unwrap();
        let result = save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: String::new(),
                title: "流程".to_string(),
                content: sample_mxfile("B"),
            },
        )
        .unwrap();
        assert_eq!(
            result.file_name, "流程-2",
            "空 fileName 按 title 派生并去重"
        );
    }

    // ---- list / get ----
    #[test]
    fn list_is_sorted_by_updated_at_desc_and_skips_non_drawio() {
        let dir = temp_dir();
        assert!(list_drawios(&dir.path).unwrap().is_empty(), "目录缺失返回空");
        fs::create_dir_all(&dir.path).unwrap();

        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "早图".to_string(),
                title: "早图".to_string(),
                content: sample_mxfile("A"),
            },
        )
        .unwrap();
        // 保证 mtime 有可见差异
        std::thread::sleep(std::time::Duration::from_millis(50));
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "晚图".to_string(),
                title: "晚图".to_string(),
                content: sample_mxfile("B"),
            },
        )
        .unwrap();

        fs::write(dir.path.join("草稿.drawio.tmp"), "临时").unwrap();
        fs::write(dir.path.join("说明.txt"), "非绘图").unwrap();

        let list = list_drawios(&dir.path).unwrap();
        assert_eq!(
            list.iter()
                .map(|m| m.file_name.as_str())
                .collect::<Vec<_>>(),
            vec!["晚图", "早图"],
            "按 updatedAt 降序，排除 tmp 与非 drawio"
        );
        for item in &list {
            assert!(item.size_bytes > 0, "size_bytes 应反映文件大小");
            assert!(
                chrono::DateTime::parse_from_rfc3339(&item.updated_at).is_ok(),
                "updated_at 应为 RFC 3339：{}",
                item.updated_at
            );
        }
    }

    #[test]
    fn get_returns_raw_content_and_exists_false_when_missing() {
        let dir = temp_dir();
        let raw = sample_mxfile("A");
        fs::create_dir_all(&dir.path).unwrap();
        fs::write(doc_path(&dir.path, "架构图"), &raw).unwrap();

        let got = get_drawio(&dir.path, "架构图").unwrap();
        assert!(got.exists);
        assert_eq!(got.file_name, "架构图");
        assert_eq!(got.content, raw, "content 为文件原文");
        assert!(chrono::DateTime::parse_from_rfc3339(&got.updated_at).is_ok());

        // 不存在 → exists:false，不报错（照 diary 先例）
        let missing = get_drawio(&dir.path, "不存在").unwrap();
        assert!(!missing.exists);
        assert_eq!(missing.content, "");
        assert_eq!(missing.updated_at, "");

        // 路径穿越被文件名过滤拦截
        assert!(matches!(
            get_drawio(&dir.path, "../escape").unwrap_err(),
            AppError::InvalidInput(_)
        ));

        // 删除后再 get → exists:false
        delete_drawio(&dir.path, "架构图").unwrap();
        assert!(!get_drawio(&dir.path, "架构图").unwrap().exists);
    }

    // ---- delete ----
    #[test]
    fn delete_reports_idempotent_result() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "待删".to_string(),
                title: "待删".to_string(),
                content: sample_mxfile("A"),
            },
        )
        .unwrap();
        assert!(delete_drawio(&dir.path, "待删").unwrap().deleted);
        assert!(!delete_drawio(&dir.path, "待删").unwrap().deleted);
        assert!(!doc_path(&dir.path, "待删").exists());
    }

    // ---- rename ----
    #[test]
    fn rename_moves_file_and_keeps_content_verbatim() {
        let dir = temp_dir();
        let raw = sample_mxfile("A");
        fs::create_dir_all(&dir.path).unwrap();
        fs::write(doc_path(&dir.path, "旧名"), &raw).unwrap();

        let result = rename_drawio(&dir.path, "旧名", "新名").unwrap();
        assert_eq!(result.file_name, "新名");
        assert!(!doc_path(&dir.path, "旧名").exists(), "旧文件应删除");
        assert_eq!(read_raw(&dir, "新名"), raw, "内容原样保留");
        assert_eq!(list_drawios(&dir.path).unwrap().len(), 1);
    }

    #[test]
    fn rename_conflicting_target_gets_suffix() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "甲".to_string(),
                title: "甲".to_string(),
                content: sample_mxfile("A"),
            },
        )
        .unwrap();
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "乙".to_string(),
                title: "乙".to_string(),
                content: sample_mxfile("B"),
            },
        )
        .unwrap();

        let result = rename_drawio(&dir.path, "乙", "甲").unwrap();
        assert_eq!(result.file_name, "甲-2", "目标冲突自动 -2");
        assert!(
            !doc_path(&dir.path, "乙").exists(),
            "旧文件删除（内容已迁移）"
        );
        // updatedAt 降序：甲-2 由改名刚写入，mtime 最新，排在最前
        assert_eq!(
            list_drawios(&dir.path)
                .unwrap()
                .iter()
                .map(|m| m.file_name.as_str())
                .collect::<Vec<_>>(),
            vec!["甲-2", "甲"]
        );
        assert!(read_raw(&dir, "甲-2").contains("value=\"B\""), "乙 的内容迁到 甲-2");
    }

    #[test]
    fn rename_to_self_is_noop() {
        let dir = temp_dir();
        let raw = sample_mxfile("A");
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "同名".to_string(),
                title: "同名".to_string(),
                content: raw.clone(),
            },
        )
        .unwrap();
        let result = rename_drawio(&dir.path, "同名", "同名").unwrap();
        assert_eq!(result.file_name, "同名");
        assert_eq!(read_raw(&dir, "同名"), raw);
        assert_eq!(list_drawios(&dir.path).unwrap().len(), 1);
    }

    #[test]
    fn rename_missing_source_errors_and_bad_title_rejected() {
        let dir = temp_dir();
        let err = rename_drawio(&dir.path, "不存在", "新名").unwrap_err();
        assert!(matches!(err, AppError::Storage(_)));
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "甲".to_string(),
                title: "甲".to_string(),
                content: sample_mxfile("A"),
            },
        )
        .unwrap();
        let err = rename_drawio(&dir.path, "甲", "坏/名").unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)));
        assert!(doc_path(&dir.path, "甲").exists(), "失败不改原文件");

        // 损坏 XML 的磁盘文件仍可改名（纯文件迁移，不做内容校验）
        fs::write(doc_path(&dir.path, "损坏"), "<a><b></a>").unwrap();
        let result = rename_drawio(&dir.path, "损坏", "修复").unwrap();
        assert_eq!(result.file_name, "修复");
    }

    // ---- 原子写与目录惰性创建 ----
    #[test]
    fn write_creates_missing_dir_and_leaves_no_tmp_behind() {
        let dir = temp_dir();
        assert!(!dir.path.exists());
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "惰性建目录".to_string(),
                title: "惰性建目录".to_string(),
                content: String::new(),
            },
        )
        .unwrap();
        assert!(dir.path.is_dir());
        let leftovers: Vec<String> = fs::read_dir(&dir.path)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留 tmp: {leftovers:?}");
    }

    // ---- 全链路：保存 → 列表 → 读取 → 覆盖 → 改名 → 删除 ----
    #[test]
    fn full_chain_save_list_get_rename_delete() {
        let dir = temp_dir();
        assert!(list_drawios(&dir.path).unwrap().is_empty(), "目录缺失返回空");

        // 新建（空内容 = 空白图）
        let created = save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: String::new(),
                title: "全链路图".to_string(),
                content: String::new(),
            },
        )
        .unwrap();
        assert_eq!(created.file_name, "全链路图");

        // 列表可见
        let list = list_drawios(&dir.path).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].file_name, "全链路图");
        assert!(list[0].size_bytes > 0);

        // 覆盖保存（写入真实 mxfile 内容）
        save_drawio(
            &dir.path,
            &SaveDrawioInput {
                file_name: "全链路图".to_string(),
                title: "全链路图".to_string(),
                content: sample_mxfile("数据库"),
            },
        )
        .unwrap();
        let got = get_drawio(&dir.path, "全链路图").unwrap();
        assert!(got.exists);
        assert!(got.content.contains("数据库"), "覆盖后内容更新");
        assert!(got.content.contains("mxGraphModel"), "XML 结构保留");

        // 改名（内容原样保留）
        let renamed = rename_drawio(&dir.path, "全链路图", "改名图").unwrap();
        assert_eq!(renamed.file_name, "改名图");
        assert_eq!(list_drawios(&dir.path).unwrap().len(), 1);
        let got = get_drawio(&dir.path, "改名图").unwrap();
        assert!(got.content.contains("数据库"));

        // 删除（幂等）
        assert!(delete_drawio(&dir.path, "改名图").unwrap().deleted);
        assert!(!delete_drawio(&dir.path, "改名图").unwrap().deleted);
        assert!(list_drawios(&dir.path).unwrap().is_empty());
    }

    // -----------------------------------------------------------------------
    // 伴随元数据（design：tags/status/thumb 缺省沿用；rename/delete 级联）
    // -----------------------------------------------------------------------

    fn meta(dir: &Dir, stem: &str) -> (Vec<String>, String, Option<String>) {
        let items = list_drawios(&dir.path).unwrap();
        let item = items.iter().find(|m| m.file_name == stem).expect("条目应存在");
        (item.tags.clone(), item.status.clone(), item.thumb.clone())
    }

    #[test]
    fn meta_defaults_without_sidecar() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput { file_name: String::new(), title: "无元数据".into(), content: sample_mxfile("x") },
        )
        .unwrap();
        assert_eq!(meta(&dir, "无元数据"), (vec![], "draft".into(), None));
    }

    #[test]
    fn meta_save_merges_and_persists() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput { file_name: String::new(), title: "图甲".into(), content: sample_mxfile("x") },
        )
        .unwrap();
        save_drawio_meta(
            &dir.path,
            &SaveDrawioMetaInput {
                file_name: "图甲".into(),
                tags: Some(vec!["架构".into()]),
                status: Some("archived".into()),
                thumb: Some("data:image/png;base64,QUJD".into()),
            },
        )
        .unwrap();
        assert_eq!(
            meta(&dir, "图甲"),
            (vec!["架构".to_string()], "archived".into(), Some("data:image/png;base64,QUJD".into()))
        );

        // None 沿用、Some([]) 清空 tags、Some("") 清空 thumb
        save_drawio_meta(
            &dir.path,
            &SaveDrawioMetaInput { file_name: "图甲".into(), tags: Some(vec![]), status: None, thumb: Some(String::new()) },
        )
        .unwrap();
        assert_eq!(meta(&dir, "图甲"), (vec![], "archived".into(), None));
    }

    #[test]
    fn meta_save_rejects_missing_doc_and_bad_status() {
        let dir = temp_dir();
        let err = save_drawio_meta(
            &dir.path,
            &SaveDrawioMetaInput {
                file_name: "不存在".into(),
                tags: Some(vec![]),
                status: None,
                thumb: None,
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)), "主文件缺失应 InvalidInput");
        save_drawio(
            &dir.path,
            &SaveDrawioInput { file_name: String::new(), title: "图乙".into(), content: sample_mxfile("x") },
        )
        .unwrap();
        let err = save_drawio_meta(
            &dir.path,
            &SaveDrawioMetaInput {
                file_name: "图乙".into(),
                tags: None,
                status: Some("done".into()),
                thumb: None,
            },
        )
        .unwrap_err();
        assert!(matches!(err, AppError::InvalidInput(_)), "非法状态应 InvalidInput");
    }

    #[test]
    fn meta_corrupt_sidecar_falls_back_to_defaults() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput { file_name: String::new(), title: "图丙".into(), content: sample_mxfile("x") },
        )
        .unwrap();
        fs::write(
            meta_path(&dir.path, "图丙"),
            "{ not valid json",
        )
        .unwrap();
        assert_eq!(meta(&dir, "图丙"), (vec![], "draft".into(), None));
    }

    #[test]
    fn meta_thumb_over_limit_returns_none() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput { file_name: String::new(), title: "大图".into(), content: sample_mxfile("x") },
        )
        .unwrap();
        let huge = format!("data:image/png;base64,{}", "A".repeat(64 * 1024 + 1));
        save_drawio_meta(
            &dir.path,
            &SaveDrawioMetaInput {
                file_name: "大图".into(),
                tags: None,
                status: None,
                thumb: Some(huge),
            },
        )
        .unwrap();
        assert_eq!(meta(&dir, "大图").2, None, "超限 thumb 列表返回 None");
    }

    #[test]
    fn meta_cascades_with_rename_and_delete() {
        let dir = temp_dir();
        save_drawio(
            &dir.path,
            &SaveDrawioInput { file_name: String::new(), title: "原图".into(), content: sample_mxfile("x") },
        )
        .unwrap();
        save_drawio_meta(
            &dir.path,
            &SaveDrawioMetaInput {
                file_name: "原图".into(),
                tags: Some(vec!["标签".into()]),
                status: Some("archived".into()),
                thumb: Some("data:image/png;base64,QQ==".into()),
            },
        )
        .unwrap();

        let renamed = rename_drawio(&dir.path, "原图", "新名").unwrap().file_name;
        assert_eq!(renamed, "新名");
        assert!(!meta_path(&dir.path, "原图").exists(), "旧伴随文件应迁移");
        assert_eq!(
            meta(&dir, "新名"),
            (vec!["标签".to_string()], "archived".into(), Some("data:image/png;base64,QQ==".into()))
        );

        delete_drawio(&dir.path, "新名").unwrap();
        assert!(!meta_path(&dir.path, "新名").exists(), "删除应清掉伴随文件");
    }
}
