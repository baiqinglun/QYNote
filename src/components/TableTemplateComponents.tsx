import { useMemo, useState } from "react";
import { useTagStyle } from "../hooks";
import {
  coerceCellValue,
  createDefaultTableDocument,
  createEmptyRow,
  createTableId,
  getColumnTypeLabel,
  getDefaultColumnWidth,
  parseTableDocument,
  pickNextOptionColor,
  serializeTableDocument,
  TABLE_COLUMN_TYPE_OPTIONS,
  type TableCellValue,
  type TableColumn,
  type TableColumnType,
  type TableDocument,
  type TableSelectOption,
} from "../lib/tableDoc";
import { getTagPillAppearance, TAG_COLOR_OPTIONS } from "../lib/tagStyle";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  PlusIcon,
  TrashIcon,
  XIcon,
} from "./Icons";

/** 若表格模板正文为空，回落为默认表格 JSON；否则原样返回。 */
export function ensureTableTemplateContent(raw: string): string {
  return raw.trim() === ""
    ? serializeTableDocument(createDefaultTableDocument())
    : raw;
}

interface TableTemplatePreviewProps {
  content: string;
  maxRows?: number;
  maxCols?: number;
  compact?: boolean;
}

/** 表格模板可视化微缩预览：展示列结构（列名 + 类型）与前几行预设数据。 */
export function TableTemplatePreview({
  content,
  maxRows = 5,
  maxCols = 5,
  compact = false,
}: TableTemplatePreviewProps): JSX.Element {
  const { prefs: tagStylePrefs, getTagPillProps } = useTagStyle();
  const doc = useMemo(() => parseTableDocument(content), [content]);

  const visibleCols = useMemo(
    () => doc.columns.filter((col) => !col.hidden),
    [doc.columns],
  );
  const displayCols = visibleCols.slice(0, maxCols);
  const displayRows = doc.rows.slice(0, maxRows);

  const renderCell = (col: TableColumn, raw: TableCellValue | undefined): JSX.Element => {
    if (col.type === "checkbox") {
      return (
        <span className={raw === true ? "font-semibold text-accent" : "text-fg-muted/60"}>
          {raw === true ? "✓" : "○"}
        </span>
      );
    }
    if (col.type === "select" && typeof raw === "string") {
      const opt = col.options?.find((item) => item.id === raw);
      if (!opt) {
        return <span className="text-fg-muted/50">-</span>;
      }
      const pill = getTagPillAppearance(opt.label, {
        colorMode: "single",
        singleColor: opt.color,
        intensity: tagStylePrefs.intensity,
      });
      return (
        <span
          style={pill.style}
          className={`inline-block max-w-full truncate rounded-full border px-1.5 py-0 text-[10px] leading-tight ${pill.className}`}
        >
          {opt.label}
        </span>
      );
    }
    if (col.type === "multiSelect" && Array.isArray(raw)) {
      const opts = raw
        .map((id) => col.options?.find((item) => item.id === id))
        .filter((item): item is TableSelectOption => Boolean(item));
      if (opts.length === 0) {
        return <span className="text-fg-muted/50">-</span>;
      }
      return (
        <span className="inline-flex max-w-full items-center gap-0.5 overflow-hidden">
          {opts.slice(0, 2).map((opt) => {
            const pill = getTagPillAppearance(opt.label, {
              colorMode: "single",
              singleColor: opt.color,
              intensity: tagStylePrefs.intensity,
            });
            return (
              <span
                key={opt.id}
                style={pill.style}
                className={`inline-block max-w-[68px] truncate rounded-full border px-1.5 py-0 text-[10px] leading-tight ${pill.className}`}
              >
                {opt.label}
              </span>
            );
          })}
          {opts.length > 2 ? (
            <span className="text-[10px] text-fg-muted">+{opts.length - 2}</span>
          ) : null}
        </span>
      );
    }
    if (col.type === "tags" && Array.isArray(raw)) {
      const cleanTags = raw
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .map((item) => item.trim());
      if (cleanTags.length === 0) {
        return <span className="text-fg-muted/50">-</span>;
      }
      return (
        <span className="inline-flex max-w-full items-center gap-0.5 overflow-hidden">
          {cleanTags.slice(0, 2).map((tag) => {
            const pill = getTagPillProps(tag);
            return (
              <span
                key={tag}
                style={pill.style}
                className={`inline-block max-w-[68px] truncate rounded-full border px-1.5 py-0 text-[10px] leading-tight ${pill.className}`}
              >
                #{tag}
              </span>
            );
          })}
          {cleanTags.length > 2 ? (
            <span className="text-[10px] text-fg-muted">+{cleanTags.length - 2}</span>
          ) : null}
        </span>
      );
    }
    if (col.type === "relation" && Array.isArray(raw)) {
      return (
        <span className="text-fg-muted">
          {raw.length > 0 ? `已关联 ${raw.length} 条` : "-"}
        </span>
      );
    }
    const text = raw === null || raw === undefined ? "" : String(raw).trim();
    return <span className="truncate text-fg-secondary">{text !== "" ? text : "-"}</span>;
  };

  return (
    <div className="flex h-full flex-col justify-between gap-2 overflow-hidden">
      <div className="overflow-hidden rounded-md border border-border-subtle bg-elevated/60">
        <table className="w-full table-fixed border-collapse text-left">
          <thead>
            <tr className="border-b border-border-subtle bg-subtle/70">
              {displayCols.map((col) => (
                <th
                  key={col.id}
                  className={`truncate font-medium text-fg ${
                    compact ? "px-1.5 py-1 text-[10px]" : "px-2 py-1.5 text-[11px]"
                  }`}
                >
                  <div className="flex items-center gap-1 overflow-hidden">
                    <span className="truncate">{col.name || "未命名列"}</span>
                    <span className="shrink-0 rounded bg-canvas px-1 py-0 text-[9px] font-normal text-fg-muted">
                      {getColumnTypeLabel(col.type)}
                    </span>
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {displayRows.length === 0 ? (
              <tr>
                <td
                  colSpan={Math.max(1, displayCols.length)}
                  className="px-2 py-3 text-center text-[11px] text-fg-muted"
                >
                  仅预设列结构（暂无预设行）
                </td>
              </tr>
            ) : (
              displayRows.map((row) => (
                <tr key={row.id} className="border-b border-border-subtle/70 last:border-b-0">
                  {displayCols.map((col) => (
                    <td
                      key={col.id}
                      className={`truncate ${
                        compact ? "px-1.5 py-1 text-[10px]" : "px-2 py-1.5 text-[11px]"
                      }`}
                    >
                      {renderCell(col, row.cells[col.id])}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="flex shrink-0 items-center justify-between text-[10px] text-fg-muted">
        <span>
          {doc.columns.length} 列 · {doc.rows.length} 条预设行
        </span>
        {visibleCols.length > displayCols.length ? (
          <span>已显示前 {displayCols.length} 列</span>
        ) : null}
      </div>
    </div>
  );
}

interface TableTemplateEditorProps {
  content: string;
  onChange: (nextContent: string) => void;
}

/** 表格模板可视化编辑器：列结构、选项色板与预设行数据可直接配置。 */
export function TableTemplateEditor({
  content,
  onChange,
}: TableTemplateEditorProps): JSX.Element {
  const { prefs: tagStylePrefs } = useTagStyle();
  const [newOptionDrafts, setNewOptionDrafts] = useState<Record<string, string>>({});

  const doc = useMemo(
    () => parseTableDocument(ensureTableTemplateContent(content)),
    [content],
  );

  const commitDoc = (next: TableDocument) => {
    onChange(serializeTableDocument(next));
  };

  const handleRenameCol = (colId: string, name: string) => {
    commitDoc({
      ...doc,
      columns: doc.columns.map((col) => (col.id === colId ? { ...col, name } : col)),
    });
  };

  const handleChangeColType = (colId: string, nextType: TableColumnType) => {
    const targetCol = doc.columns.find((col) => col.id === colId);
    const baseOptions =
      nextType === "select" || nextType === "multiSelect"
        ? targetCol?.options && targetCol.options.length > 0
          ? targetCol.options
          : nextType === "select" ? [] : [{ id: createTableId("opt"), label: "选项 1", color: pickNextOptionColor(0) }]
        : targetCol?.options;

    commitDoc({
      ...doc,
      columns: doc.columns.map((col) =>
        col.id === colId
          ? {
              ...col,
              type: nextType,
              width: col.width ?? getDefaultColumnWidth(nextType),
              options: baseOptions,
            }
          : col,
      ),
      rows: doc.rows.map((row) => ({
        ...row,
        cells: {
          ...row.cells,
          [colId]: coerceCellValue(row.cells[colId], nextType, baseOptions ?? []),
        },
      })),
    });
  };

  const handleMoveCol = (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= doc.columns.length) {
      return;
    }
    const nextCols = [...doc.columns];
    const [moved] = nextCols.splice(index, 1);
    if (!moved) {
      return;
    }
    nextCols.splice(targetIndex, 0, moved);
    commitDoc({ ...doc, columns: nextCols });
  };

  const handleDeleteCol = (colId: string) => {
    if (doc.columns.length <= 1) {
      return;
    }
    commitDoc({
      ...doc,
      columns: doc.columns.filter((col) => col.id !== colId),
      rows: doc.rows.map((row) => {
        const nextCells = { ...row.cells };
        delete nextCells[colId];
        return { ...row, cells: nextCells };
      }),
    });
  };

  const handleAddCol = () => {
    const newCol: TableColumn = {
      id: createTableId("col"),
      name: `列 ${doc.columns.length + 1}`,
      type: "text",
      width: getDefaultColumnWidth("text"),
    };
    commitDoc({
      ...doc,
      columns: [...doc.columns, newCol],
      rows: doc.rows.map((row) => ({
        ...row,
        cells: { ...row.cells, [newCol.id]: "" },
      })),
    });
  };

  const handleAddOption = (colId: string) => {
    const label = (newOptionDrafts[colId] ?? "").trim();
    if (label === "") {
      return;
    }
    const targetCol = doc.columns.find((col) => col.id === colId);
    if (!targetCol) {
      return;
    }
    const existing = targetCol.options ?? [];
    if (existing.some((opt) => opt.label === label)) {
      setNewOptionDrafts((prev) => ({ ...prev, [colId]: "" }));
      return;
    }
    const nextOption: TableSelectOption = {
      id: createTableId("opt"),
      label,
      color: pickNextOptionColor(existing.length),
    };
    commitDoc({
      ...doc,
      columns: doc.columns.map((col) =>
        col.id === colId ? { ...col, options: [...existing, nextOption] } : col,
      ),
    });
    setNewOptionDrafts((prev) => ({ ...prev, [colId]: "" }));
  };

  const handleUpdateOption = (
    colId: string,
    optId: string,
    patch: Partial<TableSelectOption>,
  ) => {
    commitDoc({
      ...doc,
      columns: doc.columns.map((col) =>
        col.id === colId
          ? {
              ...col,
              options: (col.options ?? []).map((opt) =>
                opt.id === optId ? { ...opt, ...patch } : opt,
              ),
            }
          : col,
      ),
    });
  };

  const handleDeleteOption = (colId: string, optId: string) => {
    commitDoc({
      ...doc,
      columns: doc.columns.map((col) =>
        col.id === colId
          ? {
              ...col,
              options: (col.options ?? []).filter((opt) => opt.id !== optId),
            }
          : col,
      ),
      rows: doc.rows.map((row) => {
        const val = row.cells[colId];
        if (val === optId) {
          return { ...row, cells: { ...row.cells, [colId]: "" } };
        }
        if (Array.isArray(val) && val.includes(optId)) {
          return {
            ...row,
            cells: {
              ...row.cells,
              [colId]: val.filter((item) => item !== optId),
            },
          };
        }
        return row;
      }),
    });
  };

  const handleAddRow = () => {
    commitDoc({
      ...doc,
      rows: [...doc.rows, createEmptyRow(doc.columns)],
    });
  };

  const handleDeleteRow = (rowId: string) => {
    commitDoc({
      ...doc,
      rows: doc.rows.filter((row) => row.id !== rowId),
    });
  };

  const handleCellChange = (rowId: string, colId: string, value: TableCellValue) => {
    commitDoc({
      ...doc,
      rows: doc.rows.map((row) =>
        row.id === rowId ? { ...row, cells: { ...row.cells, [colId]: value } } : row,
      ),
    });
  };

  const renderCellEditor = (
    rowId: string,
    col: TableColumn,
    raw: TableCellValue | undefined,
  ): JSX.Element => {
    if (col.type === "checkbox") {
      return (
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-secondary">
          <input
            type="checkbox"
            checked={raw === true}
            onChange={(event) => handleCellChange(rowId, col.id, event.target.checked)}
            aria-label={`${col.name} 预设值`}
            className="h-3.5 w-3.5 accent-accent"
          />
          <span>{raw === true ? "是" : "否"}</span>
        </label>
      );
    }

    if (col.type === "select") {
      const value = typeof raw === "string" ? raw : "";
      const options = col.options ?? [];
      return (
        <select
          value={value}
          onChange={(event) => handleCellChange(rowId, col.id, event.target.value)}
          aria-label={`${col.name} 单选预设值`}
          className="w-full rounded border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
        >
          <option value="">（留空）</option>
          {options.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.label}
            </option>
          ))}
        </select>
      );
    }

    if (col.type === "multiSelect") {
      const selectedIds = Array.isArray(raw) ? raw : [];
      const options = col.options ?? [];
      if (options.length === 0) {
        return <span className="text-[11px] text-fg-muted">请先在上方添加选项</span>;
      }
      return (
        <div className="flex flex-wrap gap-1">
          {options.map((opt) => {
            const active = selectedIds.includes(opt.id);
            const pill = getTagPillAppearance(opt.label, {
              colorMode: "single",
              singleColor: opt.color,
              intensity: tagStylePrefs.intensity,
            });
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  const next = active
                    ? selectedIds.filter((id) => id !== opt.id)
                    : [...selectedIds, opt.id];
                  handleCellChange(rowId, col.id, next);
                }}
                style={active ? pill.style : undefined}
                className={`rounded-full border px-1.5 py-0.5 text-[10px] transition-colors ${
                  active
                    ? pill.className
                    : "border-border-subtle bg-canvas text-fg-muted hover:text-fg"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      );
    }

    if (col.type === "tags") {
      const currentTags = Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === "string")
        : [];
      return (
        <input
          type="text"
          value={currentTags.join(", ")}
          onChange={(event) => {
            const parsed = event.target.value
              .split(/[,，]/)
              .map((item) => item.trim())
              .filter(Boolean);
            handleCellChange(rowId, col.id, parsed);
          }}
          placeholder="标签1, 标签2"
          aria-label={`${col.name} 标签预设值`}
          className="w-full rounded border border-border bg-elevated px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
        />
      );
    }

    if (col.type === "relation") {
      const count = Array.isArray(raw) ? raw.length : 0;
      return (
        <span className="text-[11px] text-fg-muted">
          {count > 0 ? `已预设 ${count} 条关联（建表后可编辑）` : "建表后关联笔记"}
        </span>
      );
    }

    if (col.type === "number") {
      return (
        <input
          type="number"
          value={typeof raw === "number" ? String(raw) : ""}
          onChange={(event) => {
            const val = event.target.value.trim();
            handleCellChange(rowId, col.id, val === "" ? null : Number(val));
          }}
          placeholder="数字"
          aria-label={`${col.name} 数字预设值`}
          className="w-full rounded border border-border bg-elevated px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
        />
      );
    }

    if (col.type === "date") {
      return (
        <input
          type="date"
          value={typeof raw === "string" ? raw : ""}
          onChange={(event) => handleCellChange(rowId, col.id, event.target.value)}
          aria-label={`${col.name} 日期预设值`}
          className="w-full rounded border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none"
        />
      );
    }

    return (
      <input
        type="text"
        value={typeof raw === "string" ? raw : ""}
        onChange={(event) => handleCellChange(rowId, col.id, event.target.value)}
        placeholder={col.type === "url" ? "https://..." : "预设文本"}
        aria-label={`${col.name} 预设值`}
        className="w-full rounded border border-border bg-elevated px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
      />
    );
  };

  return (
    <div className="scrollable flex-1 space-y-6 overflow-y-auto p-6" style={{ scrollbarGutter: "stable" }}>
      {/* 一、列结构配置 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-xs font-semibold text-fg">列结构配置</h3>
            <p className="mt-0.5 text-[11px] text-fg-muted">
              自定义字段名称、数据类型及单选/多选预设选项，新建表格时直接继承
            </p>
          </div>
          <button
            type="button"
            onClick={handleAddCol}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <PlusIcon size={12} />
            <span>添加列</span>
          </button>
        </div>

        <div className="space-y-2">
          {doc.columns.map((col, idx) => {
            const hasOptions = col.type === "select" || col.type === "multiSelect";
            const options = col.options ?? [];
            return (
              <div
                key={col.id}
                className="rounded-lg border border-border bg-elevated p-3 shadow-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-5 shrink-0 text-center text-[11px] font-medium tabular-nums text-fg-muted">
                    {idx + 1}
                  </span>
                  <input
                    type="text"
                    value={col.name}
                    onChange={(event) => handleRenameCol(col.id, event.target.value)}
                    placeholder="列名称"
                    aria-label={`第 ${idx + 1} 列名称`}
                    className="min-w-[140px] flex-1 rounded-md border border-border bg-canvas px-2.5 py-1 text-xs font-medium text-fg focus:border-accent focus:outline-none"
                  />
                  <select
                    value={col.type}
                    onChange={(event) =>
                      handleChangeColType(col.id, event.target.value as TableColumnType)
                    }
                    aria-label={`第 ${idx + 1} 列类型`}
                    className="rounded-md border border-border bg-canvas px-2 py-1 text-xs text-fg-secondary focus:border-accent focus:outline-none"
                  >
                    {TABLE_COLUMN_TYPE_OPTIONS.map((opt) => (
                      <option key={opt.type} value={opt.type}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => handleMoveCol(idx, -1)}
                      title="上移列"
                      aria-label={`上移列「${col.name}」`}
                      className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <ArrowUpIcon size={13} />
                    </button>
                    <button
                      type="button"
                      disabled={idx === doc.columns.length - 1}
                      onClick={() => handleMoveCol(idx, 1)}
                      title="下移列"
                      aria-label={`下移列「${col.name}」`}
                      className="rounded p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <ArrowDownIcon size={13} />
                    </button>
                    <button
                      type="button"
                      disabled={doc.columns.length <= 1}
                      onClick={() => handleDeleteCol(col.id)}
                      title={doc.columns.length <= 1 ? "至少保留一列" : "删除列"}
                      aria-label={`删除列「${col.name}」`}
                      className="rounded p-1 text-fg-muted transition-colors hover:bg-danger-soft hover:text-danger disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      <TrashIcon size={13} />
                    </button>
                  </div>
                </div>

                {hasOptions ? (
                  <div className="mt-2.5 border-t border-border-subtle pt-2.5">
                    <div className="mb-1.5 text-[11px] font-medium text-fg-muted">
                      预设选项（{options.length}）
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {options.map((opt) => {
                        const pill = getTagPillAppearance(opt.label, {
                          colorMode: "single",
                          singleColor: opt.color,
                          intensity: tagStylePrefs.intensity,
                        });
                        return (
                          <div
                            key={opt.id}
                            className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-canvas px-1.5 py-0.5"
                          >
                            <select
                              value={opt.color}
                              onChange={(event) =>
                                handleUpdateOption(col.id, opt.id, {
                                  color: event.target.value as TableSelectOption["color"],
                                })
                              }
                              aria-label={`选项「${opt.label}」颜色`}
                              className="rounded bg-transparent text-[10px] text-fg-muted focus:outline-none"
                            >
                              {TAG_COLOR_OPTIONS.map((c) => (
                                <option key={c.key} value={c.key}>
                                  {c.label}
                                </option>
                              ))}
                            </select>
                            <input
                              key={`${opt.id}:${opt.label}`}
                              defaultValue={opt.label}
                              aria-label={`重命名选项 ${opt.label}`}
                              style={pill.style}
                              className={`w-24 rounded-full border px-1.5 py-0 text-[10px] ${pill.className}`}
                              onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
                              onBlur={(event) => {
                                const label = event.currentTarget.value.trim();
                                if (!label || options.some((other) => other.id !== opt.id && other.label === label)) {
                                  event.currentTarget.value = opt.label;
                                } else if (label !== opt.label) handleUpdateOption(col.id, opt.id, { label });
                              }}
                            />
                            <button
                              type="button"
                              onClick={() => handleDeleteOption(col.id, opt.id)}
                              title={`删除选项「${opt.label}」`}
                              aria-label={`删除选项「${opt.label}」`}
                              className="rounded p-0.5 text-fg-muted hover:text-danger"
                            >
                              <XIcon size={10} />
                            </button>
                          </div>
                        );
                      })}
                      <div className="inline-flex items-center gap-1">
                        <input
                          type="text"
                          value={newOptionDrafts[col.id] ?? ""}
                          onChange={(event) =>
                            setNewOptionDrafts((prev) => ({
                              ...prev,
                              [col.id]: event.target.value,
                            }))
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              event.preventDefault();
                              handleAddOption(col.id);
                            }
                          }}
                          placeholder="新选项名称"
                          aria-label={`为「${col.name}」新增选项`}
                          className="w-24 rounded border border-border bg-canvas px-2 py-0.5 text-[11px] text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => handleAddOption(col.id)}
                          title="添加选项"
                          aria-label={`添加「${col.name}」选项`}
                          className="rounded border border-border bg-canvas px-1.5 py-0.5 text-[11px] text-fg-secondary hover:bg-hover hover:text-fg"
                        >
                          添加
                        </button>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      {/* 二、预设行数据 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-xs font-semibold text-fg">
              预设行数据（{doc.rows.length}）
            </h3>
            <p className="mt-0.5 text-[11px] text-fg-muted">
              可留空仅保留表头结构，也可预先填入示例或固定初始行
            </p>
          </div>
          <button
            type="button"
            onClick={handleAddRow}
            className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
          >
            <PlusIcon size={12} />
            <span>添加预设行</span>
          </button>
        </div>

        {doc.rows.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border bg-canvas px-4 py-6 text-center text-xs text-fg-muted">
            暂无预设行：用此模板创建表格时将仅生成上述列结构
          </div>
        ) : (
          <div className="scrollable overflow-x-auto rounded-lg border border-border bg-elevated">
            <table className="w-full min-w-[600px] border-collapse text-left">
              <thead>
                <tr className="border-b border-border-subtle bg-subtle/60">
                  <th className="w-9 px-2 py-2 text-center text-[11px] font-medium text-fg-muted">
                    #
                  </th>
                  {doc.columns.map((col) => (
                    <th
                      key={col.id}
                      className="min-w-[140px] px-2.5 py-2 text-xs font-medium text-fg"
                    >
                      <div className="flex items-center gap-1">
                        <span className="truncate">{col.name || "未命名列"}</span>
                        <span className="shrink-0 rounded bg-canvas px-1 py-0 text-[10px] font-normal text-fg-muted">
                          {getColumnTypeLabel(col.type)}
                        </span>
                      </div>
                    </th>
                  ))}
                  <th className="w-10 px-2 py-2" aria-label="行操作" />
                </tr>
              </thead>
              <tbody>
                {doc.rows.map((row, rowIdx) => (
                  <tr
                    key={row.id}
                    className="border-b border-border-subtle/70 last:border-b-0"
                  >
                    <td className="px-2 py-2 text-center text-[11px] tabular-nums text-fg-muted">
                      {rowIdx + 1}
                    </td>
                    {doc.columns.map((col) => (
                      <td key={col.id} className="px-2.5 py-2 align-middle">
                        {renderCellEditor(row.id, col, row.cells[col.id])}
                      </td>
                    ))}
                    <td className="px-2 py-2 text-center">
                      <button
                        type="button"
                        onClick={() => handleDeleteRow(row.id)}
                        title={`删除第 ${rowIdx + 1} 行`}
                        aria-label={`删除第 ${rowIdx + 1} 行`}
                        className="rounded p-1 text-fg-muted transition-colors hover:bg-danger-soft hover:text-danger"
                      >
                        <TrashIcon size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
