import { normalizeUrlInput, validateHttpUrl } from "./webResource";

// validateHttpUrl：合法返回 null，否则返回错误文案
if (validateHttpUrl("https://example.com") !== null) throw new Error("https 网址应通过校验");
if (validateHttpUrl("http://example.com/a?q=1#frag") !== null) throw new Error("http 网址应通过校验");
if (validateHttpUrl("  https://example.com  ") !== null) throw new Error("trim 后合法网址应通过校验");
if (validateHttpUrl("HTTPS://EXAMPLE.COM") !== null) throw new Error("协议大小写不敏感应通过校验");
if (validateHttpUrl("") === null) throw new Error("空网址应被拒绝");
if (validateHttpUrl("   ") === null) throw new Error("纯空白网址应被拒绝");
if (validateHttpUrl("example.com") === null) throw new Error("无协议网址应被拒绝");
if (validateHttpUrl("ftp://example.com") === null) throw new Error("ftp 协议应被拒绝");
if (validateHttpUrl("file:///C:/x") === null) throw new Error("file 协议应被拒绝");
if (validateHttpUrl("javascript:alert(1)") === null) throw new Error("javascript 协议应被拒绝");
if (validateHttpUrl("https://exa mple.com") === null) throw new Error("含空格网址应被拒绝");
if (validateHttpUrl("https://example.com/a\nb") === null) throw new Error("含换行网址应被拒绝");
if (validateHttpUrl(`https://example.com/${"a".repeat(3000)}`) === null) throw new Error("超长网址应被拒绝");

// normalizeUrlInput：漏协议补 https://；已有协议原样保留；空白输入不处理
if (normalizeUrlInput("example.com") !== "https://example.com") throw new Error("漏协议应补 https://");
if (normalizeUrlInput("  example.com/page  ") !== "https://example.com/page") throw new Error("归一应先 trim 再补协议");
if (normalizeUrlInput("https://a.com") !== "https://a.com") throw new Error("已有 https 协议应原样保留");
if (normalizeUrlInput("HTTP://A.COM") !== "HTTP://A.COM") throw new Error("已有 http 协议应原样保留");
if (normalizeUrlInput("ftp://a.com") !== "ftp://a.com") throw new Error("其他协议不追加 https 前缀");
if (normalizeUrlInput("") !== "") throw new Error("空输入原样返回");
if (normalizeUrlInput("exa mple.com") !== "exa mple.com") throw new Error("含空白输入不补协议");

// 归一后仍需过校验门（组合链路）
if (validateHttpUrl(normalizeUrlInput("example.com")) !== null) throw new Error("归一后的合法网址应通过校验");

console.log("网页资源网址校验测试通过");
