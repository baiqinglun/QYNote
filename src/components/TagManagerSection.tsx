import { useEffect, useRef, useState } from "react";
import { useCreateTag, useDeleteTag, useDialogFocus, useRenameTag, useScrollProgress, useTagsWithCount } from "../hooks";
import { useTagStyle } from "../hooks/useTagStyle";
import type { TagUsage } from "../lib/types";
import { ConfirmDialog } from "./ConfirmDialog";
import { ScrollProgressBar } from "./ScrollProgressBar";
import { EditIcon, PanelLeftIcon, PlusIcon, SearchIcon, TagIcon, TrashIcon } from "./Icons";

interface TagManagerSectionProps {
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
}

/** 行内编辑态：目标标签名 + 输入框草稿 */
interface RenameEditState {
  target: string;
  draft: string;
}

/** 合并确认弹窗载荷：待重命名标签 + 与既有标签重名的新名（D3 前端预检命中） */
interface MergeConfirmState {
  target: TagUsage;
  newName: string;
}

interface NoticeState {
  kind: "success" | "error";
  text: string;
}

/**
 * 独立「标签」工作区：全库标签计数列表（频次降序）、
 * 行内重命名（回车保存 / Esc 取消 / 空名不保存；目标名已存在时先弹合并确认，
 * 最终以后端实际执行结果为准）与删除（确认弹窗含计数）。结果就地反馈。
 */
export function TagManagerSection({
  isFocusMode,
  onToggleFocusMode,
}: TagManagerSectionProps): JSX.Element {
  const tagsQuery = useTagsWithCount();
  const renameMutation = useRenameTag();
  const deleteMutation = useDeleteTag();
  const createMutation = useCreateTag();
  const { getTagPillProps } = useTagStyle();

  const [search, setSearch] = useState("");
  const [newTag, setNewTag] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null);
  const createDialogRef = useDialogFocus<HTMLDivElement>(createOpen);
  const tagScrollRef = useRef<HTMLDivElement>(null);
  const [sortBy, setSortBy] = useState<"count" | "name">("count");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");
  const [menu, setMenu] = useState<{ tag: TagUsage; x: number; y: number } | null>(null);
  const [editState, setEditState] = useState<RenameEditState | null>(null);
  const [mergeConfirm, setMergeConfirm] = useState<MergeConfirmState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TagUsage | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);

  const usages = tagsQuery.data ?? [];
  const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
  const filteredTags = usages
    .filter((tag) => tag.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    .sort((a, b) => {
      const nameOrder = collator.compare(a.name, b.name) || a.name.localeCompare(b.name);
      const primary = sortBy === "count" ? a.count - b.count : nameOrder;
      return (sortDirection === "asc" ? primary : -primary) || nameOrder;
    });
  const tagScroll = useScrollProgress(tagScrollRef, `${filteredTags.length}:${tagsQuery.isLoading}:${Boolean(tagsQuery.error)}`);
  const busy = createMutation.isPending || renameMutation.isPending || deleteMutation.isPending;

  const addTag = async () => {
    const name = newTag.trim();
    if (!name || busy) return;
    setNotice(null);
    try {
      await createMutation.mutateAsync(name);
      setNewTag("");
      setSearch("");
      setCreateOpen(false);
      setNotice({ kind: "success", text: `已添加标签《${name}》` });
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "添加标签失败");
    }
  };

  useEffect(() => {
    if (!createOpen && blankMenu === null) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (createOpen && !createMutation.isPending) setCreateOpen(false);
      setBlankMenu(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [createOpen, blankMenu, createMutation.isPending]);

  useEffect(() => {
    if (menu === null) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [menu]);

  const beginRename = (tag: TagUsage) => {
    setNotice(null);
    setEditState({ target: tag.name, draft: tag.name });
  };

  /** 取消编辑并收起合并确认弹窗。 */
  const cancelRename = () => {
    setEditState(null);
    setMergeConfirm(null);
  };

  /** 提交重命名：空名/未变名直接退出；重名预检命中 → 合并确认弹窗（D3）。 */
  const submitRename = (target: TagUsage) => {
    if (editState === null || editState.target !== target.name) {
      return;
    }
    const newName = editState.draft.trim();
    setEditState(null);
    if (newName === "" || newName === target.name) {
      return;
    }
    const duplicated = usages.some((u) => u.name !== target.name && u.name === newName);
    if (duplicated) {
      setMergeConfirm({ target, newName });
      return;
    }
    void runRename(target.name, newName);
  };

  const runRename = async (oldName: string, newName: string) => {
    setNotice(null);
    try {
      const outcome = await renameMutation.mutateAsync({ old: oldName, new: newName });
      setNotice(
        outcome.merged
          ? {
              kind: "success",
              text: `已合并到《${newName}》，${outcome.affectedNotes} 篇笔记更新`,
            }
          : { kind: "success", text: `已重命名为《${newName}》` },
      );
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "重命名标签失败",
      });
    }
  };

  const runDelete = async (target: TagUsage) => {
    setPendingDelete(null);
    setNotice(null);
    try {
      const affected = await deleteMutation.mutateAsync(target.name);
      setNotice(
        affected > 0
          ? { kind: "success", text: `已删除标签《${target.name}》，${affected} 篇笔记更新` }
          : { kind: "success", text: `已删除标签《${target.name}》` },
      );
    } catch (err) {
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "删除标签失败",
      });
    }
  };

  return (
    <section aria-label="标签管理" className="flex min-h-0 flex-1 flex-col bg-canvas">
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border-subtle px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onToggleFocusMode}
            title={isFocusMode ? "展开侧栏" : "收起侧栏"}
            aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <PanelLeftIcon size={16} />
          </button>
          <TagIcon size={16} className="text-accent" />
          <h1 className="truncate text-sm font-semibold text-fg">标签</h1>
          <span className="rounded-full bg-subtle px-2 py-0.5 text-[11px] font-medium tabular-nums text-fg-secondary">
            {usages.length}
          </span>
        </div>
      </header>

      <div className="shrink-0 px-6 pt-6">
        <div className="mx-auto max-w-2xl">
          <div className="relative mb-5">
            <SearchIcon size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-muted" />
            <input
              type="search"
              value={search}
              onChange={(event) => { setSearch(event.target.value); setMenu(null); }}
              placeholder="搜索标签"
              aria-label="搜索标签"
              className="w-full rounded-lg border border-border bg-elevated py-2 pl-9 pr-3 text-sm text-fg outline-none focus:border-accent"
            />
          </div>
          <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-fg-secondary">
            <label htmlFor="tag-sort">排序方式</label>
            <select id="tag-sort" value={sortBy} onChange={(event) => setSortBy(event.target.value as "count" | "name")} className="rounded-md border border-border bg-elevated px-2 py-1.5 text-fg">
              <option value="count">使用数量</option>
              <option value="name">字母 / 名称</option>
            </select>
            <select aria-label="排序顺序" value={sortDirection} onChange={(event) => setSortDirection(event.target.value as "asc" | "desc")} className="rounded-md border border-border bg-elevated px-2 py-1.5 text-fg">
              <option value="asc">正序</option>
              <option value="desc">倒序</option>
            </select>
          </div>
        </div>
      </div>
      <ScrollProgressBar progress={tagScroll.progress} scrollable={tagScroll.scrollable} onSeek={tagScroll.seekTo} label="标签浏览进度" />
      <div ref={tagScrollRef} onScroll={tagScroll.handleScroll} className="scrollable min-h-0 flex-1 overflow-y-auto p-6" style={{ scrollbarGutter: "stable" }} onContextMenu={(event) => {
        if ((event.target as HTMLElement).closest("button, input, select, [role='menu']")) return;
        event.preventDefault();
        if (!busy && editState === null) setBlankMenu({ x: event.clientX, y: event.clientY });
      }}>
        <div className="mx-auto min-h-full max-w-2xl">
          {notice ? (
            <div
              role="status"
              className={`mb-3 rounded-md border px-3 py-2 text-xs ${
                notice.kind === "success"
                  ? "border-border-subtle bg-list/60 text-success"
                  : "border-danger/30 bg-danger-soft text-danger"
              }`}
            >
              {notice.text}
            </div>
          ) : null}

          {tagsQuery.isLoading ? (
            <div className="space-y-2">
              {[0, 1, 2].map((idx) => (
                <div
                  key={idx}
                  className="h-11 animate-pulse rounded-md border border-border-subtle bg-list"
                />
              ))}
            </div>
          ) : tagsQuery.error ? (
            <div className="rounded-lg border border-danger/30 bg-danger-soft p-4 text-sm text-danger">
              加载标签失败：
              {tagsQuery.error instanceof Error ? tagsQuery.error.message : "未知错误"}
            </div>
          ) : usages.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <div className="-mt-20 max-w-md text-center">
                <TagIcon size={36} className="mx-auto text-fg-muted" />
                <p className="mt-3 text-sm font-medium text-fg">还没有任何标签</p>
                <p className="mt-1 text-xs leading-relaxed text-fg-muted">
                  在空白处右键添加标签，或在笔记中创建标签。
                </p>
              </div>
            </div>
          ) : filteredTags.length === 0 ? (
            <p className="py-10 text-center text-sm text-fg-muted">没有找到匹配的标签</p>
          ) : (
            <ul className="flex flex-wrap items-start gap-2" aria-label="标签列表">
              {filteredTags.map((tag) => {
                const isEditing = editState?.target === tag.name;
                const pill = getTagPillProps(tag.name, { interactive: true });
                return (
                  <li key={tag.name} className="max-w-full">
                    {isEditing && editState !== null ? (
                      <input
                        type="text"
                        value={editState.draft}
                        autoFocus
                        onFocus={(event) => event.currentTarget.select()}
                        onChange={(event) =>
                          setEditState({ target: tag.name, draft: event.target.value })
                        }
                        onBlur={() => submitRename(tag)}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing) return;
                          if (event.key === "Enter") {
                            event.preventDefault();
                            submitRename(tag);
                          } else if (event.key === "Escape") {
                            event.preventDefault();
                            cancelRename();
                          }
                        }}
                        aria-label={`重命名标签 ${tag.name}`}
                        className="w-48 max-w-full rounded-full border border-accent bg-canvas px-3 py-1.5 text-sm text-fg focus:outline-none"
                      />
                    ) : (
                      <button
                        type="button"
                        disabled={busy || editState !== null}
                        aria-label={`标签 ${tag.name}，${tag.count} 篇笔记，打开操作菜单`}
                        aria-haspopup="menu"
                        title="点击或右键管理标签"
                        className={`${pill.className} inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40`}
                        style={pill.style}
                        onClick={(event) => {
                          const rect = event.currentTarget.getBoundingClientRect();
                          setMenu({ tag, x: rect.left, y: rect.bottom });
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          if (!busy && editState === null) setMenu({ tag, x: event.clientX, y: event.clientY });
                        }}
                      >
                        <span className="truncate">{tag.name}</span>
                        <span className="shrink-0 text-xs tabular-nums opacity-75">{tag.count}</span>
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {blankMenu !== null ? (
        <div className="fixed inset-0 z-40" onClick={() => setBlankMenu(null)} onContextMenu={(event) => { event.preventDefault(); setBlankMenu(null); }}>
          <div role="menu" aria-label="标签页面操作" className="fixed w-36 rounded-lg border border-border bg-elevated p-1 shadow-lg" style={{ left: Math.max(0, Math.min(blankMenu.x, window.innerWidth - 150)), top: Math.max(0, Math.min(blankMenu.y, window.innerHeight - 50)) }}>
            <button type="button" role="menuitem" autoFocus className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm text-fg hover:bg-hover focus:bg-hover focus:outline-none" onClick={() => { setBlankMenu(null); setNewTag(""); setCreateError(null); setCreateOpen(true); }}><PlusIcon size={14} />添加标签</button>
          </div>
        </div>
      ) : null}

      {createOpen ? (
        <div role="dialog" aria-modal="true" aria-labelledby="create-tag-title" className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/40 backdrop-blur-[1px]" onClick={() => { if (!createMutation.isPending) setCreateOpen(false); }} />
          <div ref={createDialogRef} className="relative z-10 w-full max-w-md rounded-lg border border-border bg-elevated p-5 shadow-lg">
            <h2 id="create-tag-title" className="text-base font-semibold text-fg">添加标签</h2>
            <form onSubmit={(event) => { event.preventDefault(); void addTag(); }}>
              <label htmlFor="new-tag-name" className="mt-4 block text-sm text-fg-secondary">标签名称</label>
              <input id="new-tag-name" type="text" value={newTag} onChange={(event) => { setNewTag(event.target.value); setCreateError(null); }} placeholder="输入标签名称" className="mt-1.5 w-full rounded-md border border-border bg-canvas px-3 py-2 text-sm text-fg outline-none focus:border-accent" />
              {createError ? <p role="alert" className="mt-2 text-xs text-danger">{createError}</p> : null}
              <div className="mt-5 flex justify-end gap-2">
                <button type="button" disabled={createMutation.isPending} onClick={() => setCreateOpen(false)} className="rounded-md px-3.5 py-1.5 text-sm text-fg-secondary hover:bg-hover disabled:opacity-50">取消</button>
                <button type="submit" disabled={!newTag.trim() || busy} className="rounded-md bg-accent px-3.5 py-1.5 text-sm font-medium text-accent-fg hover:opacity-90 disabled:opacity-50">添加</button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {menu !== null ? (
        <div className="fixed inset-0 z-40" onClick={() => setMenu(null)} onContextMenu={(event) => { event.preventDefault(); setMenu(null); }}>
          <div
            role="menu"
            aria-label={`标签 ${menu.tag.name} 的操作`}
            className="fixed w-36 rounded-lg border border-border bg-elevated p-1 shadow-lg"
            style={{ left: Math.max(0, Math.min(menu.x, window.innerWidth - 150)), top: Math.max(0, Math.min(menu.y, window.innerHeight - 90)) }}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
              const current = items.indexOf(document.activeElement as HTMLButtonElement);
              const next = event.key === "ArrowDown" ? (current + 1) % items.length : (current - 1 + items.length) % items.length;
              items[next]?.focus();
            }}
          >
            <button type="button" role="menuitem" autoFocus className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm text-fg hover:bg-hover focus:bg-hover focus:outline-none" onClick={() => { const tag = menu.tag; setMenu(null); beginRename(tag); }}><EditIcon size={14} />重命名</button>
            <button type="button" role="menuitem" className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm text-danger hover:bg-danger-soft focus:bg-danger-soft focus:outline-none" onClick={() => { setPendingDelete(menu.tag); setMenu(null); }}><TrashIcon size={14} />删除</button>
          </div>
        </div>
      ) : null}

      {/* 合并确认（D3：前端预检，后端实际执行结果为准） */}
      <ConfirmDialog
        isOpen={mergeConfirm !== null}
        title={`将合并到《${mergeConfirm?.newName ?? ""}》`}
        description={`已存在同名标签。将合并到《${mergeConfirm?.newName ?? ""}》，${
          mergeConfirm?.target.count ?? 0
        } 篇笔记受影响；同时持有两个标签的笔记只保留《${mergeConfirm?.newName ?? ""}》。此操作不可撤销。`}
        isLoading={renameMutation.isPending}
        onClose={cancelRename}
        actions={[
          { label: "取消", variant: "ghost", onClick: cancelRename },
          {
            label: "确认合并",
            variant: "primary",
            onClick: () => {
              const confirmed = mergeConfirm;
              setMergeConfirm(null);
              if (confirmed !== null) {
                void runRename(confirmed.target.name, confirmed.newName);
              }
            },
          },
        ]}
      />

      {/* 删除确认（含计数） */}
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={`删除标签「${pendingDelete?.name ?? ""}」？`}
        description={
          pendingDelete !== null && pendingDelete.count > 0
            ? `将从 ${pendingDelete.count} 篇笔记中移除该标签（笔记本身不受影响）。此操作不可撤销。`
            : "该标签当前未被任何笔记使用，可直接删除。"
        }
        isLoading={deleteMutation.isPending}
        onClose={() => setPendingDelete(null)}
        actions={[
          { label: "取消", variant: "ghost", onClick: () => setPendingDelete(null) },
          {
            label: "确认删除",
            variant: "danger",
            onClick: () => {
              const target = pendingDelete;
              if (target !== null) {
                void runDelete(target);
              }
            },
          },
        ]}
      />
    </section>
  );
}
