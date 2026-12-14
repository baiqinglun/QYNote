import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { appendTableColumn, deleteTableRow, insertTableRow, parseEditableTable, moveTableRow, setTableCell, type MarkdownTable } from "../../lib/markdownTable";
import { parseInline, type InlineNode } from "../../lib/markdown";
import { collectFootnotes } from "../../lib/footnotes";
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, TrashIcon } from "../Icons";
import { MathFormula } from "../MathFormula";

interface Props { source: string; footnoteSource: string; mutate: (change: (table: MarkdownTable) => MarkdownTable, event?: string) => boolean }
type CellPosition = { row: number; col: number };
type MenuState = { row: number; x: number; y: number };

export function InlineMarkdownTable({ source, footnoteSource, mutate }: Props): JSX.Element | null {
  const table = parseEditableTable(source);
  const [editing, setEditing] = useState<CellPosition | null>(null);
  const [draft, setDraft] = useState("");
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [dragRow, setDragRow] = useState<number | null>(null);
  const [dropRow, setDropRow] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef(false);
  const composingRef = useRef(false);
  const initialValueRef = useRef("");
  useEffect(() => { if (editing) { inputRef.current?.focus(); inputRef.current?.select(); } }, [editing?.row, editing?.col]);
  useEffect(() => {
    if (!menu) return;
    const close = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(null); };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [menu]);
  if (!table) return null;
  const footnotes = collectFootnotes(footnoteSource);
  const renderInline = (nodes: InlineNode[]): ReactNode => nodes.map((node, index) => {
    switch (node.type) {
      case "text": return <Fragment key={index}>{node.text}</Fragment>;
      case "code": return <code key={index}>{node.text}</code>;
      case "bold": return <strong key={index}>{renderInline(node.children)}</strong>;
      case "italic": return <em key={index}>{renderInline(node.children)}</em>;
      case "strike": return <del key={index}>{renderInline(node.children)}</del>;
      case "highlight": return <mark key={index}>{renderInline(node.children)}</mark>;
      case "underline": return <u key={index}>{renderInline(node.children)}</u>;
      case "math": return <MathFormula key={index} tex={node.tex} display={node.display} />;
      case "footnote": {
        const number = footnotes.numbers.get(node.id);
        const definition = footnotes.definitions.find((item) => item.id === node.id);
        return number && definition ? <span key={index} className="footnote-reference cm-footnote-reference"><sup>[{number}]</sup><span role="tooltip" className="footnote-tooltip">{definition.text}</span></span> : <Fragment key={index}>{`[^${node.id}]`}</Fragment>;
      }
      case "link": case "noteLink": case "resourceLink": return <span key={index} className="text-accent underline">{node.label}</span>;
      case "image": case "resourceImage": return <Fragment key={index}>{node.alt}</Fragment>;
    }
  });

  const beginEdit = (row: number, col: number, value: string) => {
    initialValueRef.current = value;
    setDraft(value);
    setEditing({ row, col });
  };
  const writeCell = (cell: CellPosition, value: string) => mutate((current) => setTableCell(current, cell.row, cell.col, value), "input.type");
  const commit = () => {
    const cell = editing;
    setEditing(null);
    if (!cell || cancelRef.current) { cancelRef.current = false; return; }
    writeCell(cell, draft);
  };
  const insertRow = (index: number) => mutate((current) => insertTableRow(current, index));
  const deleteRow = (index: number) => mutate((current) => deleteTableRow(current, index), "delete.selection");
  const openMenu = (event: React.MouseEvent, row: number) => {
    event.preventDefault(); event.stopPropagation();
    setMenu({ row, x: event.clientX, y: event.clientY });
  };
  const cell = (value: string, row: number, col: number) => {
    const active = editing?.row === row && editing.col === col;
    return active ? (
      <input ref={inputRef} value={draft} onChange={(event) => { const value = event.target.value; setDraft(value); if (!composingRef.current && editing) writeCell(editing, value); }} onCompositionStart={() => { composingRef.current = true; }} onCompositionEnd={(event) => { composingRef.current = false; if (editing) writeCell(editing, event.currentTarget.value); }} onBlur={commit} onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); }
        if (event.key === "Escape") { event.preventDefault(); if (editing) writeCell(editing, initialValueRef.current); cancelRef.current = true; event.currentTarget.blur(); }
      }} aria-label={`${row < 0 ? "表头" : `第 ${row + 1} 行`}第 ${col + 1} 列`} className="cm-table-cell-input" />
    ) : (
      <button type="button" className="cm-table-cell-button" aria-label={`${row < 0 ? "表头" : `第 ${row + 1} 行`}第 ${col + 1} 列${value ? `：${value}` : "，空"}，点击编辑`} onClick={() => beginEdit(row, col, value)}>{value ? renderInline(parseInline(value)) : <span className="cm-table-empty"> </span>}</button>
    );
  };
  return (
    <div className="cm-table-editor" onKeyDown={(event) => event.stopPropagation()}>
      <div className="cm-table-scroller">
        <table>
          <thead><tr><th className="cm-table-row-control" aria-label="表头" />{table.header.map((value, col) => <th key={col} style={{ textAlign: table.separators[col]?.startsWith(":") && table.separators[col]?.endsWith(":") ? "center" : table.separators[col]?.endsWith(":") ? "right" : "left" }}>{cell(value, -1, col)}</th>)}<th className="cm-table-add-col"><button type="button" title="新增一列" aria-label="新增一列" onClick={() => mutate(appendTableColumn)}><PlusIcon size={15} /></button></th></tr></thead>
          <tbody>{table.rows.map((row, rowIndex) => <tr key={rowIndex} className={`${dragRow === rowIndex ? "cm-table-dragging" : ""} ${dropRow === rowIndex ? "cm-table-drop-target" : ""}`} onContextMenu={(event) => openMenu(event, rowIndex)} onDragOver={(event) => { if (dragRow !== null && dragRow !== rowIndex) { event.preventDefault(); setDropRow(rowIndex); } }} onDrop={(event) => { event.preventDefault(); if (dragRow !== null) mutate((current) => moveTableRow(current, dragRow, rowIndex)); setDragRow(null); setDropRow(null); }}>
            <td className="cm-table-row-control"><button type="button" draggable title="拖动移动行，右键打开行操作" aria-label={`第 ${rowIndex + 1} 行操作或拖动`} onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setMenu({ row: rowIndex, x: rect.left, y: rect.bottom }); }} onDragStart={(event) => { setDragRow(rowIndex); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", String(rowIndex)); }} onDragEnd={() => { setDragRow(null); setDropRow(null); }}>⋮⋮</button></td>
            {row.map((value, col) => <td key={col} style={{ textAlign: table.separators[col]?.startsWith(":") && table.separators[col]?.endsWith(":") ? "center" : table.separators[col]?.endsWith(":") ? "right" : "left" }}>{cell(value, rowIndex, col)}</td>)}<td className="cm-table-add-col" />
          </tr>)}</tbody>
        </table>
      </div>
      <button type="button" className="cm-table-add-row" title="新增一行" aria-label="新增一行" onClick={() => insertRow(table.rows.length)}><PlusIcon size={15} /></button>
      {menu ? <div className="fixed inset-0 z-40" onClick={() => setMenu(null)} onContextMenu={(event) => { event.preventDefault(); setMenu(null); }}><div role="menu" aria-label="表格行操作" className="fixed w-40 rounded-lg border border-border bg-elevated p-1 shadow-lg" style={{ left: Math.max(0, Math.min(menu.x, window.innerWidth - 170)), top: Math.max(0, Math.min(menu.y, window.innerHeight - 190)) }} onClick={(event) => event.stopPropagation()}>
        <button type="button" role="menuitem" autoFocus className="cm-table-menu-item" onClick={() => { insertRow(menu.row); setMenu(null); }}><PlusIcon size={14} />在上方新增行</button>
        <button type="button" role="menuitem" className="cm-table-menu-item" onClick={() => { insertRow(menu.row + 1); setMenu(null); }}><PlusIcon size={14} />在下方新增行</button>
        <button type="button" role="menuitem" disabled={menu.row === 0} className="cm-table-menu-item" onClick={() => { mutate((current) => moveTableRow(current, menu.row, menu.row - 1)); setMenu(null); }}><ArrowUpIcon size={14} />上移行</button>
        <button type="button" role="menuitem" disabled={menu.row >= table.rows.length - 1} className="cm-table-menu-item" onClick={() => { mutate((current) => moveTableRow(current, menu.row, menu.row + 1)); setMenu(null); }}><ArrowDownIcon size={14} />下移行</button>
        <button type="button" role="menuitem" className="cm-table-menu-item cm-table-menu-danger" onClick={() => { deleteRow(menu.row); setMenu(null); }}><TrashIcon size={14} />删除行</button>
      </div></div> : null}
    </div>
  );
}
