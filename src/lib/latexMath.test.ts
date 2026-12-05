import { parseLatexToMathML, type MathNode } from "./latexMath";

function children(node: MathNode): MathNode[] { return node.tag === "mrow" ? node.children : [node]; }
const formula = String.raw`t=0.93(\frac{\rho \tau b}{p})^{\frac{1}{2}}`;
const nodes = children(parseLatexToMathML(formula, true));
const exponent = nodes.find((node) => node.tag === "msup");
if (!exponent || exponent.tag !== "msup" || exponent.base.tag !== "mrow") throw new Error("上标应作用于完整括号表达式");
const group = exponent.base.children;
if (group[0]?.tag !== "mo" || group[0].text !== "(" || !group[0].stretchy || group[1]?.tag !== "mfrac" || group[2]?.tag !== "mo" || group[2].text !== ")" || !group[2].stretchy || exponent.sup.tag !== "mfrac") throw new Error("分式两侧括号应随分式伸展");
for (const source of [String.raw`(a+(\frac{b}{c})^2)^3`, String.raw`[\frac{a}{b}]_1^2`]) {
  const scripted = children(parseLatexToMathML(source, true))[0];
  if (!scripted || (scripted.tag !== "msup" && scripted.tag !== "msubsup") || scripted.base.tag !== "mrow") throw new Error(`嵌套或方括号上标解析失败：${source}`);
}
const simple = children(parseLatexToMathML("x^2", true))[0];
if (!simple || simple.tag !== "msup" || simple.base.tag !== "mi") throw new Error("普通上标应保持不变");
console.log("公式括号上标渲染测试通过");
