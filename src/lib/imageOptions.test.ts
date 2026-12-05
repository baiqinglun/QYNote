import { parseImageOptions, formatImageOptions } from "./imageOptions";
import { parseInline } from "./markdown";
import { classifyImage } from "../components/editor/cmDecorations";

for (const width of [20, 50, 70, 100]) for (const align of ["left", "center", "right"] as const) {
  const label = formatImageOptions({ alt: "示例", widthPercent: width, align });
  const parsed = parseImageOptions(label);
  const preview = parseInline(`![${label}](https://example.com/image.png)`)[0];
  const editor = classifyImage("https://example.com/image.png", label);
  if (parsed.alt !== "示例" || parsed.widthPercent !== width || parsed.align !== align || preview?.type !== "image" || preview.widthPercent !== width || preview.align !== align || editor?.widthPercent !== width || editor.align !== align) throw new Error(`图片样式解析不一致：${label}`);
}
const old = parseImageOptions("图|480x320");
if (old.alt !== "图" || old.width !== 480 || old.height !== 320 || formatImageOptions({ ...old, align: "center" }) !== "图|480x320|center") throw new Error("原有像素尺寸应保留");
console.log("图片样式解析测试通过");
