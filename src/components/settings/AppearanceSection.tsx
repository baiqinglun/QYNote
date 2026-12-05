import { useTagStyle } from "../../hooks";
import type { ThemeMode } from "../../hooks/useTheme";
import type { GridDensity } from "../../lib/constants";
import { TAG_COLOR_OPTIONS } from "../../lib/tagStyle";
import { MoonIcon, SunIcon, TagIcon } from "../Icons";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { DEFAULT_BODY_TYPOGRAPHY, setBodyTypography, useBodyTypography } from "../../hooks/useBodyTypography";
import { DEFAULT_INTERFACE_TYPOGRAPHY, setInterfaceTypography, useInterfaceTypography } from "../../hooks/useInterfaceTypography";

const PREVIEW_TAGS = ["研究", "灵感", "架构", "读书笔记", "待办"];
const rowClass = "grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-x-3 gap-y-2";
const labelClass = "pt-2 text-xs text-fg-secondary";
const selectClass = "w-full rounded-md border border-border bg-canvas px-2 py-1.5 text-sm text-fg";

const INTENSITY_PRESETS: { value: number; label: string }[] = [
  { value: 15, label: "极浅 15%" },
  { value: 45, label: "适中 45%" },
  { value: 85, label: "浓郁 85%" },
];

const GRID_DENSITY_OPTIONS: { value: GridDensity; label: string }[] = [
  { value: "comfortable", label: "舒适" },
  { value: "compact", label: "紧凑" },
];

interface AppearanceSectionProps {
  theme: ThemeMode;
  onToggleTheme: () => void;
  gridDensity: GridDensity;
  onGridDensityChange: (density: GridDensity) => void;
}

/** 外观分区：界面主题、笔记网格密度与标签胶囊配色。 */
export function AppearanceSection({
  theme,
  onToggleTheme,
  gridDensity,
  onGridDensityChange,
}: AppearanceSectionProps): JSX.Element {
  const { prefs, setColorMode, setSingleColor, setIntensity, resetTagStyle, getTagPillProps } =
    useTagStyle();
  const typography = useBodyTypography();
  const interfaceTypography = useInterfaceTypography();
  const fonts = useQuery({ queryKey: ["system-fonts"], queryFn: api.listSystemFonts, staleTime: 60_000 });

  return (
    <div className="space-y-5">
      {/* 界面主题 */}
      <section className={rowClass}>
        <div className="pt-1">
          <div className="text-sm font-medium text-fg">界面主题</div>
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex w-fit items-center gap-1.5 rounded-md border border-border bg-subtle px-3 py-1.5 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
        >
          {theme === "dark" ? (
            <>
              <MoonIcon size={14} />
              <span>深色炭灰</span>
            </>
          ) : (
            <>
              <SunIcon size={14} />
              <span>浅色纸墨</span>
            </>
          )}
        </button>
      </section>

      <hr className="border-border-subtle" />

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <h3 className="text-sm font-medium text-fg">界面字体</h3>
          <button type="button" onClick={() => setInterfaceTypography(DEFAULT_INTERFACE_TYPOGRAPHY)} className="text-xs text-fg-muted hover:text-accent">恢复默认</button>
        </div>
        <label className={rowClass}><span className={labelClass}>字体</span>
          <select value={interfaceTypography.family} onChange={(event) => setInterfaceTypography({ ...interfaceTypography, family: event.currentTarget.value })} className={selectClass}>
            <option value="">系统默认</option>
            {interfaceTypography.family && !fonts.data?.includes(interfaceTypography.family) && <option value={interfaceTypography.family}>{interfaceTypography.family}</option>}
            {fonts.data?.map((font) => <option key={font} value={font}>{font}</option>)}
          </select>
        </label>
        <label className={rowClass}><span className={labelClass}>界面字号</span>
          <select value={interfaceTypography.scale} onChange={(event) => setInterfaceTypography({ ...interfaceTypography, scale: Number(event.currentTarget.value) })} className={selectClass}>
            {[90, 100, 110, 120].map((scale) => <option key={scale} value={scale}>{scale}%{scale === 100 ? "（默认）" : ""}</option>)}
          </select>
        </label>
        <div className={rowClass}><span /><p className="text-xs text-fg-muted">影响菜单、按钮和弹窗文字。</p></div>
      </section>

      <hr className="border-border-subtle" />

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-4">
          <h3 className="text-sm font-medium text-fg">正文字体</h3>
          <button type="button" onClick={() => setBodyTypography(DEFAULT_BODY_TYPOGRAPHY)} className="text-xs text-fg-muted hover:text-accent">恢复默认</button>
        </div>
        <label className={rowClass}><span className={labelClass}>字体</span>
          <select value={typography.family} onChange={(event) => setBodyTypography({ ...typography, family: event.currentTarget.value })} className={selectClass}>
            <option value="">系统默认</option>
            {typography.family && !fonts.data?.includes(typography.family) && <option value={typography.family}>{typography.family}</option>}
            {fonts.data?.map((font) => <option key={font} value={font}>{font}</option>)}
          </select>
        </label>
        {fonts.isLoading && <div className={rowClass}><span /><p className="text-xs text-fg-muted">正在读取系统字体…</p></div>}
        {fonts.isError && <div className={rowClass}><span /><p role="alert" className="text-xs text-danger">读取系统字体失败，请重新打开设置重试。</p></div>}
          <label className={rowClass}><span className={labelClass}>大小（px）</span>
            <select value={typography.size} onChange={(event) => setBodyTypography({ ...typography, size: Number(event.currentTarget.value) })} className={selectClass}>
              {Array.from({ length: 41 }, (_, index) => 12 + index * 0.5).map((size) => <option key={size} value={size}>{size}</option>)}
            </select>
          </label>
          <label className={rowClass}><span className={labelClass}>粗细</span>
            <select value={typography.weight} onChange={(event) => setBodyTypography({ ...typography, weight: Number(event.currentTarget.value) })} className={selectClass}>
              {[100, 200, 300, 400, 500, 600, 700, 800, 900].map((weight) => <option key={weight} value={weight}>{weight}{weight === 400 ? "（常规）" : weight === 700 ? "（粗体）" : ""}</option>)}
            </select>
          </label>
        <div className={rowClass}><span className={labelClass}>预览</span><p className="min-w-0 rounded-md border border-border-subtle bg-list p-3 text-fg" style={{ fontFamily: "var(--markdown-font-family)", fontSize: "var(--markdown-font-size)", fontWeight: "var(--markdown-font-weight)", overflowWrap: "anywhere" }}>正文预览 The quick brown fox 123</p></div>
      </section>

      <hr className="border-border-subtle" />

      {/* 笔记网格密度 */}
      <section className={rowClass}>
        <div className="pt-1">
          <div className="text-sm font-medium text-fg">网格密度</div>
        </div>
        <div
          role="group"
          aria-label="网格密度"
          className="inline-flex w-fit rounded-md border border-border bg-subtle p-0.5"
        >
          {GRID_DENSITY_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => onGridDensityChange(option.value)}
              className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                gridDensity === option.value
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      </section>

      <hr className="border-border-subtle" />

      {/* 标签胶囊样式 */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <TagIcon size={15} className="text-accent" />
            <h3 className="text-sm font-medium text-fg">标签胶囊配色</h3>
          </div>
          <button
            type="button"
            onClick={resetTagStyle}
            className="text-xs text-fg-muted transition-colors hover:text-accent"
          >
            恢复默认
          </button>
        </div>

        {/* 实时预览 */}
        <div className={rowClass}>
          <span className={labelClass}>效果预览</span>
          <div className="min-w-0 rounded-md border border-border-subtle bg-list p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {PREVIEW_TAGS.map((tag) => {
              const pill = getTagPillProps(tag, { interactive: true });
              return (
                <span
                  key={tag}
                  style={pill.style}
                  className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors ${pill.className}`}
                >
                  #{tag}
                </span>
              );
            })}
            {(() => {
              const activePill = getTagPillProps("当前筛选", {
                active: true,
                interactive: true,
              });
              return (
                <span
                  style={activePill.style}
                  className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors ${activePill.className}`}
                >
                  #当前筛选
                </span>
              );
            })()}
          </div>
          </div>
        </div>

        {/* 色彩模式 */}
        <div className={rowClass}>
          <span className={labelClass}>色彩模式</span>
          <div
            role="group"
            aria-label="标签色彩模式"
            className="inline-flex w-fit rounded-md border border-border bg-subtle p-0.5"
          >
            <button
              type="button"
              onClick={() => setColorMode("multi")}
              className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                prefs.colorMode === "multi"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              多色
            </button>
            <button
              type="button"
              onClick={() => setColorMode("single")}
              className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                prefs.colorMode === "single"
                  ? "bg-elevated text-fg shadow-sm"
                  : "text-fg-muted hover:text-fg"
              }`}
            >
              单色
            </button>
          </div>
        </div>

        {/* 单色色相选择 */}
        {prefs.colorMode === "single" ? (
          <div className={rowClass}>
            <span className={labelClass}>单色色相</span>
            <div className="grid min-w-0 grid-cols-2 gap-1.5 sm:grid-cols-3">
              {TAG_COLOR_OPTIONS.map((option) => {
                const selected = prefs.singleColor === option.key;
                return (
                  <button
                    key={option.key}
                    type="button"
                    onClick={() => setSingleColor(option.key)}
                    aria-pressed={selected}
                    className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors ${
                      selected
                        ? "border-accent bg-accent-soft/60 font-medium text-fg ring-1 ring-accent"
                        : "border-border bg-canvas text-fg-secondary hover:bg-hover"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className="h-3 w-3 shrink-0 rounded-full ring-1 ring-black/10 dark:ring-white/20"
                      style={{ backgroundColor: option.swatch }}
                    />
                    <span className="truncate">{option.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* 颜色深浅调节 */}
        <div className={rowClass}>
          <span className={labelClass}>颜色深浅</span>
          <div className="min-w-0 space-y-2 pt-1">
          <div className="text-right text-xs tabular-nums text-fg-secondary">{prefs.intensity}%</div>
          <div className="flex items-center gap-2.5">
            <span className="text-[11px] text-fg-muted">浅</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={prefs.intensity}
              aria-label="标签颜色深浅"
              onChange={(event) => setIntensity(Number(event.target.value))}
              className="h-1.5 flex-1 cursor-pointer accent-accent"
            />
            <span className="text-[11px] text-fg-muted">深</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {INTENSITY_PRESETS.map((preset) => {
              const active = prefs.intensity === preset.value;
              return (
                <button
                  key={preset.value}
                  type="button"
                  onClick={() => setIntensity(preset.value)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                    active
                      ? "border-accent bg-accent-soft font-medium text-accent"
                      : "border-border bg-subtle text-fg-secondary hover:bg-hover hover:text-fg"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
          </div>
        </div>
      </section>
    </div>
  );
}
