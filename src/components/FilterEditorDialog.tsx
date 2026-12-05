import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useDialogFocus } from "../hooks";
import { CATEGORY_OPTIONS, STATUS_OPTIONS } from "../lib/constants";
import {
  createDefaultRule,
  defaultValueFor,
  FILTER_FIELD_META,
  FILTER_FIELD_OPTIONS,
  FILTER_OPERATOR_LABELS,
  matchesSavedFilter,
  operatorNeedsValue,
  type FilterableItem,
  type FilterField,
  type FilterMatchMode,
  type FilterOperator,
  type FilterRule,
  type SavedFilter,
} from "../lib/noteFilters";
import { FilterIcon, PlusIcon, SpinnerIcon, TrashIcon, XIcon } from "./Icons";

interface FilterEditorDialogProps {
  isOpen: boolean;
  /** null = 新建筛选器；非 null = 编辑筛选器（支持改名与改规则） */
  editingFilter: SavedFilter | null;
  /** 新建时预填的条件（如从当前网格快速筛选「存为筛选器」） */
  seedRules?: FilterRule[];
  allCards: FilterableItem[];
  availableTags: string[];
  isSaving: boolean;
  onClose: () => void;
  onSave: (input: {
    id?: string;
    name: string;
    matchMode: FilterMatchMode;
    rules: FilterRule[];
  }) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
}

/** 新建 / 编辑保存筛选器弹窗：名称 + 且/或模式 + 多条属性规则 + 实时匹配数量预览。 */
export function FilterEditorDialog({
  isOpen,
  editingFilter,
  seedRules,
  allCards,
  availableTags,
  isSaving,
  onClose,
  onSave,
  onDelete,
}: FilterEditorDialogProps): JSX.Element | null {
  const titleId = useId();
  const tagListId = useId();
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const [name, setName] = useState("");
  const [matchMode, setMatchMode] = useState<FilterMatchMode>("all");
  const [rules, setRules] = useState<FilterRule[]>(() => [createDefaultRule()]);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  // 仅在「关闭 → 打开」时初始化表单，避免后台 query refetch 覆盖编辑态
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      if (editingFilter) {
        setName(editingFilter.name);
        setMatchMode(editingFilter.matchMode);
        setRules(
          editingFilter.rules.length > 0
            ? editingFilter.rules.map((rule) => ({ ...rule }))
            : [createDefaultRule()],
        );
      } else {
        setName("");
        setMatchMode("all");
        setRules(
          seedRules && seedRules.length > 0
            ? seedRules.map((rule) => ({ ...rule }))
            : [createDefaultRule()],
        );
      }
      setError(null);
    }
    wasOpenRef.current = isOpen;
  }, [isOpen, editingFilter, seedRules]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isSaving) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, isSaving, onClose]);

  const matchedCount = useMemo(
    () =>
      allCards.filter((card) =>
        matchesSavedFilter(card, { matchMode, rules }),
      ).length,
    [allCards, matchMode, rules],
  );

  if (!isOpen) {
    return null;
  }

  const updateRuleField = (id: string, nextField: FilterField) => {
    const meta = FILTER_FIELD_META[nextField];
    const nextOp = meta.operators[0]!;
    const nextValue = defaultValueFor(nextField, nextOp);
    setRules((prev) =>
      prev.map((rule) =>
        rule.id === id
          ? { ...rule, field: nextField, operator: nextOp, value: nextValue }
          : rule,
      ),
    );
  };

  const updateRuleOperator = (id: string, nextOp: FilterOperator) => {
    setRules((prev) =>
      prev.map((rule) => {
        if (rule.id !== id) {
          return rule;
        }
        const prevNeedsVal = operatorNeedsValue(rule.operator);
        const nextNeedsVal = operatorNeedsValue(nextOp);
        let nextValue = rule.value;
        if (!nextNeedsVal) {
          nextValue = "";
        } else if (
          !prevNeedsVal ||
          nextOp === "withinDays" ||
          rule.operator === "withinDays"
        ) {
          nextValue = defaultValueFor(rule.field, nextOp);
        }
        return { ...rule, operator: nextOp, value: nextValue };
      }),
    );
  };

  const updateRuleValue = (id: string, value: string) => {
    setRules((prev) =>
      prev.map((rule) => (rule.id === id ? { ...rule, value } : rule)),
    );
  };

  const removeRule = (id: string) => {
    setRules((prev) => prev.filter((rule) => rule.id !== id));
  };

  const handleSave = async () => {
    const trimmed = name.trim();
    if (trimmed === "") {
      setError("请输入筛选器名称");
      return;
    }
    if (isSaving) {
      return;
    }
    setError(null);
    try {
      await onSave({
        id: editingFilter?.id,
        name: trimmed,
        matchMode,
        rules,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存筛选器失败");
    }
  };

  const handleDelete = async () => {
    if (!editingFilter || !onDelete || isSaving) {
      return;
    }
    setError(null);
    try {
      await onDelete(editingFilter.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除筛选器失败");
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
        onClick={isSaving ? undefined : onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
      >
        {/* 弹窗头部 */}
        <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FilterIcon size={16} className="text-accent" />
            <div>
              <h2 id={titleId} className="text-base font-semibold text-fg">
                {editingFilter ? "编辑筛选器" : "新建筛选器"}
              </h2>
              <p className="mt-0.5 text-xs text-fg-muted">
                组合多属性条件并保存到左侧边栏，可随时修改名称和规则
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            title="关闭"
            aria-label="关闭筛选器弹窗"
            className="rounded-md p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            <XIcon size={15} />
          </button>
        </div>

        {/* 表单主体 */}
        <div
          className="scrollable flex-1 space-y-4 overflow-y-auto p-5"
          style={{ scrollbarGutter: "stable" }}
        >
          <div>
            <label
              htmlFor={`${titleId}-name`}
              className="mb-1 block text-xs font-medium text-fg-secondary"
            >
              筛选器名称
            </label>
            <input
              id={`${titleId}-name`}
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void handleSave();
                }
              }}
              placeholder="例如：近期未归档文献"
              aria-label="筛选器名称"
              className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 text-sm text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-fg-secondary">匹配方式</span>
              <div
                role="group"
                aria-label="匹配方式"
                className="inline-flex rounded-md border border-border bg-subtle p-0.5"
              >
                <button
                  type="button"
                  onClick={() => setMatchMode("all")}
                  className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                    matchMode === "all"
                      ? "bg-elevated text-fg shadow-sm"
                      : "text-fg-muted hover:text-fg"
                  }`}
                >
                  满足全部条件（且）
                </button>
                <button
                  type="button"
                  onClick={() => setMatchMode("any")}
                  className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                    matchMode === "any"
                      ? "bg-elevated text-fg shadow-sm"
                      : "text-fg-muted hover:text-fg"
                  }`}
                >
                  满足任一条件（或）
                </button>
              </div>
            </div>

            <span className="rounded-full bg-subtle px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-fg-secondary">
              当前匹配 {matchedCount} / {allCards.length} 条项目
            </span>
          </div>

          {/* 规则列表 */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-fg-secondary">筛选条件</span>
              <button
                type="button"
                onClick={() => setRules((prev) => [...prev, createDefaultRule()])}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent-soft"
              >
                <PlusIcon size={12} />
                <span>添加条件</span>
              </button>
            </div>

            {rules.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border bg-canvas px-3 py-4 text-center text-xs text-fg-muted">
                未设置条件（将匹配全部笔记），点击「添加条件」开始配置
              </div>
            ) : (
              <div className="space-y-2">
                {rules.map((rule, index) => {
                  const meta = FILTER_FIELD_META[rule.field];
                  const needsValue = operatorNeedsValue(rule.operator);
                  return (
                    <div
                      key={rule.id}
                      className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-canvas p-2"
                    >
                      <select
                        value={rule.field}
                        onChange={(event) =>
                          updateRuleField(rule.id, event.target.value as FilterField)
                        }
                        aria-label={`条件 ${index + 1} 字段`}
                        className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
                      >
                        {FILTER_FIELD_OPTIONS.map((opt) => (
                          <option key={opt.field} value={opt.field}>
                            {opt.label}
                          </option>
                        ))}
                      </select>

                      <select
                        value={rule.operator}
                        onChange={(event) =>
                          updateRuleOperator(rule.id, event.target.value as FilterOperator)
                        }
                        aria-label={`条件 ${index + 1} 操作符`}
                        className="rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
                      >
                        {meta.operators.map((op) => (
                          <option key={op} value={op}>
                            {FILTER_OPERATOR_LABELS[op]}
                          </option>
                        ))}
                      </select>

                      {/* 值控件 */}
                      {!needsValue ? (
                        <span className="min-w-0 flex-1 px-2 text-xs text-fg-muted">
                          无需填写值
                        </span>
                      ) : rule.field === "kind" ? (
                        <select
                          value={rule.value}
                          onChange={(event) => updateRuleValue(rule.id, event.target.value)}
                          aria-label={`条件 ${index + 1} 类型值`}
                          className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
                        >
                          {CATEGORY_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : rule.field === "status" ? (
                        <select
                          value={rule.value}
                          onChange={(event) => updateRuleValue(rule.id, event.target.value)}
                          aria-label={`条件 ${index + 1} 状态值`}
                          className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
                        >
                          {STATUS_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : rule.field === "createdAt" || rule.field === "updatedAt" ? (
                        rule.operator === "withinDays" ? (
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <input
                              type="number"
                              min={1}
                              max={3650}
                              value={rule.value}
                              onChange={(event) =>
                                updateRuleValue(rule.id, event.target.value)
                              }
                              aria-label={`条件 ${index + 1} 天数`}
                              className="w-24 rounded-md border border-border bg-elevated px-2 py-1 text-xs tabular-nums text-fg focus:border-accent focus:outline-none"
                            />
                            <span className="text-xs text-fg-muted">天内</span>
                          </div>
                        ) : (
                          <input
                            type="date"
                            value={rule.value}
                            onChange={(event) => updateRuleValue(rule.id, event.target.value)}
                            aria-label={`条件 ${index + 1} 日期`}
                            className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
                          />
                        )
                      ) : (
                        <input
                          type="text"
                          value={rule.value}
                          list={rule.field === "tag" ? tagListId : undefined}
                          onChange={(event) => updateRuleValue(rule.id, event.target.value)}
                          placeholder={
                            rule.field === "tag" ? "输入或选择标签" : "输入关键词"
                          }
                          aria-label={`条件 ${index + 1} 值`}
                          className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
                        />
                      )}

                      <button
                        type="button"
                        onClick={() => removeRule(rule.id)}
                        title="删除条件"
                        aria-label="删除条件"
                        className="rounded-md p-1 text-fg-muted transition-colors hover:bg-hover hover:text-danger"
                      >
                        <XIcon size={13} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <datalist id={tagListId}>
            {availableTags.map((tag) => (
              <option key={tag} value={tag} />
            ))}
          </datalist>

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
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border-subtle bg-list/70 px-5 py-3">
          <div>
            {editingFilter && onDelete ? (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => void handleDelete()}
                className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-danger transition-colors hover:bg-danger-soft disabled:opacity-40"
              >
                <TrashIcon size={13} />
                <span>删除筛选器</span>
              </button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isSaving}
              onClick={onClose}
              className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              取消
            </button>
            <button
              type="button"
              disabled={name.trim() === "" || isSaving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {isSaving ? (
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
    </div>
  );
}
