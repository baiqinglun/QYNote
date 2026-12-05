import { useWorkspaceViewMotion } from "../hooks/useWorkspaceViewMotion";
// 流程图全宽编辑视图：
// - 大纲模式使用标准 Markdown 语法（# 标题层级 + - / * / 1. 缩进列表）；
// - 视图模式渲染为 XMind 风格方块流程图（支持左右逻辑图/上下架构图、分支折叠、拖拽缩放），
//   并支持结构编辑：单击选中、Enter 同级 / Tab 子级 / Delete 删除（子级上提）/
//   Alt+↑↓ 同级移动 / 拖拽方块重挂父级，全部经 markdown 行级变换回写原文；
// - 数据自动保存（修改后最多等待 5 秒 + 返回 / 卸载 flush，见 useFlowcharts）。

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useFlowcharts } from "../hooks";
import { readOutlineMetadata, writeOutlineMetadata } from "../lib/outlineMetadata";
import { MarkdownPreview } from "./MarkdownPreview";
import { canReparentOutline } from "../lib/outline";
import { FLOWCHART_MODE_OPTIONS, STATUS_LABELS } from "../lib/constants";
import type { FlowchartMode } from "../lib/constants";
import type { FlowchartListItem, OutlineNode } from "../lib/types";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  DiagramIcon,
  DraftIcon,
  EditIcon,
  PanelLeftIcon,
  SpinnerIcon,
  TrashIcon,
} from "./Icons";
import { OutlineEditor } from "./outline/OutlineEditor";
import { TagInput } from "./TagInput";
import { XMindDiagram } from "./XMindDiagram";

interface FlowchartViewProps {
  fileName: string;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  onBackToList: () => void;
  onRenamed: (newFileName: string) => void;
  onRequestDelete: (doc: FlowchartListItem) => void;
  deleteHandleRef: React.MutableRefObject<((file: string) => Promise<boolean>) | null>;
  flushHandleRef: React.MutableRefObject<(() => Promise<void>) | null>;
}

/** 新建节点占位文本（自动编辑直接覆盖；取消编辑则保留） */
const NEW_NODE_PLACEHOLDER = "新节点";

export function FlowchartView({
  fileName,
  isFocusMode,
  onToggleFocusMode,
  onBackToList,
  onRenamed,
  onRequestDelete,
  deleteHandleRef,
  flushHandleRef,
}: FlowchartViewProps): JSX.Element {
  const fc = useFlowcharts(fileName);
  const modeContentRef = useRef<HTMLDivElement>(null);
  useWorkspaceViewMotion(modeContentRef, fc.mode);
  useEffect(() => {
    deleteHandleRef.current = fc.deleteDoc;
    return () => { deleteHandleRef.current = null; };
  }, [deleteHandleRef, fc.deleteDoc]);
  useEffect(() => {
    flushHandleRef.current = fc.flush;
    return () => { flushHandleRef.current = null; };
  }, [flushHandleRef, fc.flush]);

  // 顶部标题行内重命名
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  // 视图模式选中节点（按正文行号跟踪，结构操作后由各操作返回值更新）
  const [selectedLineIndex, setSelectedLineIndex] = useState<number | null>(null);
  const [tagDraft, setTagDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const beginEditRef = useRef<((lineIndex: number, text: string, selectAll: boolean) => void) | null>(null);

  const lines = fc.bodyMarkdown.split("\n");
  const selectedMetadata = selectedLineIndex === null ? null : readOutlineMetadata(lines[selectedLineIndex] ?? "");
  const displayNodes = useMemo(() => {
    const sourceLines = fc.bodyMarkdown.split("\n");
    const decorate = (nodes: OutlineNode[]): OutlineNode[] => nodes.map((node) => {
      const icon = node.lineIndex === undefined ? "" : readOutlineMetadata(sourceLines[node.lineIndex] ?? "").icon;
      return { ...node, text: icon ? `${icon} ${node.text}` : node.text, children: decorate(node.children) };
    });
    return decorate(fc.nodes);
  }, [fc.nodes, fc.bodyMarkdown]);
  const setNodeMetadata = (patch: Partial<{ icon: string; note: string }>) => {
    if (selectedLineIndex === null || !selectedMetadata) return;
    const next = fc.bodyMarkdown.split("\n");
    const line = next[selectedLineIndex];
    if (line === undefined) return;
    next[selectedLineIndex] = writeOutlineMetadata(line, { ...selectedMetadata, ...patch });
    fc.updateBodyMarkdown(next.join("\n"));
  };

  const currentDocMeta = useMemo(
    () => fc.docs.find((doc) => doc.fileName === (fc.activeFile ?? fileName)) ?? null,
    [fc.docs, fc.activeFile, fileName],
  );

  useEffect(() => {
    if (renaming) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renaming]);

  const displayTitle =
    fc.title.trim() !== ""
      ? fc.title
      : currentDocMeta?.title?.trim() || fileName;

  const startRename = () => {
    setRenameDraft(displayTitle);
    setRenaming(true);
  };

  const commitRename = () => {
    if (!renaming) {
      return;
    }
    setRenaming(false);
    const trimmed = renameDraft.trim();
    const targetFile = fc.activeFile ?? fileName;
    if (trimmed === "" || trimmed === displayTitle) {
      return;
    }
    setActionError(null);
    fc.renameDoc(targetFile, trimmed)
      .then((nextFile) => {
        if (nextFile !== targetFile) {
          onRenamed(nextFile);
        }
      })
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : "重命名失败");
      });
  };

  const handleBack = () => {
    void fc.flush().then(onBackToList).catch(() => {});
  };

  // ---------------------------------------------------------------------------
  // 视图模式：单击选中 + 双击方块 → 轻量输入行精准回写原 Markdown 行；
  // 结构编辑（快捷键 / 拖拽）经 markdown 行级变换后同样回写原文
  // ---------------------------------------------------------------------------
  /** 新建节点后选中并在方块内编辑占位文本 */
  const beginEditNewNode = (lineIndex: number | null) => {
    if (lineIndex === null) return;
    setSelectedLineIndex(lineIndex);
    beginEditRef.current?.(lineIndex, NEW_NODE_PLACEHOLDER, true);
  };

  /** 按正文行号查节点深度（0 = 中心主题），找不到返回 null */
  const findNodeDepth = (lineIndex: number): number | null => {
    let result: number | null = null;
    const walk = (list: OutlineNode[], depth: number) => {
      for (const node of list) {
        if (result !== null) {
          return;
        }
        if (node.lineIndex === lineIndex) {
          result = depth;
          return;
        }
        walk(node.children, depth + 1);
      }
    };
    walk(fc.nodes, 0);
    return result;
  };

  const handleDiagramSelect = (lineIndex: number | null) => {
    setSelectedLineIndex(lineIndex);
  };

  const handleDiagramReparent = (draggedLineIndex: number, targetLineIndex: number) => {
    const result = fc.reparentNode(draggedLineIndex, targetLineIndex);
    if (result.lineIndex !== null) {
      setSelectedLineIndex(result.lineIndex);
    }
  };

  const isValidDropTarget = useCallback(
    (draggedLineIndex: number, targetLineIndex: number): boolean =>
      canReparentOutline(fc.bodyMarkdown, draggedLineIndex, targetLineIndex),
    [fc.bodyMarkdown],
  );

  // 容器键盘操作：编辑态优先（输入框在外部自持焦点，此处双保险跳过）
  const handleDiagramKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.target !== event.currentTarget) {
      // 焦点在折叠徽标等子元素上时不拦截
      return;
    }
    const lineIndex = selectedLineIndex;
    if (lineIndex === null) {
      return;
    }
    const depth = findNodeDepth(lineIndex);
    if (depth === null) {
      return;
    }

    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      // 中心主题无同级概念 → 新建一级分支（其子级）；其余节点新建同级
      const result =
        depth === 0
          ? fc.insertChildNode(lineIndex, NEW_NODE_PLACEHOLDER)
          : fc.insertSiblingNode(lineIndex, NEW_NODE_PLACEHOLDER);
      beginEditNewNode(result.lineIndex);
      return;
    }

    if (
      event.key === "Tab" &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      event.preventDefault();
      beginEditNewNode(fc.insertChildNode(lineIndex, NEW_NODE_PLACEHOLDER).lineIndex);
      return;
    }

    if (
      (event.key === "Delete" || event.key === "Backspace") &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      if (depth === 0) {
        // 中心主题不可删
        return;
      }
      event.preventDefault();
      fc.deleteNodeAt(lineIndex);
      setSelectedLineIndex(null);
      return;
    }

    if (
      event.altKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      const result = fc.moveNodeAt(lineIndex, event.key === "ArrowUp" ? -1 : 1);
      if (result.lineIndex !== null) {
        setSelectedLineIndex(result.lineIndex);
      }
    }
  };

  const changeMode = (mode: FlowchartMode) => {
    fc.setMode(mode);
    setSelectedLineIndex(null);
  };

  // 切换文档后行号失效，清空选中与编辑态
  useEffect(() => {
    setSelectedLineIndex(null);
  }, [fc.activeFile]);

  const renderDiagramArea = (): JSX.Element => {
    if (fc.nodes.length === 0) {
      return (
        <div className="flex flex-1 items-center justify-center">
          <div className="-mt-16 text-center">
            <p className="text-sm text-fg-secondary">
              大纲为空，切到「大纲」模式编写 Markdown 后即可渲染 XMind 方块图
            </p>
            <p className="mt-2 text-xs text-fg-muted">
              视图模式快捷键（先单击选中节点）：Enter 同级 / Tab 子级 / Delete
              删除（子级上提）/ Alt+↑↓ 移动 / 拖拽方块挂父级
            </p>
            <button
              type="button"
              onClick={() => changeMode("outline")}
              className="mt-3 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover"
            >
              前往编写大纲
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex min-h-0 flex-1">
        <div className="min-h-0 min-w-0 flex-1">
          <XMindDiagram
            key={fileName}
            nodes={displayNodes}
            onCommitEdit={(lineIndex, text) => {
              const icon = readOutlineMetadata(fc.bodyMarkdown.split("\n")[lineIndex] ?? "").icon;
              fc.updateNodeText(lineIndex, icon && text.startsWith(`${icon} `) ? text.slice(icon.length + 1) : text);
            }}
            beginEditRef={beginEditRef}
            selectedLineIndex={selectedLineIndex}
            onNodeSelect={handleDiagramSelect}
            onNodeReparent={handleDiagramReparent}
            isValidDropTarget={isValidDropTarget}
            onKeyDown={handleDiagramKeyDown}
          />
        </div>
        {selectedMetadata !== null && <aside className="flex w-72 shrink-0 flex-col gap-3 overflow-y-auto border-l border-border bg-elevated p-3" aria-label="节点属性">
          <h3 className="text-sm font-semibold">节点属性</h3>
          <label className="text-xs text-fg-secondary">节点图标
            <select aria-label="节点图标" value={selectedMetadata.icon} onChange={(event) => setNodeMetadata({ icon: event.target.value })} className="mt-1 block w-full rounded border border-border bg-canvas p-1 text-fg">
              {["", "⭐", "💡", "📌", "✅", "❗", "❓", "🎯", "📁", "🔖", "🚀", "❤️"].map((icon) => <option key={icon} value={icon}>{icon || "无图标"}</option>)}
            </select>
          </label>
          <label className="text-xs text-fg-secondary">Markdown 备注
            <textarea aria-label="节点 Markdown 备注" value={selectedMetadata.note} onChange={(event) => setNodeMetadata({ note: event.target.value })} rows={7} className="mt-1 block w-full resize-y rounded border border-border bg-canvas p-2 text-sm text-fg" />
          </label>
          {selectedMetadata.note && <div className="rounded border border-border bg-canvas p-2"><p className="mb-2 text-xs text-fg-muted">预览</p><MarkdownPreview content={selectedMetadata.note} notesById={new Map()} onNavigateNote={() => {}} /></div>}
        </aside>}
      </div>
    );
  };

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* 顶栏：折叠侧栏 + 返回 + 标题 + 保存状态 + 双态分段 + 删除 */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onToggleFocusMode}
            title={isFocusMode ? "展开侧栏" : "收起侧栏"}
            aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <PanelLeftIcon size={16} />
          </button>
          <button
            type="button"
            onClick={handleBack}
            title="返回流程图列表"
            aria-label="返回流程图列表"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <ArrowLeftIcon size={15} />
            <span>返回</span>
          </button>
          <DiagramIcon size={15} className="shrink-0 text-accent" />
          {renaming ? (
            <input
              ref={renameInputRef}
              value={renameDraft}
              onChange={(event) => setRenameDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) {
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitRename();
                } else if (event.key === "Escape") {
                  setRenaming(false);
                }
              }}
              onBlur={commitRename}
              aria-label="流程图标题"
              className="min-w-[160px] max-w-xs rounded-md border border-accent bg-elevated px-2 py-0.5 text-sm font-semibold text-fg focus:outline-none"
            />
          ) : (
            <div className="flex min-w-0 items-center gap-1">
              <h2
                onDoubleClick={startRename}
                className="min-w-0 cursor-text truncate text-sm font-semibold text-fg"
                title={`${displayTitle}（双击重命名）`}
              >
                {displayTitle}
              </h2>
              <button
                type="button"
                onClick={startRename}
                title="重命名流程图"
                aria-label="重命名流程图"
                className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
              >
                <EditIcon size={13} />
              </button>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-3">
          {actionError ? (
            <span className="text-[11px] text-danger" title={actionError} role="alert">
              {actionError}
            </span>
          ) : fc.isSaving ? (
            <span className="flex items-center gap-1 text-[11px] text-fg-muted">
              <SpinnerIcon size={12} />
              保存中…
            </span>
          ) : fc.saveError ? (
            <span className="text-[11px] text-danger" title={fc.saveError} role="alert">
              保存失败
            </span>
          ) : null}
          <div
            role="group"
            aria-label="流程图视图模式"
            className="inline-flex rounded-md border border-border bg-subtle p-0.5"
          >
            {FLOWCHART_MODE_OPTIONS.map((option) => {
              const active = fc.mode === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => changeMode(option.value)}
                  title={`${option.label}模式`}
                  aria-label={`${option.label}模式`}
                  aria-pressed={active}
                  className={`rounded-[5px] px-2.5 py-1 text-xs transition-colors ${
                    active
                      ? "bg-elevated font-medium text-fg shadow-sm"
                      : "text-fg-muted hover:text-fg"
                  }`}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={() =>
              onRequestDelete({
                fileName: fc.activeFile ?? fileName,
                title: displayTitle,
                tags: fc.tags,
                status: fc.status,
                createdAt: currentDocMeta?.createdAt ?? "",
                updatedAt: currentDocMeta?.updatedAt ?? "",
              })
            }
            title="删除流程图"
            aria-label="删除流程图"
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-danger-soft hover:text-danger"
          >
            <TrashIcon size={14} />
          </button>
        </div>
      </header>

      {/* 元数据栏：状态切换 + 公用标签编辑器 */}
      <div className="flex flex-wrap items-center gap-3 border-b border-border-subtle bg-list/40 px-4 py-1.5">
        <button
          type="button"
          onClick={() =>
            fc.updateStatus(fc.status === "archived" ? "draft" : "archived")
          }
          title={fc.status === "archived" ? "已归档，点击转为草稿" : "草稿，点击设为已归档"}
          aria-label={fc.status === "archived" ? "转为草稿" : "设为已归档"}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors ${
            fc.status === "archived"
              ? "border-border bg-subtle text-fg-secondary hover:bg-hover hover:text-fg"
              : "border-border-subtle bg-elevated text-fg-muted hover:border-accent/40 hover:text-accent"
          }`}
        >
          {fc.status === "archived" ? <ArchiveIcon size={12} /> : <DraftIcon size={12} />}
          <span>{STATUS_LABELS[fc.status]}</span>
        </button>
        <div className="min-w-[200px] flex-1">
          <TagInput
            tags={fc.tags}
            onTagsChange={fc.updateTags}
            draft={tagDraft}
            onDraftChange={setTagDraft}
          />
        </div>
      </div>

      {/* 内容区 */}
      <div ref={modeContentRef} className="flex min-h-0 flex-1 flex-col">
        {fc.isDocLoading ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted">
            <SpinnerIcon size={15} />
            加载文档…
          </div>
        ) : fc.mode === "diagram" ? (
          renderDiagramArea()
        ) : (
          <div className="min-h-0 flex-1">
            <OutlineEditor
              value={fc.bodyMarkdown}
              onChange={fc.updateBodyMarkdown}
            />
          </div>
        )}
      </div>
    </section>
  );
}
