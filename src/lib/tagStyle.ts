import type { CSSProperties } from "react";

export type TagColorMode = "multi" | "single";

export type TagColorKey =
  | "slate"
  | "sky"
  | "emerald"
  | "amber"
  | "rose"
  | "violet"
  | "teal"
  | "orange"
  | "indigo"
  | "pink"
  | "cyan";

export interface TagColorOption {
  key: TagColorKey;
  label: string;
  hue: number;
  sat: number;
  swatch: string;
}

export interface TagStylePrefs {
  colorMode: TagColorMode;
  singleColor: TagColorKey;
  intensity: number;
}

export interface TagPillCSSProperties extends CSSProperties {
  "--tag-bg": string;
  "--tag-bg-hover": string;
  "--tag-border": string;
  "--tag-fg": string;
  "--tag-bg-dark": string;
  "--tag-bg-hover-dark": string;
  "--tag-border-dark": string;
  "--tag-fg-dark": string;
}

export interface TagPillAppearance {
  className: string;
  style: TagPillCSSProperties;
}

export const DEFAULT_TAG_STYLE_PREFS: TagStylePrefs = {
  colorMode: "multi",
  singleColor: "sky",
  intensity: 45,
};

export const TAG_COLOR_OPTIONS: readonly [TagColorOption, ...TagColorOption[]] = [
  { key: "slate", label: "素灰", hue: 215, sat: 16, swatch: "hsl(215 16% 52%)" },
  { key: "sky", label: "天蓝", hue: 204, sat: 82, swatch: "hsl(204 82% 50%)" },
  { key: "emerald", label: "翠绿", hue: 158, sat: 68, swatch: "hsl(158 68% 50%)" },
  { key: "amber", label: "琥珀", hue: 36, sat: 86, swatch: "hsl(36 86% 50%)" },
  { key: "rose", label: "玫红", hue: 348, sat: 80, swatch: "hsl(348 80% 50%)" },
  { key: "violet", label: "靛紫", hue: 264, sat: 76, swatch: "hsl(264 76% 50%)" },
  { key: "teal", label: "青碧", hue: 174, sat: 68, swatch: "hsl(174 68% 50%)" },
  { key: "orange", label: "暖橙", hue: 24, sat: 86, swatch: "hsl(24 86% 50%)" },
  { key: "indigo", label: "藏蓝", hue: 234, sat: 76, swatch: "hsl(234 76% 50%)" },
  { key: "pink", label: "樱粉", hue: 326, sat: 76, swatch: "hsl(326 76% 50%)" },
  { key: "cyan", label: "湖青", hue: 192, sat: 76, swatch: "hsl(192 76% 50%)" },
];

const MULTI_COLOR_OPTIONS: readonly [TagColorOption, ...TagColorOption[]] = [
  TAG_COLOR_OPTIONS[1] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[2] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[3] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[4] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[5] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[6] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[7] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[8] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[9] ?? TAG_COLOR_OPTIONS[0],
  TAG_COLOR_OPTIONS[10] ?? TAG_COLOR_OPTIONS[0],
];

const VALID_COLOR_KEYS = new Set<string>(TAG_COLOR_OPTIONS.map((item) => item.key));

/** 校验是否为合法的单色胶囊色相键。 */
export function isTagColorKey(value: unknown): value is TagColorKey {
  return typeof value === "string" && VALID_COLOR_KEYS.has(value);
}

/** 将颜色深浅值规范到 0~100 的整数区间。 */
export function clampTagIntensity(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_TAG_STYLE_PREFS.intensity;
  }
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** 使用 FNV-1a 32 位哈希保证多色模式下同一标签在各视图中颜色一致。 */
function hashTagName(tag: string): number {
  const normalized = tag.trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function lerp(start: number, end: number, t: number): number {
  return start + (end - start) * t;
}

function pickColorOption(tag: string, prefs: TagStylePrefs): TagColorOption {
  if (prefs.colorMode === "single") {
    return (
      TAG_COLOR_OPTIONS.find((item) => item.key === prefs.singleColor) ??
      TAG_COLOR_OPTIONS[0]
    );
  }
  const index = hashTagName(tag) % MULTI_COLOR_OPTIONS.length;
  return MULTI_COLOR_OPTIONS[index] ?? MULTI_COLOR_OPTIONS[0];
}

/** 根据标签名与用户配色偏好生成兼容浅色/深色主题的胶囊样式与类名。 */
export function getTagPillAppearance(
  tag: string,
  prefs: TagStylePrefs,
  options?: { active?: boolean; interactive?: boolean },
): TagPillAppearance {
  const { hue, sat } = pickColorOption(tag, prefs);
  const t = clampTagIntensity(prefs.intensity) / 100;
  const active = Boolean(options?.active);
  const interactive = Boolean(options?.interactive);

  const className = [
    "tag-pill",
    interactive ? "tag-pill-interactive" : "",
    active ? "shadow-sm" : "",
  ]
    .filter(Boolean)
    .join(" ");

  if (active) {
    const activeSat = sat <= 20 ? sat : Math.min(88, sat);
    const activeBgL = sat <= 20 ? lerp(46, 28, t) : lerp(52, 36, t);
    const activeHoverL = Math.max(24, activeBgL - 4);
    const darkActiveBgL = lerp(64, 48, t);
    const darkActiveHoverL = Math.min(72, darkActiveBgL + 4);

    return {
      className,
      style: {
        "--tag-bg": `hsl(${hue} ${activeSat}% ${activeBgL.toFixed(1)}%)`,
        "--tag-bg-hover": `hsl(${hue} ${activeSat}% ${activeHoverL.toFixed(1)}%)`,
        "--tag-border": `hsl(${hue} ${activeSat}% ${activeBgL.toFixed(1)}%)`,
        "--tag-fg": "#ffffff",
        "--tag-bg-dark": `hsl(${hue} ${activeSat}% ${darkActiveBgL.toFixed(1)}%)`,
        "--tag-bg-hover-dark": `hsl(${hue} ${activeSat}% ${darkActiveHoverL.toFixed(1)}%)`,
        "--tag-border-dark": `hsl(${hue} ${activeSat}% ${darkActiveBgL.toFixed(1)}%)`,
        "--tag-fg-dark": darkActiveBgL >= 54 ? "hsl(240 10% 8%)" : "#ffffff",
      },
    };
  }

  const bgSat = lerp(sat * 0.45, Math.min(92, sat * 0.96), t);
  const bgL = lerp(97.5, 81, t);
  const hoverL = Math.max(74, bgL - 4.5);
  const bdSat = lerp(sat * 0.4, Math.min(88, sat * 0.9), t);
  const bdL = lerp(90, 64, t);
  const fgSat = lerp(sat * 0.65, Math.min(92, sat * 0.95), t);
  const fgL = hue >= 20 && hue <= 55 ? lerp(36, 22, t) : lerp(42, 24, t);

  const darkSat = Math.min(88, sat);
  const darkBgAlpha = lerp(0.08, 0.36, t);
  const darkHoverAlpha = Math.min(0.48, darkBgAlpha + 0.08);
  const darkBdAlpha = lerp(0.18, 0.56, t);
  const darkFgL = sat <= 20 ? lerp(80, 88, t) : lerp(84, 72, t);

  return {
    className,
    style: {
      "--tag-bg": `hsl(${hue} ${bgSat.toFixed(1)}% ${bgL.toFixed(1)}%)`,
      "--tag-bg-hover": `hsl(${hue} ${bgSat.toFixed(1)}% ${hoverL.toFixed(1)}%)`,
      "--tag-border": `hsl(${hue} ${bdSat.toFixed(1)}% ${bdL.toFixed(1)}%)`,
      "--tag-fg": `hsl(${hue} ${fgSat.toFixed(1)}% ${fgL.toFixed(1)}%)`,
      "--tag-bg-dark": `hsl(${hue} ${darkSat}% 54% / ${darkBgAlpha.toFixed(2)})`,
      "--tag-bg-hover-dark": `hsl(${hue} ${darkSat}% 54% / ${darkHoverAlpha.toFixed(2)})`,
      "--tag-border-dark": `hsl(${hue} ${darkSat}% 60% / ${darkBdAlpha.toFixed(2)})`,
      "--tag-fg-dark": `hsl(${hue} ${darkSat}% ${darkFgL.toFixed(1)}%)`,
    },
  };
}
