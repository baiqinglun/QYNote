import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  useDialogFocus,
  useTodos,
  useTodosDeleteMutation,
  useTodosUpsertMutation,
} from "../../hooks";
import { formatDiaryDate } from "../../lib/diaryTemplate";
import { TODO_TYPE_ORDER, todoTypeColor, todoTypeLabel } from "../../lib/todoColors";
import type { TodoItem, TodoType } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import {
  CheckIcon,
  EditIcon,
  PanelLeftIcon,
  SpinnerIcon,
  TodoIcon,
  TrashIcon,
  XIcon,
} from "../Icons";

/** 行内新建的默认类型：灰（normal）——快速捕捉不预设象限，方块再切换 */
const DEFAULT_CREATE_TYPE: TodoType = "normal";

/** 类型切换下拉的「修改为」选项（固定象限序，带色点） */
const TYPE_MENU_OPTIONS: { type: TodoType; label: string }[] = TODO_TYPE_ORDER.map((type) => ({
  type,
  label: todoTypeLabel(type),
}));

interface TodoViewProps {
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
}

/** 分组桶（固定组序：今天 → 未来 → 已完成 → 无日期） */
interface TodoGroup {
  key: "today" | "upcoming" | "done" | "someday";
  label: string;
  items: TodoItem[];
}

/**
 * 待办视图：四象限类型（彩色方块即类型切换入口）+ 日期关联。
 * 列表固定分组 今天 → 未来 → 已完成 → 无日期，组头带计数；顶部行内新建；
 * 编辑走小对话框，删除走 ConfirmDialog。列表数据完全派生自 todos 查询缓存
 * （upsert 返回全量列表直接写入缓存），无镜像 state。
 */
export function TodoView({ isFocusMode, onToggleFocusMode }: TodoViewProps): JSX.Element {
  const todosQuery = useTodos();
  const upsertMutation = useTodosUpsertMutation();
  const deleteMutation = useTodosDeleteMutation();

  const [titleDraft, setTitleDraft] = useState("");
  const [createType, setCreateType] = useState<TodoType>(DEFAULT_CREATE_TYPE);
  const [createDate, setCreateDate] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  /** 行级操作（勾选 / 切型 / 删除）失败提示，下一次操作前清除 */
  const [actionError, setActionError] = useState<string | null>(null);
  const [editing, setEditing] = useState<TodoItem | null>(null);
  const [pendingDelete, setPendingDelete] = useState<TodoItem | null>(null);

  /** 本地日期（YYYY-MM-DD）；分组与逾期着色的基准。字符串原值，作为依赖安全 */
  const todayStr = formatDiaryDate(new Date());

  const todos = useMemo(() => todosQuery.data ?? [], [todosQuery.data]);

  /**
   * 分组：仅按固定组序输出非空组。后端列表已按 date 升序（null 最后）+ createdAt
   * 排序，顺序分桶即保持组内次序（未来=日期升序）。已逾期未完成视同「今天」，
   * 保证任何条目都落入恰好一组。
   */
  const groups = useMemo<TodoGroup[]>(() => {
    const today: TodoItem[] = [];
    const upcoming: TodoItem[] = [];
    const done: TodoItem[] = [];
    const someday: TodoItem[] = [];
    for (const todo of todos) {
      if (todo.done) {
        done.push(todo);
      } else if (todo.date === null) {
        someday.push(todo);
      } else if (todo.date > todayStr) {
        upcoming.push(todo);
      } else {
        today.push(todo);
      }
    }
    return (
      [
        { key: "today", label: "今天", items: today },
        { key: "upcoming", label: "未来", items: upcoming },
        { key: "done", label: "已完成", items: done },
        { key: "someday", label: "无日期", items: someday },
      ] as TodoGroup[]
    ).filter((group) => group.items.length > 0);
  }, [todos, todayStr]);

  const openCount = useMemo(() => todos.filter((todo) => !todo.done).length, [todos]);

  const handleCreate = async () => {
    if (upsertMutation.isPending) {
      return;
    }
    const title = titleDraft.trim();
    if (title === "") {
      setCreateError("待办内容不能为空");
      return;
    }
    setCreateError(null);
    setActionError(null);
    try {
      await upsertMutation.mutateAsync({
        id: null,
        title,
        done: false,
        type: createType,
        date: createDate === "" ? null : createDate,
      });
      setTitleDraft("");
      setCreateDate("");
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "新建待办失败");
    }
  };

  const handleToggleDone = (todo: TodoItem) => {
    setActionError(null);
    void upsertMutation
      .mutateAsync({
        id: todo.id,
        title: todo.title,
        done: !todo.done,
        type: todo.type,
        date: todo.date,
      })
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : "更新待办失败");
      });
  };

  const handleTypeChange = (todo: TodoItem, type: TodoType) => {
    if (type === todo.type) {
      return;
    }
    setActionError(null);
    void upsertMutation
      .mutateAsync({
        id: todo.id,
        title: todo.title,
        done: todo.done,
        type,
        date: todo.date,
      })
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : "修改类型失败");
      });
  };

  const handleConfirmDelete = async () => {
    if (pendingDelete === null || deleteMutation.isPending) {
      return;
    }
    setActionError(null);
    try {
      await deleteMutation.mutateAsync(pendingDelete.id);
      setPendingDelete(null);
    } catch (err) {
      setPendingDelete(null);
      setActionError(err instanceof Error ? err.message : "删除待办失败");
    }
  };

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* 顶栏：折叠导航 + 标题 + 未完成计数 + 四象限图例 */}
      <header className="z-20 flex h-12 shrink-0 items-center gap-1.5 border-b border-border-subtle bg-canvas px-4">
        <button
          type="button"
          onClick={onToggleFocusMode}
          title={isFocusMode ? "展开侧栏" : "收起侧栏"}
          aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
          className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <PanelLeftIcon size={16} />
        </button>
        <TodoIcon size={16} className="shrink-0 text-accent" />
        <span className="shrink-0 text-sm font-semibold text-fg">待办</span>
        {todosQuery.isLoading ? (
          <span className="flex items-center gap-1.5 text-[11px] text-fg-muted">
            <SpinnerIcon size={11} />
            <span>正在读取…</span>
          </span>
        ) : (
          <span className="shrink-0 text-xs text-fg-muted">{openCount} 项未完成</span>
        )}
        <div className="ml-auto hidden items-center gap-2.5 lg:flex" aria-hidden="true">
          {TYPE_MENU_OPTIONS.map((option) => (
            <span key={option.type} className="flex items-center gap-1.5 text-[11px] text-fg-muted">
              <span className={`h-2 w-2 rounded-[2px] ${todoTypeColor(option.type)}`} />
              <span>{option.label}</span>
            </span>
          ))}
        </div>
      </header>

      <div
        className="scrollable min-h-0 flex-1 overflow-y-auto py-4"
        style={{ scrollbarGutter: "stable" }}
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-6">
          {todosQuery.isError ? (
            <p
              className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
              role="alert"
            >
              读取待办失败：{todosQuery.error.message}
            </p>
          ) : null}

          {actionError ? (
            <p
              className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
              role="alert"
            >
              {actionError}
            </p>
          ) : null}

          {/* 行内新建：标题输入 + 类型下拉 + 日期 + 添加 */}
          <div className="rounded-lg border border-border bg-elevated p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={titleDraft}
                onChange={(event) => {
                  setTitleDraft(event.target.value);
                  setCreateError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleCreate();
                  }
                }}
                placeholder="添加待办，回车快速新建…"
                aria-label="新待办内容"
                autoComplete="off"
                className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
              <select
                value={createType}
                onChange={(event) => setCreateType(event.target.value as TodoType)}
                aria-label="新待办类型"
                className="rounded-md border border-border bg-elevated px-2 py-1.5 text-xs text-fg focus:border-accent focus:outline-none"
              >
                {TYPE_MENU_OPTIONS.map((option) => (
                  <option key={option.type} value={option.type}>
                    {option.label}
                  </option>
                ))}
              </select>
              <input
                type="date"
                value={createDate}
                onChange={(event) => setCreateDate(event.target.value)}
                aria-label="新待办日期（可选）"
                className="rounded-md border border-border bg-elevated px-2 py-1.5 text-xs tabular-nums text-fg focus:border-accent focus:outline-none"
              />
              <button
                type="button"
                disabled={titleDraft.trim() === "" || upsertMutation.isPending}
                onClick={() => void handleCreate()}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {upsertMutation.isPending ? <SpinnerIcon size={12} /> : null}
                <span>添加</span>
              </button>
            </div>
            {createError ? (
              <p
                className="mt-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
                role="alert"
              >
                {createError}
              </p>
            ) : null}
          </div>

          {/* 分组列表：今天 → 未来 → 已完成 → 无日期（仅渲染非空组） */}
          {!todosQuery.isLoading && groups.length === 0 ? (
            <p className="py-10 text-center text-sm text-fg-muted">
              暂无待办，从上方输入框添加一条
            </p>
          ) : null}
          {todosQuery.isLoading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-sm text-fg-muted">
              <SpinnerIcon size={14} />
              <span>正在读取待办…</span>
            </div>
          ) : null}
          {groups.map((group) => (
            <div key={group.key}>
              <h3 className="mb-1.5 flex items-center gap-2 px-1 text-xs font-medium text-fg-secondary">
                <span>{group.label}</span>
                <span className="rounded-full bg-subtle px-1.5 py-0.5 text-[10px] tabular-nums text-fg-muted">
                  {group.items.length}
                </span>
              </h3>
              <div className="overflow-hidden rounded-lg border border-border-subtle">
                {group.items.map((todo) => (
                  <TodoRow
                    key={todo.id}
                    todo={todo}
                    todayStr={todayStr}
                    onToggleDone={handleToggleDone}
                    onTypeChange={handleTypeChange}
                    onEdit={setEditing}
                    onDelete={setPendingDelete}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      <TodoEditDialog todo={editing} onClose={() => setEditing(null)} />

      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title="删除待办"
        description={
          pendingDelete === null ? "" : `删除待办「${pendingDelete.title}」？删除后不可恢复。`
        }
        isLoading={deleteMutation.isPending}
        onClose={() => setPendingDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingDelete(null),
          },
          {
            label: "删除",
            variant: "danger",
            onClick: () => void handleConfirmDelete(),
          },
        ]}
      />
    </section>
  );
}

// ---------------------------------------------------------------------------
// 单行：彩色方块（类型切换下拉）+ 完成勾选 + 标题 + 日期徽标 + 编辑/删除
// ---------------------------------------------------------------------------

interface TodoRowProps {
  todo: TodoItem;
  /** 本地日期（YYYY-MM-DD），用于徽标的 今天/逾期 着色 */
  todayStr: string;
  onToggleDone: (todo: TodoItem) => void;
  onTypeChange: (todo: TodoItem, type: TodoType) => void;
  onEdit: (todo: TodoItem) => void;
  onDelete: (todo: TodoItem) => void;
}

function TodoRow({
  todo,
  todayStr,
  onToggleDone,
  onTypeChange,
  onEdit,
  onDelete,
}: TodoRowProps): JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // 下拉开启时：点击外部 / Esc 关闭（捕获阶段，避免穿透到弹层 Esc 处理）
  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    menuRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("keydown", escape, true);
    };
  }, [menuOpen]);

  /** 日期徽标着色：未完成时 今天=accent、已逾期=danger、其余中性 */
  const dateBadgeClass = useMemo(() => {
    if (todo.date === null) {
      return "";
    }
    if (todo.done) {
      return "border-border bg-canvas text-fg-muted";
    }
    if (todo.date === todayStr) {
      return "border-accent/30 bg-accent-soft text-accent";
    }
    if (todo.date < todayStr) {
      return "border-danger/30 bg-danger-soft text-danger";
    }
    return "border-border bg-canvas text-fg-secondary";
  }, [todo.date, todo.done, todayStr]);

  return (
    <div className="group flex items-center gap-2 border-b border-border-subtle px-3 py-2 last:border-b-0 hover:bg-hover/50">
      {/* 彩色方块 = 类型切换入口：点开「修改为」四选一下拉 */}
      <div className="relative shrink-0">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setMenuOpen((prev) => !prev)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title={`类型：${todoTypeLabel(todo.type)}，点击修改`}
          aria-label={`修改待办类型，当前${todoTypeLabel(todo.type)}`}
          className="flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover"
        >
          <span
            aria-hidden="true"
            className={`h-3 w-3 rounded-[3px] ${todoTypeColor(todo.type)} ${
              todo.done ? "opacity-50" : ""
            }`}
          />
        </button>
        {menuOpen
          ? createPortal(
              <div
                ref={menuRef}
                role="menu"
                aria-label="修改为"
                className="fixed z-[100] w-36 rounded-lg border border-border bg-elevated p-1 shadow-lg"
                style={menuPosition(triggerRef.current)}
              >
                <div className="px-2 py-1 text-[10px] text-fg-muted">修改为</div>
                {TYPE_MENU_OPTIONS.map((option) => (
                  <button
                    key={option.type}
                    type="button"
                    role="menuitemradio"
                    aria-checked={option.type === todo.type}
                    onClick={() => {
                      setMenuOpen(false);
                      onTypeChange(todo, option.type);
                    }}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-hover hover:text-fg ${
                      option.type === todo.type ? "text-fg" : "text-fg-secondary"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-2.5 w-2.5 shrink-0 rounded-[2px] ${todoTypeColor(option.type)}`}
                    />
                    <span className="min-w-0 flex-1 truncate">{option.label}</span>
                    {option.type === todo.type ? (
                      <CheckIcon size={12} className="shrink-0 text-accent" />
                    ) : null}
                  </button>
                ))}
              </div>,
              triggerRef.current?.closest("dialog[open]") ?? document.body,
            )
          : null}
      </div>

      {/* 完成勾选 */}
      <button
        type="button"
        role="checkbox"
        aria-checked={todo.done}
        onClick={() => onToggleDone(todo)}
        title={todo.done ? "标记为未完成" : "标记为已完成"}
        aria-label={todo.done ? `标记「${todo.title}」为未完成` : `完成待办「${todo.title}」`}
        className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
          todo.done
            ? "border-accent bg-accent text-accent-fg"
            : "border-border text-transparent hover:border-accent"
        }`}
      >
        <CheckIcon size={11} strokeWidth={2.5} />
      </button>

      {/* 标题（完成划线）+ 日期徽标 */}
      <span
        className={`min-w-0 flex-1 truncate text-sm ${
          todo.done ? "text-fg-muted line-through" : "text-fg"
        }`}
        title={todo.title}
      >
        {todo.title}
      </span>
      {todo.date !== null ? (
        <span
          className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] tabular-nums ${dateBadgeClass}`}
        >
          {todo.date}
        </span>
      ) : null}

      {/* 编辑 / 删除（悬停显示，与 FilterNavItem 一致） */}
      <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
        <button
          type="button"
          onClick={() => onEdit(todo)}
          title={`编辑「${todo.title}」`}
          aria-label={`编辑待办「${todo.title}」`}
          className="rounded p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <EditIcon size={13} />
        </button>
        <button
          type="button"
          onClick={() => onDelete(todo)}
          title={`删除「${todo.title}」`}
          aria-label={`删除待办「${todo.title}」`}
          className="rounded p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-danger"
        >
          <TrashIcon size={13} />
        </button>
      </span>
    </div>
  );
}

/** 下拉菜单位置：贴着方块按钮下缘左对齐（按钮即锚点） */
function menuPosition(trigger: HTMLElement | null): { left: number; top: number } {
  if (trigger === null) {
    return { left: 0, top: 0 };
  }
  const bounds = trigger.getBoundingClientRect();
  return {
    left: Math.max(4, Math.min(bounds.left, window.innerWidth - 152)),
    top: bounds.bottom + 4,
  };
}

// ---------------------------------------------------------------------------
// 编辑对话框：标题 / 类型 / 日期，模式照 AddWebResourceDialog
// （isOpen/onClose、useDialogFocus、Esc、行内错误）
// ---------------------------------------------------------------------------

interface TodoEditDialogProps {
  /** 正在编辑的待办；null = 关闭 */
  todo: TodoItem | null;
  onClose: () => void;
}

function TodoEditDialog({ todo, onClose }: TodoEditDialogProps): JSX.Element | null {
  const isOpen = todo !== null;
  const titleId = useId();
  const upsertMutation = useTodosUpsertMutation();
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const [titleDraft, setTitleDraft] = useState("");
  const [typeDraft, setTypeDraft] = useState<TodoType>(DEFAULT_CREATE_TYPE);
  const [dateDraft, setDateDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  // 仅在「关闭 → 打开」翻转时以当前待办回填表单，不中断进行中的编辑
  useEffect(() => {
    if (isOpen && !wasOpenRef.current && todo !== null) {
      setTitleDraft(todo.title);
      setTypeDraft(todo.type);
      setDateDraft(todo.date ?? "");
      setError(null);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, todo]);

  // Esc 关闭（保存中不关）
  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !upsertMutation.isPending) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, upsertMutation.isPending, onClose]);

  if (!isOpen || todo === null) {
    return null;
  }

  const handleSubmit = async () => {
    if (upsertMutation.isPending) {
      return;
    }
    const title = titleDraft.trim();
    if (title === "") {
      setError("待办内容不能为空");
      return;
    }
    setError(null);
    try {
      await upsertMutation.mutateAsync({
        id: todo.id,
        title,
        done: todo.done,
        type: typeDraft,
        date: dateDraft === "" ? null : dateDraft,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存待办失败");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
        onClick={upsertMutation.isPending ? undefined : onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex max-h-[85vh] w-full max-w-md flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
      >
        {/* 弹窗头部 */}
        <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-5 py-3.5">
          <h2 id={titleId} className="flex items-center gap-1.5 text-base font-semibold text-fg">
            <TodoIcon size={16} className="text-accent" />
            <span>编辑待办</span>
          </h2>
          <button
            type="button"
            disabled={upsertMutation.isPending}
            onClick={onClose}
            title="关闭"
            aria-label="关闭编辑待办"
            className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            <XIcon size={14} />
          </button>
        </div>

        {/* 表单主体 */}
        <div
          className="scrollable flex-1 space-y-4 overflow-y-auto p-5"
          style={{ scrollbarGutter: "stable" }}
        >
          <div>
            <label
              htmlFor={`${titleId}-title`}
              className="mb-1 block text-xs font-medium text-fg-secondary"
            >
              内容 <span className="text-danger">*</span>
            </label>
            <input
              id={`${titleId}-title`}
              type="text"
              value={titleDraft}
              onChange={(event) => {
                setTitleDraft(event.target.value);
                setError(null);
              }}
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor={`${titleId}-type`}
              className="mb-1 block text-xs font-medium text-fg-secondary"
            >
              四象限类型
            </label>
            <select
              id={`${titleId}-type`}
              value={typeDraft}
              onChange={(event) => setTypeDraft(event.target.value as TodoType)}
              className="w-full rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm text-fg focus:border-accent focus:outline-none"
            >
              {TYPE_MENU_OPTIONS.map((option) => (
                <option key={option.type} value={option.type}>
                  {option.label}
                </option>
              ))}
            </select>
            <p className="mt-1.5 flex items-center gap-1.5 text-[11px] text-fg-muted">
              <span
                aria-hidden="true"
                className={`h-2 w-2 rounded-[2px] ${todoTypeColor(typeDraft)}`}
              />
              <span>当前类型：{todoTypeLabel(typeDraft)}</span>
            </p>
          </div>

          <div>
            <label
              htmlFor={`${titleId}-date`}
              className="mb-1 block text-xs font-medium text-fg-secondary"
            >
              关联日期（可选）
            </label>
            <div className="flex items-center gap-2">
              <input
                id={`${titleId}-date`}
                type="date"
                value={dateDraft}
                onChange={(event) => setDateDraft(event.target.value)}
                className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-sm tabular-nums text-fg focus:border-accent focus:outline-none"
              />
              <button
                type="button"
                disabled={dateDraft === ""}
                onClick={() => setDateDraft("")}
                title="清除关联日期"
                className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-xs text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
              >
                清除
              </button>
            </div>
            <p className="mt-1 text-[11px] text-fg-muted">
              设置后按 今天 → 未来 分组展示，日历对应日期也会显示色块
            </p>
          </div>

          {error ? (
            <p
              className="rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </div>

        {/* 底部操作栏 */}
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle bg-list/70 px-5 py-3">
          <button
            type="button"
            disabled={upsertMutation.isPending}
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={titleDraft.trim() === "" || upsertMutation.isPending}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {upsertMutation.isPending ? (
              <>
                <SpinnerIcon size={13} />
                <span>正在保存…</span>
              </>
            ) : (
              <span>保存</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
