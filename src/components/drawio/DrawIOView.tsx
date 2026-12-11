// DrawIO 主视图（design §3.2/§3.3）：列表态 ↔ 编辑态 ↔ 资源缺失引导态状态机：
// - 列表态：顶栏（标题 + 导入 .drawio + 新建空白图）+ 网格卡片（DrawioGridCard，
//   右键重命名 / 删除走 ConfirmDialog）+ 加载态 / 空态；
// - 编辑态：顶栏（返回 + 文档名 + 保存状态）+ DrawioEditor（iframe postMessage）；
//   资源缺失（public/drawio 未安装）时显示引导态，列表与文件管理不受影响；
// - 保存链路：编辑器内 800ms 防抖 → saveDoc（drawio_save 整文件覆写）；
//   返回列表 / 切 section 静默 flush（实例级 flushHandleRef + 卸载 flush +
//   退出保存注册表三层兜底），无弹窗；
// - 导入 .drawio：前端 XML 良构预校验（与后端保存侧同语义）→ 新建（后端
//   按标题派生文件名 + -2 去重）→ 打开编辑器；失败走 notice 通道不落盘。

import { useCallback, useEffect, useRef, useState } from "react";
import { useDrawioDoc, useDrawios } from "../../hooks/useDrawios";
import {
  drawioTitleFromFileName,
  DRAWIO_EMBED_URL,
  isWellFormedXml,
} from "../../lib/drawioEmbed";
import type { DrawioListItem, NoteStatus } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import {
  ArrowLeftIcon,
  DrawioIcon,
  PanelLeftIcon,
  PlusIcon,
  SpinnerIcon,
  UploadIcon,
} from "../Icons";
import { DrawioEditor } from "./DrawioEditor";
import { DrawioGridCard } from "./DrawioGridCard";

type ResourceState = "checking" | "ready" | "missing";

/** 资源探测目标（相对路径，dev/prod 同源可行） */
const DRAWIO_INDEX_PATH = DRAWIO_EMBED_URL.slice(0, DRAWIO_EMBED_URL.indexOf("?"));

/** 网格列（舒适密度，对齐 NoteGridView） */
const GRID_CLASS = "grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4";

interface DrawIOViewProps {
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  /** 瞬态提示通道（导入失败 / 改名失败 / 文件缺失，App 层右下角 notice） */
  onNotice: (message: string) => void;
  /**
   * 统一网格「打开指定图表」的一次性焦点（App 层 state）：非空时打开该文件
   * 并回调 onFocusFileConsumed 清掉，避免后续进入视图重复打开。
   */
  focusFile?: string | null;
  onFocusFileConsumed?: () => void;
}

export function DrawIOView({
  isFocusMode,
  onToggleFocusMode,
  onNotice,
  focusFile = null,
  onFocusFileConsumed,
}: DrawIOViewProps): JSX.Element {
  const dw = useDrawios();
  const [openFile, setOpenFile] = useState<string | null>(null);

  // 统一网格焦点：一次性打开后即回调清空（openFile 之后的开启仍走内部状态）
  useEffect(() => {
    if (focusFile === null) {
      return;
    }
    setOpenFile(focusFile);
    onFocusFileConsumed?.();
  }, [focusFile, onFocusFileConsumed]);

  // -------------------------------------------------------------------------
  // 资源探测：进视图即探测一次（GET 相对路径 index.html），编辑器按需加载
  // -------------------------------------------------------------------------
  const [resourceState, setResourceState] = useState<ResourceState>("checking");
  const probeResources = useCallback(() => {
    setResourceState("checking");
    let active = true;
    // 注意：vite dev 对缺失的 *.html 会 SPA fallback 回应用自身 index.html（HTTP 200），
    // 单看 response.ok 会把「资源未安装」误报为 ready——必须校验响应体内的 drawio 标记
    fetch(DRAWIO_INDEX_PATH, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const html = await response.text();
        if (active) setResourceState(html.includes("draw.io") ? "ready" : "missing");
      })
      .catch(() => {
        if (active) setResourceState("missing");
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => probeResources(), [probeResources]);

  // -------------------------------------------------------------------------
  // 打开文档：装载查询（staleTime Infinity），exists=false 回列表并提示
  // -------------------------------------------------------------------------
  const docQuery = useDrawioDoc(openFile);
  const loadedDoc =
    openFile !== null && docQuery.data?.fileName === openFile ? docQuery.data : null;
  useEffect(() => {
    // exists=false 只按标记判断（不依赖 fileName 回显形态），避免死等加载态
    if (openFile !== null && docQuery.data !== undefined && docQuery.data.exists === false) {
      onNotice(`图表文件不存在或已被移动：「${drawioTitleFromFileName(openFile)}」`);
      setOpenFile(null);
    }
  }, [openFile, docQuery.data, onNotice]);

  // -------------------------------------------------------------------------
  // 新建 / 导入 / 改名 / 删除
  // -------------------------------------------------------------------------
  const [isCreating, setIsCreating] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [pendingDelete, setPendingDelete] = useState<DrawioListItem | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const handleCreate = useCallback(() => {
    if (isCreating) return;
    setIsCreating(true);
    // content 空串：服务端落最小空白 mxfile（后端契约）
    void dw
      .createDoc(`图表 ${dw.docs.length + 1}`, "")
      .then((fileName) => setOpenFile(fileName))
      .catch(() => onNotice("新建图表失败，请重试"))
      .finally(() => setIsCreating(false));
  }, [dw, isCreating, onNotice]);

  const handleImportFile = useCallback(
    (file: File) => {
      if (isImporting) return;
      setIsImporting(true);
      void (async () => {
        const text = await file.text();
        // 良构预校验（与后端保存侧同语义）：失败明确报错，不落盘
        if (!isWellFormedXml(text)) {
          onNotice(`导入失败：「${file.name}」不是有效的 drawio XML 文件`);
          return;
        }
        const title = drawioTitleFromFileName(file.name);
        const fileName = await dw.createDoc(title !== "" ? title : "导入图表", text);
        setOpenFile(fileName);
      })()
        .catch(() => {
          onNotice(`导入失败：「${file.name}」读取或保存出错`);
        })
        .finally(() => {
          setIsImporting(false);
        });
    },
    [dw, isImporting, onNotice],
  );

  const handleRename = useCallback(
    (file: string, newTitle: string) => {
      void dw.renameDoc(file, newTitle).catch(() => {
        // 重名 -2 由后端静默处理；仅失败时提示
        onNotice("重命名图表失败");
      });
    },
    [dw, onNotice],
  );

  /** 卡片上的标签 / 状态编辑（伴随元数据合并写，未传字段沿用既有值） */
  const handleUpdateMeta = useCallback(
    (file: string, patch: { tags?: string[]; status?: NoteStatus }) => {
      void dw.saveDocMeta(file, patch).catch(() => {
        onNotice("保存图表信息失败");
      });
    },
    [dw, onNotice],
  );

  /** 编辑保存后的缩略图回写（仅 thumb，标签/状态沿用；失败静默——预览下次保存再更新） */
  const handleEditorThumb = useCallback(
    (dataUrl: string) => {
      if (openFile === null) return;
      void dw.saveDocMeta(openFile, { thumb: dataUrl }).catch(() => {});
    },
    [dw.saveDocMeta, openFile],
  );

  const handleConfirmDelete = useCallback(() => {
    const target = pendingDelete;
    if (target === null) return;
    setIsDeleting(true);
    void dw
      .deleteDoc(target.fileName)
      .then((deleted) => {
        setPendingDelete(null);
        if (!deleted) {
          onNotice(`图表不存在，可能已被删除：「${drawioTitleFromFileName(target.fileName)}」`);
        }
      })
      .catch(() => {
        // 删除失败：保留弹窗，用户可重试或取消
      })
      .finally(() => setIsDeleting(false));
  }, [dw, onNotice, pendingDelete]);

  // -------------------------------------------------------------------------
  // 编辑态保存（DrawioEditor 防抖 → 此处落盘）
  // -------------------------------------------------------------------------
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const editorFlushRef = useRef<(() => Promise<void>) | null>(null);

  const saveXml = useCallback(
    async (xml: string) => {
      if (openFile === null) return;
      setIsSaving(true);
      try {
        await dw.saveDoc(openFile, xml);
        setSaveError(null);
      } catch (err) {
        // 抛出让编辑器保持旧基线，后续 autosave / flush 重试
        setSaveError(err instanceof Error ? err.message : "保存图表失败");
        throw err;
      } finally {
        setIsSaving(false);
      }
    },
    [dw.saveDoc, openFile],
  );

  const handleEditorBack = useCallback(() => {
    void (editorFlushRef.current !== null
      ? editorFlushRef.current()
      : Promise.resolve()
    )
      .catch(() => {})
      .then(() => setOpenFile(null));
  }, []);

  // -------------------------------------------------------------------------
  // 渲染
  // -------------------------------------------------------------------------
  const displayTitle = openFile !== null ? drawioTitleFromFileName(openFile) : "";

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      <header className="z-20 flex h-12 shrink-0 items-center gap-2.5 border-b border-border-subtle bg-canvas px-4">
        <button
          type="button"
          onClick={onToggleFocusMode}
          title={isFocusMode ? "展开侧栏" : "收起侧栏"}
          aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}
          className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <PanelLeftIcon size={16} />
        </button>
        {openFile !== null ? (
          <button
            type="button"
            onClick={handleEditorBack}
            title="返回图表列表"
            aria-label="返回图表列表"
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <ArrowLeftIcon size={15} />
          </button>
        ) : null}
        <DrawioIcon size={16} className="shrink-0 text-accent" />
        <h1 className="min-w-0 truncate text-sm font-semibold text-fg" title={openFile !== null ? displayTitle : "DrawIO"}>
          {openFile !== null ? displayTitle : "DrawIO"}
        </h1>
        {openFile !== null ? (
          <>
            {isSaving ? <span className="shrink-0 text-[11px] text-fg-muted">保存中…</span> : null}
            {saveError !== null ? (
              <span className="truncate text-[11px] text-danger" title={saveError} role="alert">
                保存失败
              </span>
            ) : null}
          </>
        ) : (
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => importInputRef.current?.click()}
              disabled={isImporting}
              title="导入 .drawio 文件（导入即新建一张图表）"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-elevated px-2.5 py-1.5 text-xs font-medium text-fg transition-colors hover:bg-hover disabled:opacity-50"
            >
              {isImporting ? <SpinnerIcon size={13} /> : <UploadIcon size={13} />}
              <span>导入</span>
            </button>
            <button
              type="button"
              onClick={handleCreate}
              disabled={isCreating}
              title="新建空白图表"
              className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1.5 text-xs font-medium text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {isCreating ? <SpinnerIcon size={13} /> : <PlusIcon size={13} />}
              <span>新建</span>
            </button>
          </div>
        )}
      </header>

      {/* 隐藏的 .drawio 导入入口（ImportNotesDialog 先例：input[type=file] 前端直读） */}
      <input
        ref={importInputRef}
        type="file"
        accept=".drawio"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file !== undefined) {
            handleImportFile(file);
          }
        }}
      />

      {openFile === null ? (
        // --------------------------------------------------------------- 列表态
        <div className="scrollable flex-1 overflow-y-auto p-6" style={{ scrollbarGutter: "stable" }}>
          {dw.isListLoading ? (
            <div role="status" aria-label="正在加载图表" className={GRID_CLASS}>
              {[0, 1, 2, 3].map((idx) => (
                <div
                  key={idx}
                  aria-hidden="true"
                  className="flex h-44 flex-col gap-3 rounded-lg border border-border-subtle bg-list p-4"
                >
                  <span className="skeleton-shimmer h-4 w-2/3 rounded" />
                  <span className="skeleton-shimmer h-3 w-full rounded" />
                  <span className="skeleton-shimmer h-3 w-5/6 rounded" />
                  <span className="skeleton-shimmer h-3 w-1/2 rounded" />
                </div>
              ))}
            </div>
          ) : dw.listError !== null ? (
            <div className="mx-auto max-w-lg rounded-lg border border-danger/30 bg-danger-soft p-4 text-sm text-danger">
              加载图表列表失败：
              {dw.listError instanceof Error ? dw.listError.message : "未知错误"}
            </div>
          ) : dw.docs.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <div className="-mt-24 text-center">
                <p className="text-sm text-fg-secondary">还没有图表</p>
                <div className="mt-4 flex justify-center gap-2">
                  <button
                    type="button"
                    onClick={handleCreate}
                    disabled={isCreating}
                    className="rounded-md bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-50"
                  >
                    新建第一张图表
                  </button>
                  <button
                    type="button"
                    onClick={() => importInputRef.current?.click()}
                    disabled={isImporting}
                    className="rounded-md border border-border bg-elevated px-3.5 py-1.5 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
                  >
                    导入 .drawio
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className={GRID_CLASS}>
              {dw.docs.map((doc) => (
                <DrawioGridCard
                  key={doc.fileName}
                  doc={doc}
                  onOpen={(fileName) => setOpenFile(fileName)}
                  onRename={handleRename}
                  onUpdateMeta={(patch) => handleUpdateMeta(doc.fileName, patch)}
                  onDelete={setPendingDelete}
                />
              ))}
            </div>
          )}
        </div>
      ) : (
        // --------------------------------------------------------------- 编辑态
        <div className="relative flex min-h-0 min-w-0 flex-1">
          {resourceState === "checking" ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted">
              <SpinnerIcon size={15} />
              正在检测离线资源…
            </div>
          ) : resourceState === "missing" ? (
            // ------------------------------------------------ 资源缺失引导态
            <div className="flex flex-1 items-center justify-center">
              <div className="-mt-24 max-w-md text-center">
                <DrawioIcon size={40} className="mx-auto text-fg-muted/70" />
                <p className="mt-4 text-sm font-medium text-fg">drawio 离线资源未安装</p>
                <p className="mt-2 text-xs leading-relaxed text-fg-secondary">
                  在仓库根目录运行{" "}
                  <code className="rounded bg-subtle px-1.5 py-0.5 font-mono">npm run setup:drawio</code>
                  {" "}下载官方离线资源（public/drawio），完成后重启应用。
                  列表与文件管理不受影响，已创建的图表稍后即可编辑。
                </p>
                <div className="mt-4 flex justify-center">
                  <button
                    type="button"
                    onClick={probeResources}
                    className="rounded-md border border-border bg-elevated px-3.5 py-1.5 text-xs font-medium text-fg hover:bg-hover"
                  >
                    重新检测
                  </button>
                </div>
              </div>
            </div>
          ) : loadedDoc === null || loadedDoc.exists === false ? (
            <div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted">
              <SpinnerIcon size={15} />
              加载图表…
            </div>
          ) : (
            <DrawioEditor
              key={loadedDoc.fileName}
              fileName={loadedDoc.fileName}
              initialXml={loadedDoc.content}
              onSave={saveXml}
              onThumb={handleEditorThumb}
              onExit={() => setOpenFile(null)}
              flushHandleRef={editorFlushRef}
            />
          )}
        </div>
      )}

      {/* 删除图表确认（照手绘确认文案惯例） */}
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={`删除图表「${pendingDelete !== null ? drawioTitleFromFileName(pendingDelete.fileName) : ""}」？`}
        description="该文档文件将从 drawio 目录移除，此操作不可撤销。"
        isLoading={isDeleting}
        onClose={() => setPendingDelete(null)}
        actions={[
          {
            label: "取消",
            variant: "ghost",
            onClick: () => setPendingDelete(null),
          },
          {
            label: "删除图表",
            variant: "danger",
            onClick: () => handleConfirmDelete(),
          },
        ]}
      />
    </section>
  );
}
