import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { useDialogFocus, useImportNotes } from "../hooks";
import { KIND_LABELS } from "../lib/constants";
import { normalizeTags, parseTags } from "../lib/format";
import {
  parseImportFile,
  parsePastedText,
  resolveNoteKind,
  type DraftImportItem,
  type ImportKindMode,
  type PasteSplitMode,
} from "../lib/importParser";
import type { CreateNoteInput, ImportNotesResult } from "../lib/types";
import {
  AlertIcon,
  CardIcon,
  CheckIcon,
  DocumentIcon,
  LayoutGridIcon,
  SpinnerIcon,
  TrashIcon,
  UploadIcon,
  XIcon,
} from "./Icons";
import { TagInput } from "./TagInput";

interface ImportNotesDialogProps {
  isOpen: boolean;
  initialKindMode: ImportKindMode;
  onClose: () => void;
  onOpenNote: (id: string) => void;
  onGoGrid: () => void;
}

const KIND_MODE_OPTIONS: { value: ImportKindMode; label: string }[] = [
  { value: "card", label: "导入为卡片" },
  { value: "long", label: "导入为长笔记" },
  { value: "auto", label: "智能识别" },
];

const SPLIT_MODE_OPTIONS: { value: PasteSplitMode; label: string }[] = [
  { value: "divider", label: "按 --- 分隔批量拆分" },
  { value: "heading", label: "按 # 一级标题拆分" },
  { value: "single", label: "整体作为单条导入" },
];

/** 批量导入卡片 / 长笔记弹窗：支持多文件（md/txt/json）与粘贴文本拆分。 */
export function ImportNotesDialog({
  isOpen,
  initialKindMode,
  onClose,
  onOpenNote,
  onGoGrid,
}: ImportNotesDialogProps): JSX.Element | null {
  const titleId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const importMutation = useImportNotes();
  /** 焦点管理：打开时移入弹层、关闭时归还（与 ConfirmDialog 同款） */
  const dialogRef = useDialogFocus<HTMLDivElement>(isOpen);

  const [sourceTab, setSourceTab] = useState<"file" | "paste">("file");
  const [kindMode, setKindMode] = useState<ImportKindMode>(initialKindMode);
  const [pasteSplitMode, setPasteSplitMode] = useState<PasteSplitMode>("divider");
  const [pasteText, setPasteText] = useState("");
  const [drafts, setDrafts] = useState<DraftImportItem[]>([]);
  const [batchTags, setBatchTags] = useState<string[]>([]);
  const [batchTagDraft, setBatchTagDraft] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [result, setResult] = useState<ImportNotesResult | null>(null);
  const [isParsing, setIsParsing] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setKindMode(initialKindMode);
    setSourceTab("file");
    setPasteText("");
    setDrafts([]);
    setBatchTags([]);
    setBatchTagDraft("");
    setWarnings([]);
    setResult(null);
    setIsParsing(false);
    setIsDragging(false);
  }, [isOpen, initialKindMode]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !importMutation.isPending) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, importMutation.isPending, onClose]);

  const selectedCount = useMemo(
    () => drafts.filter((item) => item.selected).length,
    [drafts],
  );
  const cardCount = useMemo(
    () => drafts.filter((item) => item.selected && item.kind === "card").length,
    [drafts],
  );
  const longCount = selectedCount - cardCount;

  if (!isOpen) {
    return null;
  }

  const handleKindModeChange = (nextMode: ImportKindMode) => {
    setKindMode(nextMode);
    setDrafts((prev) =>
      prev.map((item) => ({
        ...item,
        kind: resolveNoteKind(nextMode, undefined, item.content),
      })),
    );
  };

  const handleFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) {
      return;
    }
    setIsParsing(true);
    setResult(null);
    const collected: DraftImportItem[] = [];
    const nextWarnings: string[] = [];

    for (const file of files) {
      try {
        const parsed = await parseImportFile(file, kindMode);
        collected.push(...parsed.items);
        nextWarnings.push(...parsed.warnings);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "读取失败";
        nextWarnings.push(`「${file.name}」解析失败（${msg}）`);
      }
    }

    setDrafts((prev) => [...prev, ...collected]);
    setWarnings(nextWarnings);
    setIsParsing(false);
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) {
      void handleFiles(event.target.files);
      event.target.value = "";
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (event.dataTransfer.files.length > 0) {
      void handleFiles(event.dataTransfer.files);
    }
  };

  const handleParsePaste = () => {
    const parsed = parsePastedText(pasteText, pasteSplitMode, kindMode);
    if (parsed.length === 0) {
      setWarnings(["粘贴内容为空，无法解析"]);
      return;
    }
    setWarnings([]);
    setResult(null);
    setDrafts((prev) => [...prev, ...parsed]);
    setPasteText("");
  };

  const handleImportSubmit = async () => {
    const chosen = drafts.filter((item) => item.selected);
    if (chosen.length === 0) {
      return;
    }
    const extraBatchTags = normalizeTags([...batchTags, ...parseTags(batchTagDraft)]);
    const items: CreateNoteInput[] = chosen.map((item) => ({
      kind: item.kind,
      title: item.title.trim() || (item.kind === "card" ? "未命名卡片" : "未命名长笔记"),
      content: item.content,
      tags: normalizeTags([...item.tags, ...extraBatchTags]),
    }));

    setWarnings([]);
    try {
      const res = await importMutation.mutateAsync({ items });
      setResult(res);
      setDrafts([]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "批量导入失败";
      setWarnings([msg]);
    }
  };

  const allSelected = drafts.length > 0 && selectedCount === drafts.length;
  const firstImported = result?.imported[0];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
    >
      <div
        className="absolute inset-0 bg-black/45 backdrop-blur-[1px]"
        onClick={importMutation.isPending ? undefined : onClose}
      />

      <div
        ref={dialogRef}
        className="relative z-10 flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-border bg-elevated shadow-lg"
      >
        {/* 弹窗头部 */}
        <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-5 py-3.5">
          <div>
            <h2 id={titleId} className="text-base font-semibold text-fg">
              批量导入卡片 / 笔记
            </h2>
            <p className="mt-0.5 text-xs text-fg-muted">
              支持多选 Markdown / TXT / JSON 文件（自动识别 Frontmatter）或粘贴文本批量拆分
            </p>
          </div>
          <button
            type="button"
            disabled={importMutation.isPending}
            onClick={onClose}
            aria-label="关闭导入弹窗"
            title="关闭导入弹窗"
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            <XIcon size={16} />
          </button>
        </div>

        {/* 主体内容 */}
        <div className="scrollable flex-1 space-y-4 overflow-y-auto p-5" style={{ scrollbarGutter: "stable" }}>
          {result ? (
            <div className="space-y-4 rounded-lg border border-border bg-canvas p-5">
              <div className="flex items-start gap-3">
                <div className="rounded-full bg-success-soft p-2 text-success">
                  <CheckIcon size={18} />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-fg">
                    导入完成：成功 {result.imported.length} 条
                    {result.failed.length > 0 ? `，失败 ${result.failed.length} 条` : ""}
                  </h3>
                  <p className="mt-1 text-xs text-fg-secondary">
                    所有导入的卡片与长笔记已写入本地库并完成索引，可随时浏览或继续编辑。
                  </p>
                </div>
              </div>

              {result.failed.length > 0 ? (
                <div className="rounded-md border border-danger/30 bg-danger-soft p-3 text-xs text-danger">
                  <div className="font-medium">以下条目未能导入：</div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-4">
                    {result.failed.map((fail) => (
                      <li key={fail.index}>
                        第 {fail.index + 1} 条（{fail.title || "空标题"}）：{fail.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setResult(null)}
                  className="rounded-md border border-border bg-elevated px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover"
                >
                  继续导入更多
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onGoGrid();
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border bg-elevated px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover"
                >
                  <LayoutGridIcon size={13} />
                  <span>去网格查看</span>
                </button>
                {firstImported ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenNote(firstImported.id);
                    }}
                    className="rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90"
                  >
                    打开第一条笔记
                  </button>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              {/* 导入策略 + 来源 Tab */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  role="tablist"
                  aria-label="导入方式"
                  className="inline-flex rounded-md border border-border bg-subtle p-0.5"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sourceTab === "file"}
                    onClick={() => setSourceTab("file")}
                    className={`rounded-[5px] px-3 py-1 text-xs font-medium transition-colors ${
                      sourceTab === "file"
                        ? "bg-elevated text-fg shadow-sm"
                        : "text-fg-muted hover:text-fg"
                    }`}
                  >
                    从文件批量导入
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={sourceTab === "paste"}
                    onClick={() => setSourceTab("paste")}
                    className={`rounded-[5px] px-3 py-1 text-xs font-medium transition-colors ${
                      sourceTab === "paste"
                        ? "bg-elevated text-fg shadow-sm"
                        : "text-fg-muted hover:text-fg"
                    }`}
                  >
                    粘贴文本拆分
                  </button>
                </div>

                <div
                  role="group"
                  aria-label="目标笔记类型"
                  className="inline-flex rounded-md border border-border bg-subtle p-0.5"
                >
                  {KIND_MODE_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => handleKindModeChange(opt.value)}
                      className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                        kindMode === opt.value
                          ? "bg-elevated text-fg shadow-sm"
                          : "text-fg-muted hover:text-fg"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 文件选择 / 粘贴区 */}
              {sourceTab === "file" ? (
                <div
                  onDragOver={(event) => {
                    event.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={() => setIsDragging(false)}
                  onDrop={handleDrop}
                  className={`flex flex-col items-center justify-center rounded-lg border-2 border-dashed p-6 text-center transition-colors ${
                    isDragging
                      ? "border-accent bg-accent-soft/40"
                      : "border-border bg-canvas hover:border-accent/50"
                  }`}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept=".md,.markdown,.txt,.json,text/markdown,text/plain,application/json"
                    onChange={handleFileChange}
                    className="hidden"
                    aria-hidden="true"
                  />
                  <div className="rounded-full bg-accent-soft p-2.5 text-accent">
                    {isParsing ? <SpinnerIcon size={18} /> : <UploadIcon size={18} />}
                  </div>
                  <p className="mt-2.5 text-xs font-medium text-fg">
                    拖拽多个 .md / .txt / .json 文件到此处，或点击选择文件
                  </p>
                  <p className="mt-1 text-[11px] text-fg-muted">
                    自动读取 YAML Frontmatter 中的 title / kind / tags，JSON 支持数组或 {"{ notes: [...] }"}
                  </p>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isParsing}
                    className="mt-3 rounded-md border border-border bg-elevated px-3.5 py-1.5 text-xs font-medium text-fg shadow-sm hover:bg-hover disabled:opacity-50"
                  >
                    选择文件（可多选）
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5 rounded-lg border border-border bg-canvas p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-fg-secondary">拆分规则</span>
                    <select
                      value={pasteSplitMode}
                      onChange={(event) => {
                        const v = event.target.value;
                        if (v === "divider" || v === "heading" || v === "single") {
                          setPasteSplitMode(v);
                        }
                      }}
                      aria-label="粘贴文本拆分规则"
                      className="rounded-md border border-border bg-elevated px-2.5 py-1 text-xs text-fg focus:border-accent focus:outline-none"
                    >
                      {SPLIT_MODE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value} className="bg-elevated text-fg">
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <textarea
                    rows={5}
                    value={pasteText}
                    onChange={(event) => setPasteText(event.target.value)}
                    placeholder="粘贴多段 Markdown 或文本内容，例如用单独一行的 --- 分隔多张卡片…"
                    className="scrollable w-full resize-y rounded-md border border-border bg-elevated p-2.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={handleParsePaste}
                      disabled={pasteText.trim() === ""}
                      className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-40"
                    >
                      解析并加入待导入列表
                    </button>
                  </div>
                </div>
              )}

              {/* 警告信息 */}
              {warnings.length > 0 ? (
                <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-warning">
                  <AlertIcon size={14} className="mt-0.5 shrink-0" />
                  <ul className="space-y-0.5">
                    {warnings.map((warn, idx) => (
                      <li key={idx}>{warn}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {/* 统一追加标签 */}
              <div className="rounded-lg border border-border-subtle bg-canvas px-3.5 py-2.5">
                <div className="mb-1.5 text-[11px] text-fg-muted">
                  为本批导入统一追加标签（可选）
                </div>
                <TagInput
                  tags={batchTags}
                  onTagsChange={setBatchTags}
                  draft={batchTagDraft}
                  onDraftChange={setBatchTagDraft}
                />
              </div>

              {/* 待导入队列 */}
              {drafts.length > 0 ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-3">
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-secondary">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setDrafts((prev) =>
                              prev.map((item) => ({ ...item, selected: checked })),
                            );
                          }}
                          className="h-3.5 w-3.5 rounded border-border accent-accent"
                        />
                        <span>全选</span>
                      </label>
                      <span className="text-fg-muted">
                        已选 {selectedCount} / {drafts.length} 条（{KIND_LABELS.card} {cardCount} ·{" "}
                        {KIND_LABELS.long} {longCount}）
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setDrafts([])}
                      className="text-fg-muted hover:text-danger"
                    >
                      清空列表
                    </button>
                  </div>

                  <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-canvas">
                    {drafts.map((item) => {
                      const isCard = item.kind === "card";
                      return (
                        <li
                          key={item.key}
                          className={`flex items-center gap-2.5 px-3 py-2 transition-colors ${
                            item.selected ? "" : "opacity-50"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={item.selected}
                            aria-label={`选择 ${item.title}`}
                            onChange={(event) => {
                              const checked = event.target.checked;
                              setDrafts((prev) =>
                                prev.map((d) =>
                                  d.key === item.key ? { ...d, selected: checked } : d,
                                ),
                              );
                            }}
                            className="h-3.5 w-3.5 shrink-0 rounded border-border accent-accent"
                          />

                          <button
                            type="button"
                            onClick={() => {
                              setDrafts((prev) =>
                                prev.map((d) =>
                                  d.key === item.key
                                    ? { ...d, kind: d.kind === "card" ? "long" : "card" }
                                    : d,
                                ),
                              );
                            }}
                            title="点击切换卡片 / 长笔记"
                            className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              isCard
                                ? "bg-card-soft text-card"
                                : "bg-long-soft text-long"
                            }`}
                          >
                            {isCard ? <CardIcon size={10} /> : <DocumentIcon size={10} />}
                            {KIND_LABELS[item.kind]}
                          </button>

                          <input
                            type="text"
                            value={item.title}
                            onChange={(event) => {
                              const value = event.target.value;
                              setDrafts((prev) =>
                                prev.map((d) =>
                                  d.key === item.key ? { ...d, title: value } : d,
                                ),
                              );
                            }}
                            aria-label="编辑导入标题"
                            className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-1.5 py-0.5 text-xs font-medium text-fg hover:border-border focus:border-accent focus:bg-elevated focus:outline-none"
                          />

                          <span className="hidden shrink-0 text-[11px] text-fg-muted sm:inline">
                            {item.sourceLabel} · {item.content.replace(/\s+/g, "").length} 字
                          </span>

                          <button
                            type="button"
                            onClick={() =>
                              setDrafts((prev) => prev.filter((d) => d.key !== item.key))
                            }
                            aria-label={`移除 ${item.title}`}
                            className="rounded p-1 text-fg-muted hover:bg-hover hover:text-danger"
                          >
                            <TrashIcon size={12} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </>
          )}
        </div>

        {/* 底部操作栏 */}
        {!result ? (
          <div className="flex shrink-0 items-center justify-between border-t border-border-subtle bg-list/70 px-5 py-3">
            <span className="text-xs text-fg-muted">
              {drafts.length === 0
                ? "请先选择文件或粘贴文本"
                : `准备导入 ${selectedCount} 条笔记`}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={importMutation.isPending}
                onClick={onClose}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover hover:text-fg disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="button"
                disabled={selectedCount === 0 || importMutation.isPending}
                onClick={() => void handleImportSubmit()}
                className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {importMutation.isPending ? (
                  <>
                    <SpinnerIcon size={13} />
                    <span>正在导入…</span>
                  </>
                ) : (
                  <span>开始导入 ({selectedCount})</span>
                )}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
