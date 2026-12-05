import { parser } from "@lezer/markdown";
import { buildFootnoteDefinition, canStartFootnote, footnoteInsertionStart, nextFootnoteId } from "./footnoteInsert";
import { collectFootnotes } from "./footnotes";

if (nextFootnoteId("正文[^1] 未定义[^2] \n[^4]: 已存在") !== "3") throw new Error("脚注标识不能与已有引用或定义冲突");
for (const [source, allowed] of [["正文[", true], ["\\[", false], ["![", false], ["`[`", false], ["```\n[\n```", false]] as const) {
  const pos = source.indexOf("[") + 1;
  if (canStartFootnote(source, pos, parser.parse(source)) !== allowed) throw new Error(`脚注触发判断错误：${source}`);
}
const reference = "正文[^3]";
const text = reference + buildFootnoteDefinition(reference, "3", "第一行\n第二行");
const result = collectFootnotes(text);
if (result.references[0]?.number !== 1 || result.definitions[0]?.text !== "第一行\n第二行") throw new Error("自动插入的脚注应能正常解析并按引用顺序编号");
if (buildFootnoteDefinition("正文\n\n", "1", "内容").startsWith("\n")) throw new Error("已有空行时不应重复增加空行");
if (buildFootnoteDefinition("正文\n\n[^1]: 第一条\n", "2", "第二条") !== "[^2]: 第二条\n") throw new Error("连续脚注之间不应插入空行");
if (buildFootnoteDefinition("正文\n\n[^1]: 第一条", "2", "第二条") !== "\n[^2]: 第二条\n") throw new Error("末尾未换行的脚注应仅补一个换行");
const withExtraLines = "正文\n\n[^1]: 第一条\n\n\n";
if (withExtraLines.slice(0, footnoteInsertionStart(withExtraLines)) !== "正文\n\n[^1]: 第一条\n") throw new Error("应移除已有脚注后的多余空行");
console.log("脚注自动补全测试通过");
