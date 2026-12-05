import { createElement, useMemo, type ReactNode } from "react";
import { parseLatexToMathML, type MathNode } from "../lib/latexMath";

interface MathFormulaProps {
  tex: string;
  display?: boolean;
}

function m(
  tag: string,
  props: Record<string, string | undefined> | null,
  ...children: ReactNode[]
): JSX.Element {
  return createElement(tag, props, ...children);
}

function renderMathNode(node: MathNode, key: string): JSX.Element {
  switch (node.tag) {
    case "mrow": {
      return m(
        "mrow",
        { key },
        ...node.children.map((child, idx) => renderMathNode(child, `${key}-${idx}`)),
      );
    }
    case "mi": {
      return m(
        "mi",
        { key, mathvariant: node.variant },
        node.text,
      );
    }
    case "mn": {
      return m("mn", { key }, node.text);
    }
    case "mo": {
      return m(
        "mo",
        {
          key,
          stretchy: node.stretchy ? "true" : undefined,
          lspace: node.lspace,
          rspace: node.rspace,
        },
        node.text,
      );
    }
    case "mtext": {
      return m("mtext", { key }, node.text);
    }
    case "mspace": {
      return m("mspace", { key, width: node.width });
    }
    case "mfrac": {
      return m(
        "mfrac",
        { key, linethickness: node.linethickness },
        renderMathNode(node.num, `${key}-num`),
        renderMathNode(node.den, `${key}-den`),
      );
    }
    case "msqrt": {
      return m(
        "msqrt",
        { key },
        ...node.children.map((child, idx) => renderMathNode(child, `${key}-${idx}`)),
      );
    }
    case "mroot": {
      return m(
        "mroot",
        { key },
        renderMathNode(node.base, `${key}-base`),
        renderMathNode(node.index, `${key}-idx`),
      );
    }
    case "msub": {
      return m(
        "msub",
        { key },
        renderMathNode(node.base, `${key}-base`),
        renderMathNode(node.sub, `${key}-sub`),
      );
    }
    case "msup": {
      return m(
        "msup",
        { key },
        renderMathNode(node.base, `${key}-base`),
        renderMathNode(node.sup, `${key}-sup`),
      );
    }
    case "msubsup": {
      return m(
        "msubsup",
        { key },
        renderMathNode(node.base, `${key}-base`),
        renderMathNode(node.sub, `${key}-sub`),
        renderMathNode(node.sup, `${key}-sup`),
      );
    }
    case "munder": {
      return m(
        "munder",
        { key, accentunder: node.accentunder ? "true" : undefined },
        renderMathNode(node.base, `${key}-base`),
        renderMathNode(node.under, `${key}-under`),
      );
    }
    case "mover": {
      return m(
        "mover",
        { key, accent: node.accent ? "true" : undefined },
        renderMathNode(node.base, `${key}-base`),
        renderMathNode(node.over, `${key}-over`),
      );
    }
    case "munderover": {
      return m(
        "munderover",
        { key },
        renderMathNode(node.base, `${key}-base`),
        renderMathNode(node.under, `${key}-under`),
        renderMathNode(node.over, `${key}-over`),
      );
    }
    case "mtable": {
      return m(
        "mtable",
        { key, rowspacing: node.rowspacing, columnalign: node.columnalign },
        ...node.rows.map((row, rowIdx) =>
          m(
            "mtr",
            { key: `${key}-r${rowIdx}` },
            ...row.map((cell, colIdx) =>
              m(
                "mtd",
                { key: `${key}-r${rowIdx}-c${colIdx}` },
                renderMathNode(cell, `${key}-r${rowIdx}-c${colIdx}-node`),
              ),
            ),
          ),
        ),
      );
    }
  }
}

/** 原生 MathML 数学公式渲染组件（支持行内与行间模式）。 */
export function MathFormula({ tex, display = false }: MathFormulaProps): JSX.Element {
  const rootNode = useMemo(
    () => parseLatexToMathML(tex, display),
    [tex, display],
  );

  const mathEl = m(
    "math",
    {
      xmlns: "http://www.w3.org/1998/Math/MathML",
      display: display ? "block" : "inline",
    },
    renderMathNode(rootNode, "root"),
  );

  if (display) {
    return (
      <span
        title={tex}
        className="math-formula math-formula--block scrollable my-4 block overflow-x-auto py-1.5 text-center"
      >
        {mathEl}
      </span>
    );
  }

  return (
    <span title={tex} className="math-formula math-formula--inline mx-0.5 inline-block align-middle">
      {mathEl}
    </span>
  );
}
