import { collectFootnotes } from "./footnotes";
import { parseInline } from "./markdown";

const source = "甲[^b] 乙[^a] 再次[^b] 未定义[^missing] \\[^a] `[^a]` $[^a]$\n\n[^a]: 第二\n[^b]: 第一\n    续行\n\n```\n[^fake]: 代码\n[^a]\n```";
const result = collectFootnotes(source);
if (result.references.map((ref) => `${ref.id}:${ref.number}`).join(",") !== "b:1,a:2,b:1") throw new Error("引用顺序、重复引用或排除规则不正确");
if (result.definitions.length !== 2 || result.definitions[1]?.text !== "第一\n续行") throw new Error("定义或续行解析不正确");
if (result.content.includes("[^b]: 第一")) throw new Error("已解析的定义不应留在正文");
if (!result.content.includes("[^fake]: 代码")) throw new Error("代码中的定义应保留");
const afterDelete = collectFootnotes("乙[^a] 再次[^b]\n\n[^a]: 第二\n[^b]: 第一");
if (afterDelete.references.map((ref) => ref.number).join(",") !== "1,2") throw new Error("删除后编号应重新计算");
const afterInsert = collectFootnotes("新[^c] 乙[^a]\n\n[^a]: 第二\n[^c]: 新");
if (afterInsert.references.map((ref) => ref.number).join(",") !== "1,2") throw new Error("新增后编号应重新计算");
if (parseInline("文字[^a]")[1]?.type !== "footnote") throw new Error("行内解析应识别脚注引用");
if (parseInline("[^a](https://example.com)")[0]?.type !== "link") throw new Error("普通链接不应被误判为脚注");
console.log("脚注编号及解析测试通过");
