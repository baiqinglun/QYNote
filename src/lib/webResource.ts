// 网页资源（URL 收藏）纯逻辑：网址校验与输入归一。
// 提交链路：normalizeUrlInput → validateHttpUrl → addWebResource / updateWebResource。

/** 网址长度上限（与服务层 require_valid_http_url 一致） */
const MAX_URL_LENGTH = 2048;

/**
 * 校验网址：trim 后必须以 http:// 或 https:// 开头、无空白字符、长度 ≤ 2048。
 * 合法返回 null，否则返回中文错误文案（可直接展示在表单行内）。
 */
export function validateHttpUrl(raw: string): string | null {
  const url = raw.trim();
  if (url === "") {
    return "网址不能为空";
  }
  const lowered = url.toLowerCase();
  if (!lowered.startsWith("http://") && !lowered.startsWith("https://")) {
    return "网址必须以 http:// 或 https:// 开头";
  }
  if (/\s/.test(url)) {
    return "网址不能包含空白字符";
  }
  if (url.length > MAX_URL_LENGTH) {
    return `网址长度不能超过 ${MAX_URL_LENGTH} 字符`;
  }
  return null;
}

/**
 * 宽松归一：用户漏输协议时补 https:// 前缀（仅限非空且不以协议开头的情况）。
 * 纯输入辅助——提交仍以 validateHttpUrl 结果为准。
 */
export function normalizeUrlInput(raw: string): string {
  const url = raw.trim();
  if (url === "" || /\s/.test(url)) {
    return url;
  }
  const lowered = url.toLowerCase();
  if (
    lowered.startsWith("http://") ||
    lowered.startsWith("https://") ||
    lowered.startsWith("ftp://") ||
    lowered.startsWith("javascript:") ||
    lowered.startsWith("data:") ||
    lowered.startsWith("file:")
  ) {
    return url;
  }
  return `https://${url}`;
}
