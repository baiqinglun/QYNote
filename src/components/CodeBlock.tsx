import { useEffect, useMemo, useRef, useState } from "react";
import hljs from "highlight.js/lib/common";
import { useCodeLineNumbers, useCodeTheme } from "../hooks/useCodeTheme";
import { CheckIcon, CopyIcon } from "./Icons";

interface CodeBlockProps { code: string; language: string; }

export function CodeBlock({ code, language }: CodeBlockProps): JSX.Element {
  const theme = useCodeTheme();
  const lineNumbers = useCodeLineNumbers();
  const containerRef = useRef<HTMLDivElement>(null);
  const [nearViewport, setNearViewport] = useState(false);
  const [feedback, setFeedback] = useState<"idle" | "copied" | "error">("idle");
  const name = language.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const highlighted = useMemo(() => {
    if (!nearViewport || theme === "none" || !name || !hljs.getLanguage(name)) return null;
    return hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
  }, [code, name, theme, nearViewport]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof IntersectionObserver === "undefined") { setNearViewport(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setNearViewport(true); observer.disconnect(); }
    }, { rootMargin: "300px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (feedback === "idle") return;
    const timer = window.setTimeout(() => setFeedback("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  const copy = async () => {
    try { await navigator.clipboard.writeText(code); setFeedback("copied"); }
    catch { setFeedback("error"); }
  };

  return (
    <div ref={containerRef} className="code-block" data-code-theme={theme}>
      <div className="code-block__header">
        <span className="code-block__language">{name || "纯文本"}</span>
        <button type="button" className="code-block__copy" onMouseDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); void copy(); }} aria-label="复制代码">
          {feedback === "copied" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          {feedback === "copied" ? "已复制" : feedback === "error" ? "复制失败" : "复制"}
        </button>
      </div>
      <div className="code-block__body">
        {lineNumbers ? <div className="code-block__lines" aria-hidden="true">{code.split("\n").map((_, index) => <div key={index}>{index + 1}</div>)}</div> : null}
        <pre><code className="hljs" {...(highlighted === null ? { children: code } : { dangerouslySetInnerHTML: { __html: highlighted } })} /></pre>
      </div>
      <span className="sr-only" role="status">{feedback === "copied" ? "代码已复制" : feedback === "error" ? "复制代码失败" : ""}</span>
    </div>
  );
}
