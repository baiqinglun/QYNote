// LaTeX 公式常用语法词库与公式上下文检测工具（零外部依赖）。

export type LatexHintCategory =
  | "结构"
  | "微积分"
  | "希腊字母"
  | "运算符"
  | "集合逻辑"
  | "箭头"
  | "函数字体"
  | "矩阵环境";

export interface LatexHintItem {
  /** 命令名（不含反斜杠，如 "frac"），用于匹配与排序 */
  command: string;
  /** 实际插入的 LaTeX 片段 */
  insertText: string;
  /** 插入后光标相对 insertText 起点的偏移量 */
  cursorOffset: number;
  /** 视觉预览符号或简写 */
  symbol: string;
  /** 中文说明 */
  label: string;
  category: LatexHintCategory;
  /** 额外检索关键词（英文/拼音/中文别名） */
  keywords: string[];
  /** 是否收入常用快捷芯片栏 */
  quickChip?: boolean;
}

export interface LatexHintContext {
  mode: "inline" | "block";
  /** 当前公式文本（不含外层 `$` / `$$`） */
  formulaTex: string;
  /** 触发补全时的命令前缀（不含 `\`；未输入 `\` 时为 ""） */
  query: string;
  /** 当前是否处于 `\...` 补全输入态 */
  hasSlashPrefix: boolean;
  /** 接受提示后应替换的原文区间 `[replaceStart, replaceEnd)` */
  replaceStart: number;
  replaceEnd: number;
}

export const LATEX_HINT_ITEMS: readonly LatexHintItem[] = [
  // 结构
  {
    command: "frac",
    insertText: "\\frac{}{}",
    cursorOffset: 6,
    symbol: "a/b",
    label: "分式",
    category: "结构",
    keywords: ["fraction", "fen", "fenshi", "分子", "分母"],
    quickChip: true,
  },
  {
    command: "dfrac",
    insertText: "\\dfrac{}{}",
    cursorOffset: 7,
    symbol: "A/B",
    label: "展示分式",
    category: "结构",
    keywords: ["display", "fraction", "大号分式"],
  },
  {
    command: "sqrt",
    insertText: "\\sqrt{}",
    cursorOffset: 6,
    symbol: "√x",
    label: "平方根",
    category: "结构",
    keywords: ["root", "genhao", "根号", "开方"],
    quickChip: true,
  },
  {
    command: "sqrt[n]",
    insertText: "\\sqrt[n]{}",
    cursorOffset: 9,
    symbol: "ⁿ√x",
    label: "n 次方根",
    category: "结构",
    keywords: ["nroot", "次根", "开方"],
  },
  {
    command: "binom",
    insertText: "\\binom{}{}",
    cursorOffset: 7,
    symbol: "(ⁿₖ)",
    label: "组合数",
    category: "结构",
    keywords: ["choose", "combination", "zuhe", "二项式"],
  },
  {
    command: "overline",
    insertText: "\\overline{}",
    cursorOffset: 10,
    symbol: "x̄",
    label: "上划线",
    category: "结构",
    keywords: ["bar", "上横线", "共轭"],
  },
  {
    command: "hat",
    insertText: "\\hat{}",
    cursorOffset: 5,
    symbol: "x̂",
    label: "尖帽符号",
    category: "结构",
    keywords: ["widehat", "估计值"],
  },
  {
    command: "vec",
    insertText: "\\vec{}",
    cursorOffset: 5,
    symbol: "x⃗",
    label: "向量箭头",
    category: "结构",
    keywords: ["vector", "xiangliang"],
  },
  {
    command: "tilde",
    insertText: "\\tilde{}",
    cursorOffset: 7,
    symbol: "x̃",
    label: "波浪号",
    category: "结构",
    keywords: ["widetilde", "近似"],
  },
  {
    command: "left",
    insertText: "\\left(  \\right)",
    cursorOffset: 7,
    symbol: "( )",
    label: "自适应括号",
    category: "结构",
    keywords: ["paren", "brackets", "kuohao", "大括号"],
  },

  // 微积分与大型算子
  {
    command: "sum",
    insertText: "\\sum_{i=1}^{n} ",
    cursorOffset: 15,
    symbol: "∑",
    label: "求和",
    category: "微积分",
    keywords: ["sigma", "qiuhe", "累加"],
    quickChip: true,
  },
  {
    command: "prod",
    insertText: "\\prod_{i=1}^{n} ",
    cursorOffset: 16,
    symbol: "∏",
    label: "求积",
    category: "微积分",
    keywords: ["product", "qiuji", "连乘"],
  },
  {
    command: "int",
    insertText: "\\int_{a}^{b}  \\, dx",
    cursorOffset: 13,
    symbol: "∫",
    label: "定积分",
    category: "微积分",
    keywords: ["integral", "jifen", "积分"],
    quickChip: true,
  },
  {
    command: "iint",
    insertText: "\\iint_{D} ",
    cursorOffset: 10,
    symbol: "∬",
    label: "二重积分",
    category: "微积分",
    keywords: ["double integral", "二重"],
  },
  {
    command: "oint",
    insertText: "\\oint_{C} ",
    cursorOffset: 10,
    symbol: "∮",
    label: "曲线积分",
    category: "微积分",
    keywords: ["contour", "环路积分"],
  },
  {
    command: "lim",
    insertText: "\\lim_{x \\to \\infty} ",
    cursorOffset: 20,
    symbol: "lim",
    label: "极限",
    category: "微积分",
    keywords: ["limit", "jixian"],
    quickChip: true,
  },
  {
    command: "partial",
    insertText: "\\partial ",
    cursorOffset: 9,
    symbol: "∂",
    label: "偏导符号",
    category: "微积分",
    keywords: ["piandao", "diff"],
  },
  {
    command: "nabla",
    insertText: "\\nabla ",
    cursorOffset: 7,
    symbol: "∇",
    label: "梯度 / Nabla",
    category: "微积分",
    keywords: ["grad", "tidu", "散度"],
  },
  {
    command: "infty",
    insertText: "\\infty",
    cursorOffset: 6,
    symbol: "∞",
    label: "无穷大",
    category: "微积分",
    keywords: ["infinity", "wuqiong"],
    quickChip: true,
  },

  // 希腊字母
  {
    command: "alpha",
    insertText: "\\alpha",
    cursorOffset: 6,
    symbol: "α",
    label: "阿尔法",
    category: "希腊字母",
    keywords: ["a"],
  },
  {
    command: "beta",
    insertText: "\\beta",
    cursorOffset: 5,
    symbol: "β",
    label: "贝塔",
    category: "希腊字母",
    keywords: ["b"],
  },
  {
    command: "gamma",
    insertText: "\\gamma",
    cursorOffset: 6,
    symbol: "γ",
    label: "伽马",
    category: "希腊字母",
    keywords: ["g"],
  },
  {
    command: "delta",
    insertText: "\\delta",
    cursorOffset: 6,
    symbol: "δ",
    label: "德尔塔",
    category: "希腊字母",
    keywords: ["d"],
  },
  {
    command: "Delta",
    insertText: "\\Delta",
    cursorOffset: 6,
    symbol: "Δ",
    label: "大写 Delta / 增量",
    category: "希腊字母",
    keywords: ["delta", "zengliang"],
  },
  {
    command: "varepsilon",
    insertText: "\\varepsilon",
    cursorOffset: 11,
    symbol: "ε",
    label: "艾普西隆",
    category: "希腊字母",
    keywords: ["epsilon", "e"],
  },
  {
    command: "theta",
    insertText: "\\theta",
    cursorOffset: 6,
    symbol: "θ",
    label: "西塔 / 角度",
    category: "希腊字母",
    keywords: ["angle"],
  },
  {
    command: "lambda",
    insertText: "\\lambda",
    cursorOffset: 7,
    symbol: "λ",
    label: "兰布达 / 特征值",
    category: "希腊字母",
    keywords: ["eigenvalue"],
  },
  {
    command: "mu",
    insertText: "\\mu",
    cursorOffset: 3,
    symbol: "μ",
    label: "缪 / 均值",
    category: "希腊字母",
    keywords: ["mean"],
  },
  {
    command: "pi",
    insertText: "\\pi",
    cursorOffset: 3,
    symbol: "π",
    label: "圆周率 Pi",
    category: "希腊字母",
    keywords: ["pai"],
  },
  {
    command: "sigma",
    insertText: "\\sigma",
    cursorOffset: 6,
    symbol: "σ",
    label: "西格玛 / 标准差",
    category: "希腊字母",
    keywords: ["std"],
  },
  {
    command: "Sigma",
    insertText: "\\Sigma",
    cursorOffset: 6,
    symbol: "Σ",
    label: "大写 Sigma",
    category: "希腊字母",
    keywords: ["协方差"],
  },
  {
    command: "varphi",
    insertText: "\\varphi",
    cursorOffset: 7,
    symbol: "φ",
    label: "斐",
    category: "希腊字母",
    keywords: ["phi"],
  },
  {
    command: "omega",
    insertText: "\\omega",
    cursorOffset: 6,
    symbol: "ω",
    label: "欧米伽",
    category: "希腊字母",
    keywords: ["w"],
  },
  {
    command: "Omega",
    insertText: "\\Omega",
    cursorOffset: 6,
    symbol: "Ω",
    label: "大写 Omega",
    category: "希腊字母",
    keywords: ["欧姆", "样本空间"],
  },

  // 运算符与关系符
  {
    command: "times",
    insertText: "\\times ",
    cursorOffset: 7,
    symbol: "×",
    label: "乘号",
    category: "运算符",
    keywords: ["mul", "cheng", "叉乘"],
  },
  {
    command: "cdot",
    insertText: "\\cdot ",
    cursorOffset: 6,
    symbol: "⋅",
    label: "点乘",
    category: "运算符",
    keywords: ["dot", "diancheng", "内积"],
    quickChip: true,
  },
  {
    command: "pm",
    insertText: "\\pm ",
    cursorOffset: 4,
    symbol: "±",
    label: "正负号",
    category: "运算符",
    keywords: ["plusminus", "zhengfu"],
  },
  {
    command: "leq",
    insertText: "\\leq ",
    cursorOffset: 5,
    symbol: "≤",
    label: "小于等于",
    category: "运算符",
    keywords: ["le", "xiaoyu"],
  },
  {
    command: "geq",
    insertText: "\\geq ",
    cursorOffset: 5,
    symbol: "≥",
    label: "大于等于",
    category: "运算符",
    keywords: ["ge", "dayu"],
  },
  {
    command: "neq",
    insertText: "\\neq ",
    cursorOffset: 5,
    symbol: "≠",
    label: "不等于",
    category: "运算符",
    keywords: ["ne", "budeng"],
  },
  {
    command: "approx",
    insertText: "\\approx ",
    cursorOffset: 8,
    symbol: "≈",
    label: "约等于",
    category: "运算符",
    keywords: ["yue", "近似"],
  },
  {
    command: "equiv",
    insertText: "\\equiv ",
    cursorOffset: 7,
    symbol: "≡",
    label: "恒等于 / 同余",
    category: "运算符",
    keywords: ["hengdeng"],
  },
  {
    command: "cdots",
    insertText: "\\cdots",
    cursorOffset: 6,
    symbol: "⋯",
    label: "横向省略号",
    category: "运算符",
    keywords: ["dots", "shenglue"],
  },

  // 集合与逻辑
  {
    command: "in",
    insertText: "\\in ",
    cursorOffset: 4,
    symbol: "∈",
    label: "属于",
    category: "集合逻辑",
    keywords: ["shuyu", "element"],
  },
  {
    command: "notin",
    insertText: "\\notin ",
    cursorOffset: 7,
    symbol: "∉",
    label: "不属于",
    category: "集合逻辑",
    keywords: ["bushuyu"],
  },
  {
    command: "subseteq",
    insertText: "\\subseteq ",
    cursorOffset: 10,
    symbol: "⊆",
    label: "子集",
    category: "集合逻辑",
    keywords: ["subset", "ziji"],
  },
  {
    command: "cup",
    insertText: "\\cup ",
    cursorOffset: 5,
    symbol: "∪",
    label: "并集",
    category: "集合逻辑",
    keywords: ["union", "bingji"],
  },
  {
    command: "cap",
    insertText: "\\cap ",
    cursorOffset: 5,
    symbol: "∩",
    label: "交集",
    category: "集合逻辑",
    keywords: ["intersection", "jiaoji"],
  },
  {
    command: "emptyset",
    insertText: "\\emptyset",
    cursorOffset: 9,
    symbol: "∅",
    label: "空集",
    category: "集合逻辑",
    keywords: ["kongji", "varnothing"],
  },
  {
    command: "forall",
    insertText: "\\forall ",
    cursorOffset: 8,
    symbol: "∀",
    label: "任意",
    category: "集合逻辑",
    keywords: ["renyi", "全称量词"],
  },
  {
    command: "exists",
    insertText: "\\exists ",
    cursorOffset: 8,
    symbol: "∃",
    label: "存在",
    category: "集合逻辑",
    keywords: ["cunzai", "存在量词"],
  },

  // 箭头
  {
    command: "to",
    insertText: "\\to ",
    cursorOffset: 4,
    symbol: "→",
    label: "右箭头 / 趋于",
    category: "箭头",
    keywords: ["rightarrow", "arrow", "quyu", "映射"],
    quickChip: true,
  },
  {
    command: "Rightarrow",
    insertText: "\\Rightarrow ",
    cursorOffset: 12,
    symbol: "⇒",
    label: "推出 / 蕴含",
    category: "箭头",
    keywords: ["implies", "tuichu"],
  },
  {
    command: "iff",
    insertText: "\\iff ",
    cursorOffset: 5,
    symbol: "⟺",
    label: "当且仅当",
    category: "箭头",
    keywords: ["Leftrightarrow", "等价"],
  },
  {
    command: "mapsto",
    insertText: "\\mapsto ",
    cursorOffset: 8,
    symbol: "↦",
    label: "映射到",
    category: "箭头",
    keywords: ["map", "yingshe"],
  },

  // 函数与字体修饰
  {
    command: "text",
    insertText: "\\text{}",
    cursorOffset: 6,
    symbol: "Abc",
    label: "公式内正体文本",
    category: "函数字体",
    keywords: ["textrm", "wenben", "中文"],
  },
  {
    command: "mathbb",
    insertText: "\\mathbb{R}",
    cursorOffset: 10,
    symbol: "ℝ",
    label: "黑板粗体（数集）",
    category: "函数字体",
    keywords: ["real", "shuji", "黑板体"],
  },
  {
    command: "mathbf",
    insertText: "\\mathbf{}",
    cursorOffset: 8,
    symbol: "𝐁",
    label: "加粗符号（向量/矩阵）",
    category: "函数字体",
    keywords: ["bold", "jiacu"],
  },
  {
    command: "mathrm",
    insertText: "\\mathrm{}",
    cursorOffset: 8,
    symbol: "d",
    label: "正体罗马字母",
    category: "函数字体",
    keywords: ["roman", "zhengti"],
  },
  {
    command: "log",
    insertText: "\\log ",
    cursorOffset: 5,
    symbol: "log",
    label: "对数函数",
    category: "函数字体",
    keywords: ["duishu", "ln", "exp"],
  },

  // 矩阵与多行环境
  {
    command: "cases",
    insertText: "\\begin{cases}\n  x, & x \\ge 0 \\\\\n  -x, & x < 0\n\\end{cases}",
    cursorOffset: 16,
    symbol: "{⋯",
    label: "分段函数",
    category: "矩阵环境",
    keywords: ["piecewise", "fenduan", "花括号"],
    quickChip: true,
  },
  {
    command: "pmatrix",
    insertText: "\\begin{pmatrix}\n  a & b \\\\\n  c & d\n\\end{pmatrix}",
    cursorOffset: 18,
    symbol: "(⋯)",
    label: "圆括号矩阵",
    category: "矩阵环境",
    keywords: ["matrix", "juzhen", "矩阵"],
    quickChip: true,
  },
  {
    command: "bmatrix",
    insertText: "\\begin{bmatrix}\n  a & b \\\\\n  c & d\n\\end{bmatrix}",
    cursorOffset: 18,
    symbol: "[⋯]",
    label: "方括号矩阵",
    category: "矩阵环境",
    keywords: ["matrix", "juzhen", "矩阵"],
  },
  {
    command: "aligned",
    insertText: "\\begin{aligned}\n  f(x) &= a + b \\\\\n       &= c\n\\end{aligned}",
    cursorOffset: 18,
    symbol: "≡",
    label: "多行对齐公式",
    category: "矩阵环境",
    keywords: ["align", "duiqi", "对齐"],
  },
];

export const LATEX_QUICK_CHIPS: readonly LatexHintItem[] = LATEX_HINT_ITEMS.filter(
  (item) => item.quickChip,
);

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  let cursor = index - 1;
  while (cursor >= 0 && text[cursor] === "\\") {
    backslashes += 1;
    cursor -= 1;
  }
  return backslashes % 2 === 1;
}

function buildHintContext(
  mode: "inline" | "block",
  content: string,
  formulaStart: number,
  formulaEnd: number,
  cursor: number,
): LatexHintContext {
  const formulaTex = content.slice(formulaStart, formulaEnd).trim();
  const beforeCursor = content.slice(formulaStart, cursor);
  const cmdMatch = /\\([a-zA-Z]*)$/.exec(beforeCursor);
  if (cmdMatch) {
    return {
      mode,
      formulaTex,
      query: cmdMatch[1] ?? "",
      hasSlashPrefix: true,
      replaceStart: cursor - cmdMatch[0].length,
      replaceEnd: cursor,
    };
  }
  return {
    mode,
    formulaTex,
    query: "",
    hasSlashPrefix: false,
    replaceStart: cursor,
    replaceEnd: cursor,
  };
}

/**
 * 检测光标是否处于 Markdown 行内 `$...$` 或块级 `$$...$$` 公式中，
 * 自动跳过围栏代码块、行内代码与转义 `\$`。
 */
export function detectLatexHintContext(
  content: string,
  rawCursor: number,
): LatexHintContext | null {
  const cursor = Math.max(0, Math.min(rawCursor, content.length));
  let i = 0;
  let inCodeFence = false;
  let inInlineCode = false;

  while (i < content.length) {
    // 行首检测围栏代码块 ```
    const atLineStart = i === 0 || content[i - 1] === "\n";
    if (atLineStart) {
      let scan = i;
      while (scan < content.length && (content[scan] === " " || content[scan] === "\t")) {
        scan += 1;
      }
      if (content.startsWith("```", scan)) {
        inCodeFence = !inCodeFence;
        inInlineCode = false;
        const lineEnd = content.indexOf("\n", scan);
        if (lineEnd === -1) {
          return null;
        }
        if (cursor <= lineEnd) {
          return null;
        }
        i = lineEnd + 1;
        continue;
      }
    }

    if (inCodeFence) {
      const lineEnd = content.indexOf("\n", i);
      if (lineEnd === -1) {
        return null;
      }
      if (cursor <= lineEnd) {
        return null;
      }
      i = lineEnd + 1;
      continue;
    }

    const ch = content[i];
    if (ch === "\n") {
      inInlineCode = false;
      i += 1;
      continue;
    }

    if (ch === "`" && !isEscapedAt(content, i)) {
      inInlineCode = !inInlineCode;
      i += 1;
      continue;
    }

    if (inInlineCode) {
      if (i >= cursor) {
        return null;
      }
      i += 1;
      continue;
    }

    if (ch === "$" && !isEscapedAt(content, i)) {
      if (content.startsWith("$$", i)) {
        const formulaStart = i + 2;
        if (cursor < formulaStart) {
          return null;
        }
        // 查找对应的闭合 $$
        let scan = formulaStart;
        let closeIdx = -1;
        while (scan < content.length) {
          if (content.startsWith("$$", scan) && !isEscapedAt(content, scan)) {
            closeIdx = scan;
            break;
          }
          scan += 1;
        }
        if (closeIdx !== -1) {
          if (cursor <= closeIdx) {
            return buildHintContext("block", content, formulaStart, closeIdx, cursor);
          }
          i = closeIdx + 2;
          continue;
        }
        // 未闭合块公式：避免跨越空行误判，取到空行或末尾
        const blankGap = content.indexOf("\n\n", formulaStart);
        const formulaEnd = blankGap === -1 ? content.length : blankGap;
        if (cursor <= formulaEnd) {
          return buildHintContext("block", content, formulaStart, formulaEnd, cursor);
        }
        return null;
      }

      // 单个 `$` 行内公式（不跨换行）
      const formulaStart = i + 1;
      if (cursor < formulaStart) {
        return null;
      }
      const lineBreak = content.indexOf("\n", formulaStart);
      const lineEnd = lineBreak === -1 ? content.length : lineBreak;

      let scan = formulaStart;
      let closeIdx = -1;
      while (scan < lineEnd) {
        if (
          content[scan] === "$" &&
          !content.startsWith("$$", scan) &&
          !isEscapedAt(content, scan)
        ) {
          closeIdx = scan;
          break;
        }
        scan += 1;
      }

      if (closeIdx !== -1) {
        if (cursor <= closeIdx) {
          return buildHintContext("inline", content, formulaStart, closeIdx, cursor);
        }
        i = closeIdx + 1;
        continue;
      }

      // 尚未闭合的当前行行内 `$`：首字符非空白时视作正在输入的公式
      if (cursor <= lineEnd) {
        const nextChar = content[formulaStart];
        if (nextChar !== undefined && !/\s/.test(nextChar)) {
          return buildHintContext("inline", content, formulaStart, cursor, cursor);
        }
      }
      i = lineEnd;
      continue;
    }

    if (i >= cursor) {
      return null;
    }
    i += 1;
  }

  return null;
}

/** 按命令精确/前缀与中英文关键词匹配排序返回 LaTeX 提示候选。 */
export function filterLatexHints(query: string, limit = 10): LatexHintItem[] {
  const q = query.trim().toLowerCase();
  if (q === "") {
    return LATEX_HINT_ITEMS.slice(0, limit);
  }

  const scored: { item: LatexHintItem; score: number }[] = [];
  for (const item of LATEX_HINT_ITEMS) {
    const cmd = item.command.toLowerCase();
    const label = item.label.toLowerCase();
    let score = -1;

    if (cmd === q) {
      score = 0;
    } else if (cmd.startsWith(q)) {
      score = 1;
    } else if (cmd.includes(q)) {
      score = 2;
    } else if (item.keywords.some((kw) => kw.toLowerCase().startsWith(q))) {
      score = 3;
    } else if (
      label.includes(q) ||
      item.keywords.some((kw) => kw.toLowerCase().includes(q))
    ) {
      score = 4;
    }

    if (score >= 0) {
      scored.push({ item, score });
    }
  }

  scored.sort(
    (a, b) => a.score - b.score || a.item.command.localeCompare(b.item.command, "en"),
  );
  return scored.slice(0, limit).map((entry) => entry.item);
}
