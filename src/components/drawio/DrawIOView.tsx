// DrawIO 编辑视图（手绘 SketchView 同款模式）：仅编辑态。列表态由统一网格
// NoteGridView 的 DrawIO 页签承担（搜索/状态/标签/排序/批量操作全套工具栏，
// 新建与导入入口也在网格头部）。
// - 打开：App 层 openDrawio 动作（文档标签）→ 本视图按 fileName 装载查询；
//   exists=false → notice + onBackToList 回网格；
// - 保存链路：编辑器内 800ms 防抖 → saveDoc（drawio_save 整文件覆写）；
//   返回列表 / 切 section / 关标签静默 flush（实例级 flushHandleRef + 卸载 flush
//   兜底），无弹窗；
// - 资源缺失（public/drawio 未安装）时显示引导态，网格列表与文件管理不受影响。

import { useCallback, useEffect, useRef, useState } from "react";
import { useDrawioDoc, useDrawios } from "../../hooks/useDrawios";
import { drawioTitleFromFileName, DRAWIO_EMBED_URL } from "../../lib/drawioEmbed";
import {
  ArrowLeftIcon,
  DrawioIcon,
  PanelLeftIcon,
  SpinnerIcon,
} from "../Icons";
import { DrawioEditor } from "./DrawioEditor";

type ResourceState = "checking" | "ready" | "missing";

/** 资源探测目标（相对路径，dev/prod 同源可行） */
const DRAWIO_INDEX_PATH = DRAWIO_EMBED_URL.slice(0, DRAWIO_EMBED_URL.indexOf("?"));

interface DrawIOViewProps {
  /** 当前编辑的图表文件名（App 层文档标签状态，列表态由统一网格承担） */
  fileName: string;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  /** 瞬态提示通道（文件缺失等，App 层右下角 notice） */
  onNotice: (message: string) => void;
  /** 返回统一网格 DrawIO 页签（镜像 SketchView onBackToList） */
  onBackToList: () => void;
}

export function DrawIOView({
  fileName,
  isFocusMode,
  onToggleFocusMode,
  onNotice,
  onBackToList,
}: DrawIOViewProps): JSX.Element {
  const dw = useDrawios();

  // -------------------------------------------------------------------------
  // 资源探测：进视图即探测一次（GET 相对路径 index.html），编辑器按需加载
  // -------------------------------------------------------------------------
  const [resourceState, setResourceState] = useState<ResourceState>("checking");
  const probeResources = useCallback(() => {
    setResourceState("checking");
    let active = true;
    // 注意：vite dev 对缺失的 *.html 会 SPA fallback 回应自身 index.html（HTTP 200），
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
  // 装载查询（staleTime Infinity）：exists=false 回网格并提示
  // -------------------------------------------------------------------------
  const docQuery = useDrawioDoc(fileName);
  const loadedDoc = docQuery.data?.fileName === fileName ? docQuery.data : null;
  useEffect(() => {
    // exists=false 只按标记判断（不依赖 fileName 回显形态），避免死等加载态
    if (docQuery.data !== undefined && docQuery.data.exists === false) {
      onNotice(`图表文件不存在或已被移动：「${drawioTitleFromFileName(fileName)}」`);
      onBackToList();
    }
  }, [docQuery.data, fileName, onNotice, onBackToList]);

  // -------------------------------------------------------------------------
  // 编辑保存（DrawioEditor 防抖 → 此处落盘）
  // -------------------------------------------------------------------------
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const editorFlushRef = useRef<(() => Promise<void>) | null>(null);

  const saveXml = useCallback(
    async (xml: string) => {
      setIsSaving(true);
      try {
        await dw.saveDoc(fileName, xml);
        setSaveError(null);
      } catch (err) {
        // 抛出让编辑器保持旧基线，后续 autosave / flush 重试
        setSaveError(err instanceof Error ? err.message : "保存图表失败");
        throw err;
      } finally {
        setIsSaving(false);
      }
    },
    [dw.saveDoc, fileName],
  );

  /** 编辑保存后的缩略图回写（仅 thumb，标签/状态沿用；失败静默——预览下次保存再更新） */
  const handleEditorThumb = useCallback(
    (dataUrl: string) => {
      void dw.saveDocMeta(fileName, { thumb: dataUrl }).catch(() => {});
    },
    [dw.saveDocMeta, fileName],
  );

  const handleBack = useCallback(() => {
    void (editorFlushRef.current !== null
      ? editorFlushRef.current()
      : Promise.resolve()
    )
      .catch(() => {})
      .then(() => onBackToList());
  }, [onBackToList]);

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
        <button
          type="button"
          onClick={handleBack}
          title="返回图表列表"
          aria-label="返回图表列表"
          className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <ArrowLeftIcon size={15} />
        </button>
        <DrawioIcon size={16} className="shrink-0 text-accent" />
        <h1 className="min-w-0 truncate text-sm font-semibold text-fg" title={drawioTitleFromFileName(fileName)}>
          {drawioTitleFromFileName(fileName)}
        </h1>
        {isSaving ? <span className="shrink-0 text-[11px] text-fg-muted">保存中…</span> : null}
        {saveError !== null ? (
          <span className="truncate text-[11px] text-danger" title={saveError} role="alert">
            保存失败
          </span>
        ) : null}
      </header>

      <div className="relative flex min-h-0 min-w-0 flex-1">
        {resourceState === "checking" ? (
          <div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted">
            <SpinnerIcon size={15} />
            正在检测离线资源…
          </div>
        ) : resourceState === "missing" ? (
          // -------------------------------------------------- 资源缺失引导态
          <div className="flex flex-1 items-center justify-center">
            <div className="-mt-24 max-w-md text-center">
              <DrawioIcon size={40} className="mx-auto text-fg-muted/70" />
              <p className="mt-4 text-sm font-medium text-fg">drawio 离线资源未安装</p>
              <p className="mt-2 text-xs leading-relaxed text-fg-secondary">
                在仓库根目录运行{" "}
                <code className="rounded bg-subtle px-1.5 py-0.5 font-mono">npm run setup:drawio</code>
                {" "}下载官方离线资源（public/drawio），完成后重启应用。
                网格列表与文件管理不受影响，已创建的图表稍后即可编辑。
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
            onExit={handleBack}
            flushHandleRef={editorFlushRef}
          />
        )}
      </div>
    </section>
  );
}
