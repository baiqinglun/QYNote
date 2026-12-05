import { promptParameters, renderPrompt } from "./aiPromptTemplates";

const template = "请用 {{ 语言 }} 总结 {{主题}}，再用 {{语言}} 列出重点。";
if (promptParameters(template).join(",") !== "语言,主题") throw new Error("参数应去重并保留顺序");
if (renderPrompt(template, { 语言: "中文", 主题: "研究" }) !== "请用 中文 总结 研究，再用 中文 列出重点。") throw new Error("参数应全部替换");
if (renderPrompt("{{缺失}}", {}) !== "{{缺失}}") throw new Error("缺失参数不能被静默清除");
if (promptParameters("直接使用的提示词").length !== 0) throw new Error("普通提示词不需要参数");
console.log("AI 提示词模板测试通过");
