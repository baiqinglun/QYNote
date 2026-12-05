// 零依赖 LaTeX → MathML Core AST 编译器：支持行内与行间公式、分式、根式、上下标、矩阵与常用数学符号。

export type MathNode =
  | { tag: "mrow"; children: MathNode[] }
  | { tag: "mi"; text: string; variant?: "normal" | "bold" | "italic" | "double-struck" | "script" }
  | { tag: "mn"; text: string }
  | { tag: "mo"; text: string; stretchy?: boolean; lspace?: string; rspace?: string }
  | { tag: "mtext"; text: string }
  | { tag: "mspace"; width: string }
  | { tag: "mfrac"; num: MathNode; den: MathNode; linethickness?: string }
  | { tag: "msqrt"; children: MathNode[] }
  | { tag: "mroot"; base: MathNode; index: MathNode }
  | { tag: "msub"; base: MathNode; sub: MathNode }
  | { tag: "msup"; base: MathNode; sup: MathNode }
  | { tag: "msubsup"; base: MathNode; sub: MathNode; sup: MathNode }
  | { tag: "munder"; base: MathNode; under: MathNode; accentunder?: boolean }
  | { tag: "mover"; base: MathNode; over: MathNode; accent?: boolean }
  | { tag: "munderover"; base: MathNode; under: MathNode; over: MathNode }
  | { tag: "mtable"; rows: MathNode[][]; rowspacing?: string; columnalign?: string };

const GREEK_LETTERS: Record<string, string> = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ϵ",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  varpi: "ϖ",
  rho: "ρ",
  varrho: "ϱ",
  sigma: "σ",
  varsigma: "ς",
  tau: "τ",
  upsilon: "υ",
  phi: "ϕ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
};

const OPERATORS_AND_SYMBOLS: Record<string, string> = {
  times: "×",
  div: "÷",
  cdot: "⋅",
  cdots: "⋯",
  ldots: "…",
  vdots: "⋮",
  ddots: "⋱",
  pm: "±",
  mp: "∓",
  ast: "∗",
  star: "⋆",
  circ: "∘",
  bullet: "•",
  oplus: "⊕",
  otimes: "⊗",
  leq: "≤",
  le: "≤",
  geq: "≥",
  ge: "≥",
  neq: "≠",
  ne: "≠",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  simeq: "≃",
  cong: "≅",
  propto: "∝",
  ll: "≪",
  gg: "≫",
  in: "∈",
  notin: "∉",
  ni: "∋",
  subset: "⊂",
  subseteq: "⊆",
  supset: "⊃",
  supseteq: "⊇",
  cup: "∪",
  cap: "∩",
  setminus: "∖",
  emptyset: "∅",
  varnothing: "∅",
  forall: "∀",
  exists: "∃",
  nexists: "∄",
  neg: "¬",
  land: "∧",
  lor: "∨",
  implies: "⟹",
  iff: "⟺",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  leftrightarrow: "↔",
  Rightarrow: "⇒",
  Leftarrow: "⇐",
  Leftrightarrow: "⇔",
  mapsto: "↦",
  uparrow: "↑",
  downarrow: "↓",
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  therefore: "∴",
  because: "∵",
  angle: "∠",
  perp: "⊥",
  parallel: "∥",
  prime: "′",
  deg: "°",
  hbar: "ℏ",
  ell: "ℓ",
  Re: "ℜ",
  Im: "ℑ",
  aleph: "ℵ",
  langle: "⟨",
  rangle: "⟩",
  lfloor: "⌊",
  rfloor: "⌋",
  lceil: "⌈",
  rceil: "⌉",
  lbrace: "{",
  rbrace: "}",
  Vert: "‖",
  mid: "|",
};

const LARGE_LIMIT_OPS: Record<string, string> = {
  sum: "∑",
  prod: "∏",
  coprod: "∐",
  bigcup: "⋃",
  bigcap: "⋂",
  bigvee: "⋁",
  bigwedge: "⋀",
  bigoplus: "⨁",
  bigotimes: "⨂",
};

const INTEGRAL_OPS: Record<string, string> = {
  int: "∫",
  iint: "∬",
  iiint: "∭",
  oint: "∮",
};

const TEXT_FUNCTIONS = new Set([
  "sin",
  "cos",
  "tan",
  "cot",
  "sec",
  "csc",
  "arcsin",
  "arccos",
  "arctan",
  "sinh",
  "cosh",
  "tanh",
  "log",
  "ln",
  "lg",
  "exp",
  "det",
  "dim",
  "ker",
  "gcd",
  "deg",
  "arg",
  "mod",
  "Pr",
]);

const LIMIT_FUNCTIONS = new Set([
  "lim",
  "limsup",
  "liminf",
  "sup",
  "inf",
  "max",
  "min",
  "argmax",
  "argmin",
]);

const ACCENT_COMMANDS: Record<string, string> = {
  hat: "^",
  widehat: "^",
  bar: "¯",
  overline: "¯",
  tilde: "~",
  widetilde: "~",
  vec: "→",
  dot: "˙",
  ddot: "¨",
};

const SPACES: Record<string, string> = {
  ",": "0.167em",
  ":": "0.222em",
  ";": "0.278em",
  " ": "0.25em",
  quad: "1em",
  qquad: "2em",
  "!": "-0.167em",
};

function wrapMrow(nodes: MathNode[]): MathNode {
  if (nodes.length === 1 && nodes[0]) {
    return nodes[0];
  }
  return { tag: "mrow", children: nodes };
}

/** Keep a scripted closing delimiter in the same MathML row as its matching opener. */
function groupScriptedDelimiters(nodes: MathNode[]): MathNode[] {
  const result: MathNode[] = [];
  const openers: { index: number; text: string }[] = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[" };
  for (const node of nodes) {
    const scripted = node.tag === "msup" || node.tag === "msub" || node.tag === "msubsup" ? node : null;
    const delimiter = scripted ? scripted.base : node;
    if (delimiter.tag === "mo" && (delimiter.text === "(" || delimiter.text === "[")) {
      openers.push({ index: result.length, text: delimiter.text });
    } else if (delimiter.tag === "mo" && delimiter.text in pairs) {
      const opener = openers[openers.length - 1];
      if (opener && opener.text === pairs[delimiter.text]) {
        openers.pop();
        if (scripted) {
          const group = result.splice(opener.index);
          const first = group[0];
          if (first?.tag === "mo") group[0] = { ...first, stretchy: true };
          group.push({ ...delimiter, stretchy: true });
          result.push({ ...scripted, base: wrapMrow(group) });
          continue;
        }
      }
    }
    result.push(node);
  }
  return result;
}

function splitTopLevelMatrix(
  src: string,
  rowSep: string,
  colSep: string,
): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = "";
  let depth = 0;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === undefined) {
      continue;
    }
    if (ch === "{" && src[i - 1] !== "\\") {
      depth += 1;
      currentCell += ch;
      continue;
    }
    if (ch === "}" && src[i - 1] !== "\\") {
      depth = Math.max(0, depth - 1);
      currentCell += ch;
      continue;
    }
    if (depth === 0) {
      if (src.slice(i, i + rowSep.length) === rowSep) {
        currentRow.push(currentCell.trim());
        rows.push(currentRow);
        currentRow = [];
        currentCell = "";
        i += rowSep.length - 1;
        continue;
      }
      if (ch === colSep) {
        currentRow.push(currentCell.trim());
        currentCell = "";
        continue;
      }
    }
    currentCell += ch;
  }

  currentRow.push(currentCell.trim());
  if (currentRow.some((cell) => cell !== "")) {
    rows.push(currentRow);
  }
  return rows;
}

const INVISIBLE_MATH_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060\uFE0E\uFE0F\uFEFF]/g;

const BIG_DELIM_COMMANDS = new Set([
  "big",
  "Big",
  "bigg",
  "Bigg",
  "bigl",
  "bigr",
  "Bigl",
  "Bigr",
  "biggl",
  "biggr",
  "Biggl",
  "Biggr",
  "bigm",
  "Bigm",
  "biggm",
  "Biggm",
]);

class LatexParser {
  private readonly src: string;
  private readonly displayMode: boolean;
  private pos = 0;

  constructor(src: string, displayMode: boolean) {
    this.src = src.replace(INVISIBLE_MATH_CHARS_RE, "").trim();
    this.displayMode = displayMode;
  }

  parseDocument(): MathNode {
    const nodes = this.parseSequence();
    return wrapMrow(nodes);
  }

  private skipWhitespace(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos] ?? "")) {
      this.pos += 1;
    }
  }

  private readBalancedBracesRaw(): string {
    this.skipWhitespace();
    if (this.src[this.pos] !== "{") {
      const ch = this.src[this.pos] ?? "";
      this.pos += ch === "" ? 0 : 1;
      return ch;
    }
    this.pos += 1;
    const start = this.pos;
    let depth = 1;
    while (this.pos < this.src.length && depth > 0) {
      const ch = this.src[this.pos];
      if (ch === "\\") {
        this.pos += 2;
        continue;
      }
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          const content = this.src.slice(start, this.pos);
          this.pos += 1;
          return content;
        }
      }
      this.pos += 1;
    }
    return this.src.slice(start);
  }

  private readOptionalBracket(): string | null {
    this.skipWhitespace();
    if (this.src[this.pos] !== "[") {
      return null;
    }
    this.pos += 1;
    const start = this.pos;
    let depth = 1;
    while (this.pos < this.src.length && depth > 0) {
      const ch = this.src[this.pos];
      if (ch === "\\") {
        this.pos += 2;
        continue;
      }
      if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          const content = this.src.slice(start, this.pos);
          this.pos += 1;
          return content;
        }
      }
      this.pos += 1;
    }
    return this.src.slice(start);
  }

  private readDelimiter(): string {
    this.skipWhitespace();
    const ch = this.src[this.pos];
    if (ch === undefined) {
      return "";
    }
    if (ch === "\\") {
      this.pos += 1;
      const cmd = this.readCommandName();
      return OPERATORS_AND_SYMBOLS[cmd] ?? cmd;
    }
    this.pos += 1;
    return ch;
  }

  private readCommandName(): string {
    const first = this.src[this.pos];
    if (first === undefined) {
      return "";
    }
    if (!/[a-zA-Z]/.test(first)) {
      this.pos += 1;
      return first;
    }
    const start = this.pos;
    while (this.pos < this.src.length && /[a-zA-Z]/.test(this.src[this.pos] ?? "")) {
      this.pos += 1;
    }
    return this.src.slice(start, this.pos);
  }

  private isAtRightCommand(): boolean {
    return (
      this.src.slice(this.pos).startsWith("\\right") &&
      !/[a-zA-Z]/.test(this.src[this.pos + 6] ?? "")
    );
  }

  private parseSequence(stopBeforeRight = false): MathNode[] {
    const nodes: MathNode[] = [];

    while (this.pos < this.src.length) {
      this.skipWhitespace();
      if (this.pos >= this.src.length) {
        break;
      }

      const ch = this.src[this.pos];
      if (ch === "}") {
        break;
      }
      if (stopBeforeRight && this.isAtRightCommand()) {
        break;
      }

      const item = this.parseScriptedAtom();
      if (item) {
        nodes.push(item);
      }
    }

    return groupScriptedDelimiters(nodes);
  }

  private parseScriptedAtom(): MathNode | null {
    const atom = this.parseAtom();
    if (!atom) {
      return null;
    }

    let sub: MathNode | null = null;
    let sup: MathNode | null = null;

    while (true) {
      this.skipWhitespace();
      const next = this.src[this.pos];
      if (next === "_" && sub === null) {
        this.pos += 1;
        sub = this.parseAtom() ?? { tag: "mrow", children: [] };
        continue;
      }
      if (next === "^" && sup === null) {
        this.pos += 1;
        sup = this.parseAtom() ?? { tag: "mrow", children: [] };
        continue;
      }
      break;
    }

    if (!sub && !sup) {
      return atom;
    }

    const useUnderOver =
      this.displayMode &&
      ((atom.tag === "mo" && Object.values(LARGE_LIMIT_OPS).includes(atom.text)) ||
        (atom.tag === "mi" && LIMIT_FUNCTIONS.has(atom.text)));

    if (useUnderOver) {
      if (sub && sup) {
        return { tag: "munderover", base: atom, under: sub, over: sup };
      }
      if (sub) {
        return { tag: "munder", base: atom, under: sub };
      }
      if (sup) {
        return { tag: "mover", base: atom, over: sup };
      }
    }

    if (sub && sup) {
      return { tag: "msubsup", base: atom, sub, sup };
    }
    if (sub) {
      return { tag: "msub", base: atom, sub };
    }
    if (sup) {
      return { tag: "msup", base: atom, sup };
    }
    return atom;
  }

  private parseAtom(): MathNode | null {
    this.skipWhitespace();
    if (this.pos >= this.src.length) {
      return null;
    }

    const ch = this.src[this.pos];
    if (ch === undefined || ch === "}") {
      return null;
    }

    // 组 `{...}`
    if (ch === "{") {
      this.pos += 1;
      const inner = this.parseSequence();
      if (this.src[this.pos] === "}") {
        this.pos += 1;
      }
      return wrapMrow(inner);
    }

    // 数字
    if (/[0-9]/.test(ch)) {
      const start = this.pos;
      while (
        this.pos < this.src.length &&
        /[0-9.]/.test(this.src[this.pos] ?? "")
      ) {
        this.pos += 1;
      }
      return { tag: "mn", text: this.src.slice(start, this.pos) };
    }

    // 变量字母
    if (/[a-zA-Z]/.test(ch)) {
      this.pos += 1;
      return { tag: "mi", text: ch };
    }

    // 命令 `\...`
    if (ch === "\\") {
      this.pos += 1;
      return this.parseCommand();
    }

    // 其他操作符或标点
    this.pos += 1;
    if (ch === "'") {
      return { tag: "mo", text: "′" };
    }
    if (ch === "-") {
      return { tag: "mo", text: "−" };
    }
    return { tag: "mo", text: ch };
  }

  private parseCommand(): MathNode {
    const cmd = this.readCommandName();

    if (cmd in SPACES) {
      return { tag: "mspace", width: SPACES[cmd] ?? "0.25em" };
    }

    if (cmd === "\\" || cmd === "cr") {
      return { tag: "mspace", width: "0.5em" };
    }

    if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
      const num = this.parseAtom() ?? { tag: "mrow", children: [] };
      const den = this.parseAtom() ?? { tag: "mrow", children: [] };
      return { tag: "mfrac", num, den };
    }

    if (cmd === "binom") {
      const num = this.parseAtom() ?? { tag: "mrow", children: [] };
      const den = this.parseAtom() ?? { tag: "mrow", children: [] };
      return {
        tag: "mrow",
        children: [
          { tag: "mo", text: "(", stretchy: true },
          { tag: "mfrac", num, den, linethickness: "0" },
          { tag: "mo", text: ")", stretchy: true },
        ],
      };
    }

    if (cmd === "sqrt") {
      const rootIndexRaw = this.readOptionalBracket();
      const body = this.parseAtom() ?? { tag: "mrow", children: [] };
      if (rootIndexRaw !== null) {
        const idxNode = new LatexParser(rootIndexRaw, false).parseDocument();
        return { tag: "mroot", base: body, index: idxNode };
      }
      return { tag: "msqrt", children: [body] };
    }

    if (cmd === "left") {
      const leftDelim = this.readDelimiter();
      const inner = this.parseSequence(true);
      let rightDelim = "";
      if (this.isAtRightCommand()) {
        this.pos += 6;
        rightDelim = this.readDelimiter();
      }
      const children: MathNode[] = [];
      if (leftDelim !== "" && leftDelim !== ".") {
        children.push({ tag: "mo", text: leftDelim, stretchy: true });
      }
      children.push(wrapMrow(inner));
      if (rightDelim !== "" && rightDelim !== ".") {
        children.push({ tag: "mo", text: rightDelim, stretchy: true });
      }
      return wrapMrow(children);
    }

    if (BIG_DELIM_COMMANDS.has(cmd)) {
      const delim = this.readDelimiter();
      if (delim !== "" && delim !== ".") {
        return { tag: "mo", text: delim, stretchy: true };
      }
      return { tag: "mrow", children: [] };
    }

    if (cmd === "text" || cmd === "textrm" || cmd === "mbox") {
      const text = this.readBalancedBracesRaw();
      return { tag: "mtext", text };
    }

    if (cmd === "mathrm" || cmd === "operatorname") {
      const raw = this.readBalancedBracesRaw();
      return { tag: "mi", text: raw, variant: "normal" };
    }

    if (cmd === "mathbf" || cmd === "boldsymbol") {
      const raw = this.readBalancedBracesRaw();
      return { tag: "mi", text: raw, variant: "bold" };
    }

    if (cmd === "mathbb") {
      const raw = this.readBalancedBracesRaw();
      return { tag: "mi", text: raw, variant: "double-struck" };
    }

    if (cmd === "mathcal") {
      const raw = this.readBalancedBracesRaw();
      return { tag: "mi", text: raw, variant: "script" };
    }

    if (cmd === "mathit") {
      const raw = this.readBalancedBracesRaw();
      return { tag: "mi", text: raw, variant: "italic" };
    }

    if (cmd in ACCENT_COMMANDS) {
      const base = this.parseAtom() ?? { tag: "mrow", children: [] };
      return {
        tag: "mover",
        base,
        over: { tag: "mo", text: ACCENT_COMMANDS[cmd] ?? "^" },
        accent: true,
      };
    }

    if (cmd === "underline") {
      const base = this.parseAtom() ?? { tag: "mrow", children: [] };
      return {
        tag: "munder",
        base,
        under: { tag: "mo", text: "_" },
        accentunder: true,
      };
    }

    if (cmd === "begin") {
      return this.parseEnvironment();
    }

    if (cmd in LARGE_LIMIT_OPS) {
      return { tag: "mo", text: LARGE_LIMIT_OPS[cmd] ?? "∑" };
    }

    if (cmd in INTEGRAL_OPS) {
      return { tag: "mo", text: INTEGRAL_OPS[cmd] ?? "∫" };
    }

    if (TEXT_FUNCTIONS.has(cmd) || LIMIT_FUNCTIONS.has(cmd)) {
      return { tag: "mi", text: cmd, variant: "normal" };
    }

    if (cmd in GREEK_LETTERS) {
      return { tag: "mi", text: GREEK_LETTERS[cmd] ?? cmd };
    }

    if (cmd in OPERATORS_AND_SYMBOLS) {
      return { tag: "mo", text: OPERATORS_AND_SYMBOLS[cmd] ?? cmd };
    }

    if (cmd === "%" || cmd === "$" || cmd === "&" || cmd === "#" || cmd === "_") {
      return { tag: "mo", text: cmd };
    }

    return { tag: "mi", text: cmd, variant: "normal" };
  }

  private parseEnvironment(): MathNode {
    const envName = this.readBalancedBracesRaw().trim();
    const endMarker = `\\end{${envName}}`;
    const endIdx = this.src.indexOf(endMarker, this.pos);
    const body =
      endIdx === -1
        ? this.src.slice(this.pos)
        : this.src.slice(this.pos, endIdx);
    this.pos = endIdx === -1 ? this.src.length : endIdx + endMarker.length;

    const rawRows = splitTopLevelMatrix(body, "\\\\", "&");
    const mtableRows: MathNode[][] = rawRows.map((row) =>
      row.map((cell) => new LatexParser(cell, false).parseDocument()),
    );

    const table: MathNode = {
      tag: "mtable",
      rows: mtableRows,
      rowspacing: "0.4ex",
      columnalign: envName === "cases" ? "left" : undefined,
    };

    const delimMap: Record<string, [string, string]> = {
      pmatrix: ["(", ")"],
      bmatrix: ["[", "]"],
      Bmatrix: ["{", "}"],
      vmatrix: ["|", "|"],
      Vmatrix: ["‖", "‖"],
      cases: ["{", ""],
    };

    const delims = delimMap[envName];
    if (!delims) {
      return table;
    }

    const children: MathNode[] = [];
    if (delims[0] !== "") {
      children.push({ tag: "mo", text: delims[0], stretchy: true });
    }
    children.push(table);
    if (delims[1] !== "") {
      children.push({ tag: "mo", text: delims[1], stretchy: true });
    }
    return wrapMrow(children);
  }
}

/** 将 LaTeX 公式文本编译为 MathML AST。 */
export function parseLatexToMathML(
  tex: string,
  displayMode: boolean,
): MathNode {
  return new LatexParser(tex, displayMode).parseDocument();
}
