import { useWorkspaceViewMotion } from "../hooks/useWorkspaceViewMotion";
import { useOutlineMatchLevel, useOutlineNumbering } from "../hooks/useOutlineNumbering";
import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  useNoteChangelog,
  useNoteLinks,
  useUpdateRevisionSummary,
} from "../hooks";
import type { InspectorPlacement, InspectorTab } from "../hooks/useLayoutPrefs";
import { api } from "../lib/api";
import { KIND_LABELS, RESOURCE_CATEGORY_LABELS } from "../lib/constants";
import { formatFullLocalTime, formatRelativeTime } from "../lib/format";
import type { OutlineHeading } from "../lib/markdown";
import type { NoteProperty } from "../lib/types";
import { NoteProperties } from "./NoteProperties";
import { TagInput } from "./TagInput";
import {
  AlertIcon,
  ChevronRightIcon,
  ArrowDownLeftIcon,
  ArrowUpRightIcon,
  CardIcon,
  CodeIcon,
  DocumentIcon,
  ExternalLinkIcon,
  FileIcon,
  FolderOpenIcon,
  HistoryIcon,
  ImageIcon,
  LinkIcon,
  ListIcon,
  PanelRightIcon,
  PlusIcon,
  SettingsIcon,
  SpinnerIcon,
  TableIcon,
  XIcon,
} from "./Icons";

interface NoteInspectorPanelProps {
  id: string;
  desktop?: {
    label: string;
    placement: InspectorPlacement;
    onPlacementChange: (placement: InspectorPlacement) => void;
    onClose: () => void;
  };
  properties: NoteProperty[];
  setProperties: Dispatch<SetStateAction<NoteProperty[]>>;
  tags: string[];
  setTags: Dispatch<SetStateAction<string[]>>;
  tagDraft: string;
  setTagDraft: Dispatch<SetStateAction<string>>;
  noteId: string;
  headings: OutlineHeading[];
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  changeSummary: string;
  onChangeSummaryChange: (value: string) => void;
  onJumpHeading: (heading: OutlineHeading) => void;
  onNavigateNote: (id: string) => void;
  onNavigateResource?: (id: string) => void;
  onOpenLinkPicker: () => void;
  /** 载入指定历史版本内容到编辑器（保存后写入当前笔记） */
  onRestoreVersion?: (version: number) => Promise<void>;
}

const HEADING_INDENT: Record<OutlineHeading["level"], string> = {
  1: "pl-2 font-medium text-fg",
  2: "pl-4 text-fg-secondary",
  3: "pl-6 text-fg-secondary",
  4: "pl-8 text-fg-muted",
};

/** 编辑器右侧信息面板：标题大纲导航、正反链笔记与版本修改说明文件。 */
export function NoteInspectorPanel({
  id,
  desktop,
  properties, setProperties, tags, setTags, tagDraft, setTagDraft,
  noteId,
  headings,
  activeTab,
  onTabChange,
  changeSummary,
  onChangeSummaryChange,
  onJumpHeading,
  onNavigateNote,
  onNavigateResource,
  onOpenLinkPicker,
  onRestoreVersion,
}: NoteInspectorPanelProps): JSX.Element {
  const linksQuery = useNoteLinks(noteId);
  const changelogQuery = useNoteChangelog(noteId);
  const updateSummaryMutation = useUpdateRevisionSummary();

  const numbering = useOutlineNumbering();
  const matchLevel = useOutlineMatchLevel();
  const highestLevel = headings.reduce((minimum, heading) => Math.min(minimum, heading.level), 4);
  const baseLevel = matchLevel ? 1 : highestLevel;
  const levelCounts = [0, 0, 0, 0];
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const stack: { level: number; number: number; key: string }[] = [];
  const counts = new Map<string, number>();
  const outlineRows = headings.map((heading) => {
    while (stack.length && (stack[stack.length - 1]?.level ?? 0) >= heading.level) stack.pop();
    const parent = stack[stack.length - 1]?.key ?? "root";
    const counterKey = `${parent}:${heading.level}`;
    const number = (counts.get(counterKey) ?? 0) + 1;
    counts.set(counterKey, number);
    const ancestors = [...stack];
    const depth = heading.level - baseLevel;
    for (let i = 0; i < depth; i += 1) {
      if (levelCounts[i] === 0) levelCounts[i] = 1;
    }
    levelCounts[depth] = (levelCounts[depth] ?? 0) + 1;
    levelCounts.fill(0, depth + 1);
    const label = levelCounts.slice(0, depth + 1).join(".");
    const key = `${parent}/${heading.level}:${heading.text}:${number}`;
    stack.push({ level: heading.level, number, key });
    return { heading, ancestors, label, key };
  });

  const [showRawInfo, setShowRawInfo] = useState(false);
  const [editingVersion, setEditingVersion] = useState<number | null>(null);
  const [editingDraft, setEditingDraft] = useState("");
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);

  const handleRestoreVersion = async (version: number) => {
    if (!onRestoreVersion) return;
    setInfoError(null);
    setRestoringVersion(version);
    try {
      await onRestoreVersion(version);
    } catch (error) {
      setInfoError(error instanceof Error ? error.message : "载入历史版本失败");
    } finally {
      setRestoringVersion(null);
    }
  };

  const outgoingCount = linksQuery.data?.outgoing.length ?? 0;
  const outgoingResourceCount = linksQuery.data?.outgoingResources.length ?? 0;
  const backlinkCount = linksQuery.data?.backlinks.length ?? 0;
  const totalLinkCount = outgoingCount + outgoingResourceCount + backlinkCount;
  const revisionCount = changelogQuery.data?.revisions.length ?? 0;

  const handleSaveEditedSummary = (version: number) => {
    const trimmed = editingDraft.trim();
    if (trimmed === "") {
      setInfoError("修改说明不能为空");
      return;
    }
    setInfoError(null);
    updateSummaryMutation.mutate(
      { noteId, version, summary: trimmed },
      {
        onSuccess: () => {
          setEditingVersion(null);
          setEditingDraft("");
        },
        onError: (err) => {
          setInfoError(err instanceof Error ? err.message : "更新说明失败");
        },
      },
    );
  };

  const handleOpenInfoFile = async () => {
    setInfoError(null);
    try {
      await api.openNoteChangelog(noteId);
    } catch (err) {
      setInfoError(err instanceof Error ? err.message : "打开说明文件失败");
    }
  };

  const handleRevealInfoFile = async () => {
    setInfoError(null);
    try {
      await api.revealNoteChangelog(noteId);
    } catch (err) {
      setInfoError(err instanceof Error ? err.message : "定位说明文件失败");
    }
  };

  const tabContentRef = useRef<HTMLDivElement>(null);
  useWorkspaceViewMotion(tabContentRef, activeTab);
  const tabs = [
    { key: "properties", label: "属性", Icon: SettingsIcon },
    { key: "outline", label: "目录", Icon: ListIcon, count: headings.length },
    { key: "links", label: "链接", Icon: LinkIcon, count: totalLinkCount },
    { key: "changelog", label: "说明", Icon: HistoryIcon, count: revisionCount },
  ] as const;
  const floating = desktop?.placement === "floating";
  const placementAction = floating ? "停靠为右侧栏" : "移至浮动窗口";

  return (
    <aside
      id={id}
      aria-label="笔记导航与信息面板"
      className="note-inspector flex h-full min-h-0 w-full flex-col bg-elevated"
      onKeyDown={desktop ? (event) => {
        if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          desktop.onClose();
        }
      } : undefined}
    >
      {desktop && (
        <header className="note-inspector__header">
          <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
            <PanelRightIcon size={16} className="text-accent" />
            <span className="truncate">{desktop.label}</span>
          </h2>
          <button
            type="button"
            className="note-inspector__action"
            title={placementAction}
            aria-label={placementAction}
            onClick={() => desktop.onPlacementChange(floating ? "docked" : "floating")}
          >
            {floating ? <PanelRightIcon size={16} /> : <ArrowUpRightIcon size={16} />}
          </button>
          <button type="button" className="note-inspector__action" title="关闭信息面板" aria-label="关闭信息面板" onClick={desktop.onClose}>
            <XIcon size={15} />
          </button>
        </header>
      )}
      <div
        role="tablist"
        aria-label="信息面板视图"
        className="note-inspector__tabs"
      >
        {tabs.map((tab, index) => (
          <button
            key={tab.key}
            id={`${id}-${tab.key}`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.key}
            aria-controls={`${id}-content`}
            tabIndex={activeTab === tab.key ? 0 : -1}
            onClick={() => onTabChange(tab.key)}
            onKeyDown={(event) => {
              const keyTargets: Record<string, number | undefined> = {
                ArrowLeft: (index + tabs.length - 1) % tabs.length,
                ArrowRight: (index + 1) % tabs.length,
                Home: 0,
                End: tabs.length - 1,
              };
              const nextIndex = keyTargets[event.key];
              const nextTab = nextIndex === undefined ? undefined : tabs[nextIndex];
              if (!nextTab) return;
              event.preventDefault();
              onTabChange(nextTab.key);
              document.getElementById(`${id}-${nextTab.key}`)?.focus();
            }}
            className="note-inspector__tab text-xs font-medium"
          >
            <tab.Icon size={13} />
            <span>{tab.label}</span>
            {"count" in tab && tab.count !== undefined && tab.count > 0 && (
              <span className="note-inspector__count text-[10px] tabular-nums" title={String(tab.count)}>{tab.count}</span>
            )}
          </button>
        ))}
      </div>

      {/* 面板主体 */}
      <div
        ref={tabContentRef}
        id={`${id}-content`}
        role="tabpanel"
        aria-labelledby={`${id}-${activeTab}`}
        tabIndex={0}
        className="note-inspector__content scrollable min-h-0 flex-1 overflow-y-auto px-4 py-3"
        style={{ scrollbarGutter: "stable" }}
      >
        {activeTab === "properties" ? (
          <div className="space-y-4">
            <section aria-label="笔记标签">
              <h3 className="mb-2 text-xs font-medium text-fg-secondary">标签</h3>
              <TagInput compact tags={tags} onTagsChange={setTags} draft={tagDraft} onDraftChange={setTagDraft} />
            </section>
            <NoteProperties
              properties={properties}
              setProperties={setProperties}
              onNavigateNote={onNavigateNote}
              onNavigateResource={onNavigateResource}
            />
          </div>
        ) : activeTab === "outline" ? (
          headings.length === 0 ? (
            <div className="px-2 py-8 text-center text-xs text-fg-muted">
              正文中暂无标题，使用 <code className="rounded bg-subtle px-1"># 标题</code>{" "}
              即可自动生成导航目录。
            </div>
          ) : (
            <nav aria-label="标题大纲" className="space-y-0.5">
              {outlineRows.map(({ heading, ancestors, label, key }, index) => {
                if (ancestors.some((ancestor) => collapsed.has(ancestor.key))) return null;
                const hasChildren = (headings[index + 1]?.level ?? 0) > heading.level;
                const isCollapsed = collapsed.has(key);
                return (
                  <div key={`${heading.index}-${heading.line}`} className={`flex items-center rounded-md hover:bg-hover ${HEADING_INDENT[(heading.level - highestLevel + 1) as OutlineHeading["level"]]}`}>
                    {hasChildren ? (
                      <button type="button" aria-label={`${isCollapsed ? "展开" : "折叠"} ${heading.text}`} aria-expanded={!isCollapsed}
                        className="grid h-7 w-7 shrink-0 place-items-center rounded hover:bg-subtle"
                        onClick={() => setCollapsed((current) => {
                          const next = new Set(current);
                          if (next.has(key)) next.delete(key); else next.add(key);
                          return next;
                        })}>
                        <ChevronRightIcon size={13} className={isCollapsed ? "" : "rotate-90"} />
                      </button>
                    ) : <span className="w-7 shrink-0" aria-hidden="true" />}
                    <button type="button" onClick={() => onJumpHeading(heading)}
                      title={`跳转到第 ${heading.line + 1} 行：${heading.text}`}
                      className="flex min-w-0 flex-1 items-baseline gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs hover:text-fg">
                      {numbering && <span className="shrink-0 font-mono text-fg-muted">{label}</span>}
                      <span className="truncate">{heading.text}</span>
                    </button>
                  </div>
                );
              })}
            </nav>
          )
        ) : activeTab === "links" ? (
          <div className="space-y-5">
            {/* 正向链接 */}
            <section>
              <div className="mb-2 flex items-center justify-between">
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-fg-secondary">
                  <ArrowUpRightIcon size={12} className="text-accent" />
                  <span>正向链接 ({outgoingCount})</span>
                </span>
                <button
                  type="button"
                  onClick={onOpenLinkPicker}
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-soft"
                >
                  <PlusIcon size={11} />
                  <span>插入</span>
                </button>
              </div>

              {linksQuery.isLoading ? (
                <div className="flex items-center gap-1.5 py-3 text-xs text-fg-muted">
                  <SpinnerIcon size={13} />
                  <span>读取链接中…</span>
                </div>
              ) : linksQuery.error ? (
                <p className="text-xs text-danger">
                  加载链接失败：{linksQuery.error.message}
                </p>
              ) : outgoingCount === 0 ? (
                <p className="rounded-md border border-border-subtle bg-elevated/50 px-2.5 py-2 text-[11px] text-fg-muted">
                  当前笔记尚未引用其他笔记（保存后自动更新链接索引）。
                </p>
              ) : (
                <ul className="space-y-1">
                  {linksQuery.data?.outgoing.map((item) =>
                    item.note && !item.isBroken ? (
                      <li key={item.targetId}>
                        <button
                          type="button"
                          onClick={() => {
                            if (item.note) {
                              onNavigateNote(item.note.id);
                            }
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-md border border-border-subtle bg-elevated px-2.5 py-2 text-left transition-colors hover:border-accent/45 hover:bg-hover/60"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {item.note.kind === "card" ? (
                              <CardIcon size={12} className="text-card" />
                            ) : item.note.kind === "table" ? (
                              <TableIcon size={12} className="text-table" />
                            ) : (
                              <DocumentIcon size={12} className="text-long" />
                            )}
                            <span className="truncate text-xs font-medium text-fg">
                              {item.note.title}
                            </span>
                          </span>
                          <span className="shrink-0 text-[10px] text-fg-muted">
                            {KIND_LABELS[item.note.kind]}
                          </span>
                        </button>
                      </li>
                    ) : (
                      <li
                        key={item.targetId}
                        className="flex items-center gap-1.5 rounded-md border border-dashed border-danger/40 bg-danger-soft/60 px-2.5 py-2 text-[11px] text-danger"
                      >
                        <AlertIcon size={12} />
                        <span className="truncate">
                          目标已删除 ({item.targetId.slice(0, 8)}…)
                        </span>
                      </li>
                    ),
                  )}
                </ul>
              )}
            </section>

            {/* 引用资料库文件 */}
            <section>
              <div className="mb-2 flex items-center gap-1 text-[11px] font-semibold text-fg-secondary">
                <FileIcon size={12} className="text-accent" />
                <span>引用资料 ({outgoingResourceCount})</span>
              </div>

              {linksQuery.isLoading ? null : outgoingResourceCount === 0 ? (
                <p className="rounded-md border border-border-subtle bg-elevated/50 px-2.5 py-2 text-[11px] text-fg-muted">
                  当前笔记尚未引用资料库文件。
                </p>
              ) : (
                <ul className="space-y-1">
                  {linksQuery.data?.outgoingResources.map((item) =>
                    item.resource && !item.isBroken ? (
                      <li
                        key={item.resourceId}
                        className="flex items-center gap-1 rounded-md border border-border-subtle bg-elevated px-2 py-1.5 transition-colors hover:border-accent/45"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (item.resource) {
                              if (onNavigateResource) {
                                onNavigateResource(item.resource.id);
                              } else {
                                void api.openResource(item.resource.id);
                              }
                            }
                          }}
                          className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            {item.resource.category === "image" ? (
                              <ImageIcon size={12} className="shrink-0 text-card" />
                            ) : (
                              <FileIcon size={12} className="shrink-0 text-accent" />
                            )}
                            <span className="truncate text-xs font-medium text-fg">
                              {item.resource.name}
                            </span>
                          </span>
                          <span className="shrink-0 text-[10px] text-fg-muted">
                            {RESOURCE_CATEGORY_LABELS[item.resource.category]}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (item.resource) {
                              void api.openResource(item.resource.id);
                            }
                          }}
                          title="用默认程序打开文件"
                          aria-label="用默认程序打开文件"
                          className="shrink-0 rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                        >
                          <ExternalLinkIcon size={11} />
                        </button>
                      </li>
                    ) : (
                      <li
                        key={item.resourceId}
                        className="flex items-center gap-1.5 rounded-md border border-dashed border-danger/40 bg-danger-soft/60 px-2.5 py-2 text-[11px] text-danger"
                      >
                        <AlertIcon size={12} />
                        <span className="truncate">
                          资料已删除 ({item.resourceId.slice(0, 8)}…)
                        </span>
                      </li>
                    ),
                  )}
                </ul>
              )}
            </section>

            {/* 反向链接 */}
            <section>
              <div className="mb-2 flex items-center gap-1 text-[11px] font-semibold text-fg-secondary">
                <ArrowDownLeftIcon size={12} className="text-long" />
                <span>反向链接 ({backlinkCount})</span>
              </div>

              {linksQuery.isLoading ? null : backlinkCount === 0 ? (
                <p className="rounded-md border border-border-subtle bg-elevated/50 px-2.5 py-2 text-[11px] text-fg-muted">
                  暂无其他笔记引用当前笔记。
                </p>
              ) : (
                <ul className="space-y-1">
                  {linksQuery.data?.backlinks.map((source) => (
                    <li key={source.id}>
                      <button
                        type="button"
                        onClick={() => onNavigateNote(source.id)}
                        className="flex w-full flex-col gap-1 rounded-md border border-border-subtle bg-elevated px-2.5 py-2 text-left transition-colors hover:border-accent/45 hover:bg-hover/60"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5">
                            {source.kind === "card" ? (
                              <CardIcon size={12} className="text-card" />
                            ) : source.kind === "table" ? (
                              <TableIcon size={12} className="text-table" />
                            ) : (
                              <DocumentIcon size={12} className="text-long" />
                            )}
                            <span className="truncate text-xs font-medium text-fg">
                              {source.title}
                            </span>
                          </span>
                        </div>
                        <span className="text-[10px] text-fg-muted">
                          更新于 {formatRelativeTime(source.updatedAt)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        ) : (
          <div className="space-y-3">
            {/* 伴生说明文件操作栏 */}
            <div className="rounded-lg border border-border-subtle bg-elevated p-2.5">
              <div className="flex items-center justify-between gap-1">
                <span className="truncate font-mono text-[10px] text-fg-muted" title={changelogQuery.data?.filePath}>
                  {changelogQuery.data?.fileName ?? `${noteId.slice(0, 8)}….info.md`}
                </span>
                <div className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => setShowRawInfo((prev) => !prev)}
                    title={showRawInfo ? "查看时间线" : "查看说明文件原文"}
                    aria-label={showRawInfo ? "查看时间线" : "查看说明文件原文"}
                    className={`rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg ${
                      showRawInfo ? "bg-accent-soft text-accent" : ""
                    }`}
                  >
                    <CodeIcon size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleOpenInfoFile()}
                    title="用默认程序打开说明文件"
                    aria-label="用默认程序打开说明文件"
                    className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    <ExternalLinkIcon size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRevealInfoFile()}
                    title="在文件夹中定位说明文件"
                    aria-label="在文件夹中定位说明文件"
                    className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    <FolderOpenIcon size={12} />
                  </button>
                </div>
              </div>

              <label
                htmlFor="change-summary-input"
                className="mt-2.5 block text-[11px] font-medium text-fg-secondary"
              >
                本次保存说明（可选）
              </label>
              <input
                id="change-summary-input"
                type="text"
                value={changeSummary}
                onChange={(event) => onChangeSummaryChange(event.target.value)}
                placeholder="保存新版本时写入…"
                className="mt-1 w-full rounded-md border border-border bg-canvas px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
            </div>

            {infoError ? (
              <div className="rounded-md border border-danger/30 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger">
                {infoError}
              </div>
            ) : null}

            {changelogQuery.isLoading ? (
              <div className="flex items-center gap-1.5 py-4 text-xs text-fg-muted">
                <SpinnerIcon size={13} />
                <span>加载说明文件…</span>
              </div>
            ) : changelogQuery.error ? (
              <div className="rounded-md border border-danger/30 bg-danger-soft p-2.5 text-xs text-danger">
                加载失败：{changelogQuery.error.message}
              </div>
            ) : showRawInfo ? (
              <pre className="scrollable overflow-x-auto whitespace-pre-wrap rounded-lg border border-border bg-canvas p-2.5 font-mono text-[11px] leading-relaxed text-fg">
                {changelogQuery.data?.markdown ?? ""}
              </pre>
            ) : (
              <ul className="space-y-2">
                {changelogQuery.data?.revisions.map((rev) => {
                  const isEditing = editingVersion === rev.version;
                  return (
                    <li
                      key={rev.version}
                      className="rounded-lg border border-border-subtle bg-elevated p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold text-accent">
                          v{rev.version}
                        </span>
                        <time
                          dateTime={rev.createdAt}
                          className="text-[10px] tabular-nums text-fg-muted"
                        >
                          {formatFullLocalTime(rev.createdAt)}
                        </time>
                      </div>

                      {isEditing ? (
                        <div className="mt-2 space-y-1.5">
                          <input
                            type="text"
                            value={editingDraft}
                            onChange={(event) => setEditingDraft(event.target.value)}
                            aria-label="编辑版本主要说明"
                            className="w-full rounded border border-border bg-canvas px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
                          />
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingVersion(null);
                                setEditingDraft("");
                              }}
                              className="rounded px-2 py-0.5 text-[11px] text-fg-muted hover:bg-hover hover:text-fg"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={updateSummaryMutation.isPending}
                              onClick={() => handleSaveEditedSummary(rev.version)}
                              className="rounded bg-accent px-2 py-0.5 text-[11px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-50"
                            >
                              保存
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="mt-1.5 flex items-start justify-between gap-1.5">
                            <p className="text-xs font-medium leading-snug text-fg">
                              {rev.summary}
                            </p>
                            <div className="flex shrink-0 items-center gap-2">
                              {onRestoreVersion ? (
                                <button
                                  type="button"
                                  disabled={restoringVersion !== null || updateSummaryMutation.isPending}
                                  onClick={() => void handleRestoreVersion(rev.version)}
                                  title={`载入 v${rev.version} 的标题、正文、标签与属性`}
                                  className="text-[10px] text-fg-muted hover:text-accent disabled:opacity-40"
                                >
                                  {restoringVersion === rev.version ? "载入中…" : "恢复"}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingVersion(rev.version);
                                  setEditingDraft(rev.summary);
                                  setInfoError(null);
                                }}
                                className="text-[10px] text-fg-muted hover:text-accent"
                              >
                                编辑
                              </button>
                            </div>
                          </div>
                          {rev.detail !== "" ? (
                            <p className="mt-1 text-[11px] leading-relaxed text-fg-secondary">
                              {rev.detail}
                            </p>
                          ) : null}
                          <div className="mt-1.5 text-[10px] text-fg-muted">
                            {rev.charCount} 字 · 「{rev.titleSnapshot}」
                          </div>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
