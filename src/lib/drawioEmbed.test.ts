import {
  encodeDrawioMessage,
  buildDrawioExitAction,
  buildDrawioExportAction,
  buildDrawioLoadAction,
  createDrawioSaveDebouncer,
  drawioTitleFromFileName,
  DRAWIO_EMBED_URL,
  isDrawioFrameMessage,
  isWellFormedXml,
  parseDrawioEmbedEvent,
} from "./drawioEmbed";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

// ---------------------------------------------------------------------------
// embed URL
// ---------------------------------------------------------------------------
{
  assert(
    DRAWIO_EMBED_URL ===
      "drawio/index.html?embed=1&proto=json&ui=min&noSaveBtn=1&noExitBtn=1",
    "embed URL 应为相对路径 + embed 参数",
  );
}

// ---------------------------------------------------------------------------
// 消息解析矩阵
// ---------------------------------------------------------------------------
{
  assert(parseDrawioEmbedEvent({ event: "init" })?.event === "init", "init 应解析");
  assert(
    parseDrawioEmbedEvent({ event: "save", xml: "<mxfile/>" })?.event === "save",
    "save 应解析",
  );
  assert(
    (parseDrawioEmbedEvent({ event: "save", xml: "<mxfile/>" }) as { xml: string }).xml ===
      "<mxfile/>",
    "save 应携带 xml",
  );
  assert(
    parseDrawioEmbedEvent({ event: "autosave", xml: "<a/>" })?.event === "autosave",
    "autosave 应解析",
  );
  assert(
    (parseDrawioEmbedEvent({ event: "exit" }) as { xml?: string }).xml === undefined,
    "exit 无 xml 时应缺省",
  );
  assert(
    (parseDrawioEmbedEvent({ event: "exit", xml: "<a/>" }) as { xml?: string }).xml ===
      "<a/>",
    "exit 可携带 xml",
  );
  // 非法形态
  assert(parseDrawioEmbedEvent(null) === null, "null 应拒绝");
  assert(parseDrawioEmbedEvent("hello") === null, "非 JSON 字符串应拒绝");
  assert(parseDrawioEmbedEvent({}) === null, "缺 event 应拒绝");
  assert(parseDrawioEmbedEvent({ event: "export", data: "x" }) === null, "未知事件应拒绝");
  assert(parseDrawioEmbedEvent({ event: "save" }) === null, "save 缺 xml 应拒绝");
  assert(parseDrawioEmbedEvent({ event: "autosave", xml: 42 }) === null, "xml 非字符串应拒绝");
  assert(
    parseDrawioEmbedEvent({ event: "init", xml: "<extra/>" }) !== null,
    "init 允许多余键（宽松放行）",
  );
  // JSON 字符串形态（v32.8.2 实证：drawio 实发为 stringify 后的字符串）
  assert(
    parseDrawioEmbedEvent(JSON.stringify({ event: "init" }))?.event === "init",
    "字符串 init 应解析",
  );
  const stringSave = parseDrawioEmbedEvent(
    JSON.stringify({ event: "autosave", xml: "<mxfile/>" }),
  );
  assert(
    stringSave !== null && stringSave.event === "autosave" && stringSave.event === "autosave" && (stringSave as { xml: string }).xml === "<mxfile/>",
    "字符串 autosave 应解析并携带 xml",
  );
  assert(
    parseDrawioEmbedEvent(JSON.stringify({ event: "bogus" })) === null,
    "字符串未知事件应拒绝",
  );
  // export 响应（实机形态：{event:"export", format:"png", data:"data:image/png;base64,..."})
  const exportEvent = parseDrawioEmbedEvent(
    JSON.stringify({ event: "export", format: "png", data: "data:image/png;base64,QQ==" }),
  );
  assert(
    exportEvent !== null && exportEvent.event === "export" && (exportEvent as { format: string }).format === "png" && (exportEvent as { data?: string }).data === "data:image/png;base64,QQ==",
    "export 响应应解析 format 与 data",
  );
  assert(
    parseDrawioEmbedEvent(JSON.stringify({ event: "export" })) === null,
    "export 缺 format 应拒绝",
  );
  assert(parseDrawioEmbedEvent("42") === null, "JSON 数字串应拒绝");
  // 编码侧：宿主 → drawio 必须是 JSON 字符串
  assert(
    encodeDrawioMessage(buildDrawioLoadAction("<mxfile/>")) ===
      JSON.stringify({ action: "load", xml: "<mxfile/>", autosave: 1 }),
    "load 编码应为 JSON 字符串",
  );
  assert(
    encodeDrawioMessage(buildDrawioExitAction()) === JSON.stringify({ action: "exit" }),
    "exit 编码应为 JSON 字符串",
  );
  assert(
    encodeDrawioMessage(buildDrawioExportAction("png")) ===
      JSON.stringify({ action: "export", format: "png" }),
    "export 编码应为 JSON 字符串",
  );
}

// ---------------------------------------------------------------------------
// 消息构造 + 源校验
// ---------------------------------------------------------------------------
{
  assert(
    JSON.stringify(buildDrawioLoadAction("<mxfile/>")) ===
      '{"action":"load","xml":"<mxfile/>","autosave":1}',
    "load 动作序列化形态（autosave=1 开启编辑器自动回传）",
  );
  assert(
    JSON.stringify(buildDrawioExitAction()) === '{"action":"exit"}',
    "exit 动作序列化形态",
  );

  const fakeWindow = {} as Window;
  const frame = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement;
  assert(isDrawioFrameMessage({ source: fakeWindow }, frame), "iframe 来源应放行");
  assert(!isDrawioFrameMessage({ source: {} }, frame), "其他来源应拒绝");
  assert(!isDrawioFrameMessage({ source: null }, frame), "source 为 null 应拒绝");
  assert(!isDrawioFrameMessage({ source: fakeWindow }, null), "frame 为 null 应拒绝");
  const noContentFrame = { contentWindow: null } as unknown as HTMLIFrameElement;
  assert(!isDrawioFrameMessage({ source: fakeWindow }, noContentFrame), "contentWindow 为 null 应拒绝");
}

// ---------------------------------------------------------------------------
// XML 良构校验矩阵（与后端保存侧同语义：能被 XML 解析器接受）
// ---------------------------------------------------------------------------
{
  const mxfile = [
    '<mxfile host="app.diagrams.net" modified="2026-12-08T00:00:00Z" agent="qynote" version="32.8.2" type="device" pages="2">',
    '  <diagram id="UUID-1" name="页 1">',
    '    <mxGraphModel dx="800" dy="600" grid="1" gridSize="10" page="1" pageWidth="850" pageHeight="1100">',
    "      <root>",
    '        <mxCell id="0" />',
    '        <mxCell id="1" parent="0" />',
    '        <mxCell id="2" value="文本" style="rounded=0;" vertex="1" parent="1">',
    '          <mxGeometry x="40" y="40" width="120" height="60" as="geometry" />',
    "        </mxCell>",
    "      </root>",
    "    </mxGraphModel>",
    "  </diagram>",
    '  <diagram id="UUID-2" name="页 2"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram>',
    "</mxfile>",
  ].join("\n");
  assert(isWellFormedXml(mxfile), "合法多页 mxfile 应放行");
  assert(
    isWellFormedXml(
      '<?xml version="1.0" encoding="UTF-8"?><mxfile><diagram id="d1"><mxGraphModel/></diagram></mxfile>',
    ),
    "带 XML 声明的 mxfile 应放行",
  );
  assert(
    isWellFormedXml(
      '<mxGraphModel dx="1" dy="1"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel>',
    ),
    "裸 mxGraphModel（无 mxfile 包装）应放行",
  );
  assert(
    isWellFormedXml('<mxfile><diagram><![CDATA[<raw<&text]]></diagram></mxfile>'),
    "CDATA 内裸 < 应放行",
  );
  assert(
    isWellFormedXml('<!-- 注释 --><mxfile a=\'单引号\'><diagram/></mxfile>'),
    "注释与单引号属性应放行",
  );
  assert(
    isWellFormedXml(
      '<!DOCTYPE mxfile PUBLIC "-//x//EN" "http://x"><mxfile><diagram/></mxfile>',
    ),
    "DOCTYPE 应放行",
  );
  assert(
    isWellFormedXml(
      '<mxfile><diagram id="d"><![CDATA[x]]></diagram></mxfile>   ',
    ),
    "尾随空白应放行",
  );

  // 非法
  assert(!isWellFormedXml(""), "空串应拒绝");
  assert(!isWellFormedXml("   "), "纯空白应拒绝");
  assert(!isWellFormedXml("<mxfile><diagram></mxfile>", ), "标签错配应拒绝");
  assert(!isWellFormedXml("<mxfile><diagram>"), "未闭合应拒绝");
  assert(!isWellFormedXml("</mxfile>"), "多余闭合应拒绝");
  assert(!isWellFormedXml('{"a": 1}'), "纯 JSON 应拒绝");
  assert(!isWellFormedXml("<mxfile attr=noQuote/>"), "属性缺引号应拒绝");
  assert(!isWellFormedXml('<mxfile attr="unclosed>'), "属性引号未闭合应拒绝");
  assert(!isWellFormedXml("<mxfile attr>"), "HTML 式裸属性应拒绝");
  assert(!isWellFormedXml("<mxfile a='1'>裸 < 文本</mxfile>"), "文本裸 < 应拒绝");
  assert(!isWellFormedXml("<!-- 未闭合注释 <mxfile/>"), "注释未闭合应拒绝");
  assert(!isWellFormedXml("<mx><![CDATA[未闭合</mx>"), "CDATA 未闭合应拒绝");
  assert(isWellFormedXml("<mx><![CDATA[未闭合]]></mx>"), "CDATA 正常闭合应放行");
  assert(!isWellFormedXml("<mx></other>"), "闭合名不匹配应拒绝");
  assert(!isWellFormedXml("<mx/>冗余</mx>"), "自闭合后再闭合应拒绝");
  assert(!isWellFormedXml("<1mx/>"), "非法标签名应拒绝");
  assert(!isWellFormedXml('<mx><!DOCTYPE 未闭合'), "DOCTYPE 未闭合应拒绝");
}

// ---------------------------------------------------------------------------
// 保存防抖器
// ---------------------------------------------------------------------------
{
  await new Promise<void>((resolve) => {
    const saved: string[] = [];
    const debouncer = createDrawioSaveDebouncer(10, (xml) => saved.push(xml));
    debouncer.schedule("<a/>");
    assert(debouncer.hasPending(), "schedule 后应有挂起");
    assert(debouncer.pendingXml() === "<a/>", "挂起 xml 应可读");
      debouncer.schedule("<b/>"); // 重置窗口
      setTimeout(() => {
      assert(saved.join("|") === "<b/>", `防抖应只落盘最新 xml（实际：${saved.join("|")}）`);
      assert(!debouncer.hasPending(), "落盘后不应再有挂起");

      // flush：取消定时器并取回挂起 xml
      const second = createDrawioSaveDebouncer(10_000, (xml) => saved.push(xml));
      second.schedule("<c/>");
      assert(second.flush() === "<c/>", "flush 应返回挂起 xml");
      assert(!second.hasPending(), "flush 后不应再有挂起");
      assert(second.flush() === null, "无挂起时 flush 返回 null");
      resolve();
    }, 40);
  });
}

// ---------------------------------------------------------------------------
// 文件名 → 标题
// ---------------------------------------------------------------------------
{
  assert(drawioTitleFromFileName("架构.drawio") === "架构", "应去 .drawio 后缀");
  assert(drawioTitleFromFileName("plain") === "plain", "无后缀原样返回");
  assert(drawioTitleFromFileName("a.b.drawio") === "a.b", "只去最后一个后缀");
}

console.log("drawioEmbed 测试通过");
