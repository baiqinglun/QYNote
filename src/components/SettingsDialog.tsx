import { useWorkspaceViewMotion } from "../hooks/useWorkspaceViewMotion";
import { useEffect, useId, useRef } from "react";
import type { ThemeMode } from "../hooks/useTheme";
import type { GridDensity, SettingsSection } from "../lib/constants";
import {
  AiSection,
  AppearanceSection,
  EditorSection,
  FolderSection,
  IntegrationSection,
  McpSection,
  ProtectionSection,
  ShortcutsSection,
  SyncSection,
} from "./settings";
import {
  FolderIcon,
  CodeIcon,
  HistoryIcon,
  KeyboardIcon,
  LinkIcon,
  PlugIcon,
  RefreshIcon,
  SettingsIcon,
  SparklesIcon,
  SunIcon,
  XIcon,
} from "./Icons";

interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** 当前分区（受控）：App 层持有以便 rail 快捷键按钮深链直达 */
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  theme: ThemeMode;
  onToggleTheme: () => void;
  hasUnsavedChanges: boolean;
  onLibraryChanged: () => void;
  gridDensity: GridDensity;
  onGridDensityChange: (density: GridDensity) => void;
  latexHintsEnabled: boolean;
  onLatexHintsEnabledChange: (enabled: boolean) => void;
}

/** 左导航分区项：图标 + 文案，当前分区高亮。 */
const SECTION_ITEMS: { key: SettingsSection; label: string; icon: JSX.Element }[] = [
  { key: "appearance", label: "外观", icon: <SunIcon size={15} /> },
  { key: "editor", label: "编辑器", icon: <CodeIcon size={15} /> },
  { key: "folders", label: "文件夹", icon: <FolderIcon size={15} /> },
  { key: "sync", label: "同步", icon: <RefreshIcon size={15} /> },
  { key: "protection", label: "数据保护", icon: <HistoryIcon size={15} /> },
  { key: "ai", label: "AI", icon: <SparklesIcon size={15} /> },
  { key: "integrations", label: "集成", icon: <PlugIcon size={15} /> },
  { key: "mcp", label: "MCP", icon: <LinkIcon size={15} /> },
  { key: "shortcuts", label: "快捷键", icon: <KeyboardIcon size={15} /> },
];

/** 应用偏好设置弹窗：左侧分区导航 + 右侧内容区（外观/文件夹/同步/AI/集成/快捷键）。 */
export function SettingsDialog({
  isOpen,
  onClose,
  section,
  onSectionChange,
  theme,
  onToggleTheme,
  hasUnsavedChanges,
  onLibraryChanged,
  gridDensity,
  onGridDensityChange,
  latexHintsEnabled,
  onLatexHintsEnabledChange,
}: SettingsDialogProps): JSX.Element | null {
  const titleId = useId();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const sectionRef = useRef<HTMLDivElement>(null);
  useWorkspaceViewMotion(sectionRef, section);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    closeButtonRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  const renderSection = (): JSX.Element => {
    switch (section) {
      case "editor":
        return <EditorSection latexHintsEnabled={latexHintsEnabled} onLatexHintsEnabledChange={onLatexHintsEnabledChange} />;
      case "appearance":
        return (
          <AppearanceSection
            theme={theme}
            onToggleTheme={onToggleTheme}
            gridDensity={gridDensity}
            onGridDensityChange={onGridDensityChange}
          />
        );
      case "folders":
        return (
          <FolderSection
            isOpen={isOpen}
            hasUnsavedChanges={hasUnsavedChanges}
            onLibraryChanged={onLibraryChanged}
          />
        );
      case "sync":
        return <SyncSection isOpen={isOpen} />;
      case "protection":
        return <ProtectionSection isOpen={isOpen} />;
      case "ai":
        return <AiSection isOpen={isOpen} />;
      case "integrations":
        return <IntegrationSection isOpen={isOpen} />;
      case "mcp":
        return <McpSection isOpen={isOpen} />;
      case "shortcuts":
        return <ShortcutsSection />;
    }
  };

  return (
    <div
      className="settings-dialog compact-fullscreen fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={onClose} />
      {/* 壳层固定宽高：分区切换时尺寸不随内容高度跳动；小视口下按视口收敛。
          右内容区在固定高度内自行滚动（scrollable 容器保持不变） */}
      <div className="settings-dialog__shell relative z-10 flex flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg">
        {/* 标题栏 */}
        <div className="settings-dialog__header flex shrink-0 items-center justify-between border-b border-border-subtle px-6 py-4">
          <div className="flex items-center gap-2">
            <SettingsIcon size={17} className="text-accent" />
            <h2 id={titleId} className="text-base font-semibold text-fg">
              偏好设置
            </h2>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            title="关闭设置"
            aria-label="关闭设置"
            className="grid h-9 w-9 place-items-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg"
          >
            <XIcon size={16} />
          </button>
        </div>

        {/* 左导航 + 右内容 */}
        <div className="settings-dialog__body flex min-h-0 flex-1">
          <nav
            aria-label="设置分区"
            className="settings-dialog__nav shrink-0 overflow-auto border-border-subtle"
          >
            <ul className="settings-dialog__nav-list">
              {SECTION_ITEMS.map((item) => {
                const active = section === item.key;
                return (
                  <li key={item.key}>
                    <button
                      type="button"
                      onClick={() => onSectionChange(item.key)}
                      aria-current={active ? "true" : undefined}
                      className="settings-dialog__nav-item text-sm"
                    >
                      <span className="text-accent">
                        {item.icon}
                      </span>
                      <span className="truncate">{item.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          <div
            ref={sectionRef}
            data-settings-section={section}
            className="settings-dialog__content scrollable min-w-0 flex-1 overflow-y-auto"
            style={{ scrollbarGutter: "stable" }}
          >
            {renderSection()}
          </div>
        </div>
      </div>
    </div>
  );
}
