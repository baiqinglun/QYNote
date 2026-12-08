// 手绘单文档编辑视图（PRD D7，2026-12-02 验收改定：无视图内文档列表——
// 主网格手绘卡片即列表，点卡片以页签打开本视图；骨架对齐 CanvasView 的文档 chrome）：
// - 顶栏（h-12，对齐 CanvasToolbar 形态）：折叠导航栏 + 返回列表 + 标题 + 保存状态
//   （重命名 / 删除不设视图内入口，走网格卡片右键菜单，与画布一致）；
// - 元数据栏（对齐 CanvasView）：状态切换 + 公用标签编辑器；
// - 编辑区：官方 @excalidraw/excalidraw 懒加载（React.lazy + Suspense），
//   initialData 由装载完成的原始 JSON 解析（解析失败传 null 空场景，不阻断）；
//   上次视口（滚动 + 缩放，localStorage 本地持久化、不进同步文件）并入首帧
//   initialData，杜绝重开 / 切页签回来时的视口跳变与「空画布→内容弹入」二段渲染；
// - onChange 只挑持久字段（appState 仅 viewBackgroundColor），经 useSketches
//   防抖 800ms 组装 §3 JSON 保存；视口快照旁路进 ref 按同一节奏写 localStorage
//   （不参与场景保存基线，不污染 updateScene 数据流）；返回 / 卸载 / 改名前 flush。

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
// 0.18 的 ESM 产物不会自动注入样式，必须显式引入包样式表（exports "./index.css"，
// dev→dist/dev、prod→dist/prod），否则编辑器 UI（工具条/形状面板/岛屿）塌成无样式 HTML。
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawInitialDataState, ExcalidrawImperativeAPI, NormalizedZoomValue } from "@excalidraw/excalidraw/types";
import { useSketches, parseSketchScene, composeSketchJson, SKETCHES_QUERY_KEY } from "../hooks";
import { loadSketchViewport, saveSketchViewport, type SketchViewport } from "../lib/sketchViewportStorage";
import { parseExcalidrawImport, titleFromExcalidrawFileName } from "../lib/excalidrawImport";
import { api } from "../lib/api";
import type { ThemeMode } from "../hooks/useTheme";
import { STATUS_LABELS } from "../lib/constants";
import {
  ArchiveIcon,
  ArrowLeftIcon,
  DraftIcon,
  PanelLeftIcon,
  SketchIcon,
  SpinnerIcon,
  UploadIcon,
} from "./Icons";
import { TagInput } from "./TagInput";
import type { LibraryItem } from "./ExcalidrawLibraryPanel";
const ExcalidrawLibraryPanel = lazy(async () => {
  const mod = await import("./ExcalidrawLibraryPanel");
  return { default: mod.ExcalidrawLibraryPanel };
});

/**
 * 编辑器体积大，仅在进入手绘视图时按需加载（图标/字体资产已本地化，见任务 design.md §4）。
 * 0.18 类型入口仅提供命名导出 Excalidraw，此处显式映射 default 供 React.lazy 使用。
 */
const Excalidraw = lazy(async () => {
  const mod = await import("@excalidraw/excalidraw");
  return { default: mod.Excalidraw };
});

/** 视口落盘防抖：与场景防抖保存（useSketches SAVE_DEBOUNCE_MS）同一节奏，不逐帧写 */
const VIEWPORT_SAVE_DEBOUNCE_MS = 800;

interface SketchViewProps {
  fileName: string;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  /** 返回手绘网格列表（flush 未保存内容后再返回，对齐 CanvasView onBackToList） */
  onBackToList: () => void;
  /** 应用主题（深浅色），透传给 Excalidraw 编辑器 */
  theme: ThemeMode;
  /**
   * 实例级删除通道（App 层 ref，镜像 NoteEditor saveHandleRef 模式）：
   * 挂载后注册 sk.deleteDoc，供 App 在删除目标是当前打开文档时调用——
   * 先丢弃 pending 防抖与 doc 缓存再删文件，防止卸载 flush 复活已删文档。
   */
  deleteHandleRef: MutableRefObject<((file: string) => Promise<boolean>) | null>;
  flushHandleRef: MutableRefObject<(() => Promise<void>) | null>;
  /** 打开另一张手绘（导入 .excalidraw 新建后跳转，走既有 openSketch 页签链路） */
  onOpenFile: (fileName: string) => void;
  /** 瞬态提示通道（导入失败等，App 层右下角 notice） */
  onNotice: (message: string) => void;
}

export function SketchView({
  fileName,
  isFocusMode,
  onToggleFocusMode,
  onBackToList,
  theme,
  deleteHandleRef,
  flushHandleRef,
  onOpenFile,
  onNotice,
}: SketchViewProps): JSX.Element {
  const sk = useSketches(fileName);
  const queryClient = useQueryClient();
  useEffect(() => {
    flushHandleRef.current = sk.flush;
    return () => { flushHandleRef.current = null; };
  }, [flushHandleRef, sk.flush]);

  const [tagDraft, setTagDraft] = useState("");
  const [libraryOpen, setLibraryOpen] = useState(false);
  const editorRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);

  const insertLibraryItem = async (item: LibraryItem, clientX: number, clientY: number) => {
    const bounds = canvasRef.current?.getBoundingClientRect();
    const editor = editorRef.current;
    if (!bounds || !editor || clientX < bounds.left || clientX > bounds.right || clientY < bounds.top || clientY > bounds.bottom) return;
    try {
      const { restoreElements, viewportCoordsToSceneCoords } = await import("@excalidraw/excalidraw");
      const original = restoreElements(item.elements, null, { repairBindings: true });
      if (!original.length) return;
      const newId = () => typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `library_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
      const ids = new Map(original.map((element) => [element.id, newId()]));
      const groupIds = new Map<string, string>();
      for (const element of original) for (const id of element.groupIds) if (!groupIds.has(id)) groupIds.set(id, newId());
      const x1 = Math.min(...original.map((e) => Math.min(e.x, e.x + e.width)));
      const x2 = Math.max(...original.map((e) => Math.max(e.x, e.x + e.width)));
      const y1 = Math.min(...original.map((e) => Math.min(e.y, e.y + e.height)));
      const y2 = Math.max(...original.map((e) => Math.max(e.y, e.y + e.height)));
      const point = viewportCoordsToSceneCoords({ clientX, clientY }, editor.getAppState());
      // Preserve references between elements, but give every pasted element and group fresh IDs.
      const cloned = JSON.parse(JSON.stringify(original), (key: string, value: unknown) => {
        if (typeof value === "string" && (key === "elementId" || key === "containerId" || key === "frameId" || key === "id")) return ids.get(value) ?? value;
        if (key === "groupIds" && Array.isArray(value)) return value.map((id: string) => groupIds.get(id) ?? id);
        return value;
      }) as typeof original;
      const elements = cloned.map((element) => ({ ...element, x: element.x + point.x - (x1 + x2) / 2, y: element.y + point.y - (y1 + y2) / 2, seed: Math.floor(Math.random() * 2 ** 31), versionNonce: Math.floor(Math.random() * 2 ** 31) }));
      const all = [...editor.getSceneElements(), ...elements];
      editor.addFiles(Object.values(item.files));
      editor.updateScene({ elements: all });
      const state = editor.getAppState();
      sk.updateScene({ elements: all, viewBackgroundColor: state.viewBackgroundColor, files: { ...editor.getFiles(), ...item.files } });
    } catch (error) {
      console.error("Failed to insert sketch library item", error);
    }
  };

  // ---------------------------------------------------------------------------
  // 视口快照（localStorage，键按 fileName 区分）：onChange 高频触发，只进 ref
  // 不进状态（避免逐帧重渲染）；与场景防抖同节奏落盘，卸载 / pagehide 兜底立即写。
  // 不经 updateScene / composeSketchJson，与场景保存基线完全解耦。
  // ---------------------------------------------------------------------------
  const viewportRef = useRef<SketchViewport | null>(null);
  /** 采集到该快照的文档（兜底落盘按键名写入，防切文档后写错键） */
  const viewportFileRef = useRef<string | null>(null);
  const viewportTimerRef = useRef<number | null>(null);

  const scheduleViewportWrite = useCallback(() => {
    if (viewportTimerRef.current !== null) {
      window.clearTimeout(viewportTimerRef.current);
    }
    // 文件名在调度时捕获：切文档后旧编辑器的在途定时器不会把快照写到新键下
    const file = viewportFileRef.current;
    viewportTimerRef.current = window.setTimeout(() => {
      viewportTimerRef.current = null;
      if (file !== null && viewportRef.current !== null) {
        try {
          saveSketchViewport(window.localStorage, file, viewportRef.current);
        } catch {
          // 存储不可用时跳过（load 侧同样容错）。
        }
      }
    }, VIEWPORT_SAVE_DEBOUNCE_MS);
  }, []);

  // 兜底落盘：卸载（返回列表 / 切区段 / 关文档）与 pagehide 时立即写入最后一次
  // 快照，避免防抖窗口内的滚动位置丢失。场景内容的 flush 在 useSketches 内做。
  useEffect(() => {
    const flushViewport = () => {
      if (viewportTimerRef.current !== null) {
        window.clearTimeout(viewportTimerRef.current);
        viewportTimerRef.current = null;
      }
      const file = viewportFileRef.current;
      const viewport = viewportRef.current;
      if (file !== null && viewport !== null) {
        try {
          saveSketchViewport(window.localStorage, file, viewport);
        } catch {
          // 存储不可用时跳过。
        }
      }
    };
    window.addEventListener("pagehide", flushViewport);
    return () => {
      window.removeEventListener("pagehide", flushViewport);
      flushViewport();
    };
  }, []);

  /**
   * 编辑器 initialData：装载完成后从原始 JSON 抽取场景（elements / 画布背景 / files），
   * 并把上次视口（scrollX / scrollY / zoom）并入 appState——restore 在装载首帧生效，
   * 不做挂载后二次定位（那会跳一下）；无记录走 Excalidraw 默认视口。
   * Excalidraw 内部对 initialData 再走 restore 校验修复，此处只做安全解析；
   * 内容缺失或 JSON 损坏时传 null，按空场景打开（不阻断，见任务 design.md §6）。
   */
  const initialData = useMemo<ExcalidrawInitialDataState | null>(() => {
    const raw = sk.loadedContent;
    if (raw === null) {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null) {
        return null;
      }
    } catch {
      return null;
    }
    const scene = parseSketchScene(raw);
    let viewport: SketchViewport | null = null;
    if (sk.activeFile !== null) {
      try {
        viewport = loadSketchViewport(window.localStorage, sk.activeFile);
      } catch {
        // 存储不可用时走默认视口。
      }
    }
    return {
      elements: scene.elements,
      appState: {
        viewBackgroundColor: scene.viewBackgroundColor,
        // zoom.value 在类型上是 Excalidraw 自归一的 NormalizedZoomValue 品牌数；
        // 快照本就取自 Excalidraw 产出的 zoom.value，restore 装载时再校验，此处显式放行
        ...(viewport !== null
          ? {
              scrollX: viewport.scrollX,
              scrollY: viewport.scrollY,
              zoom: { value: viewport.zoom as NormalizedZoomValue },
            }
          : {}),
      },
      files: scene.files,
    };
  }, [sk.loadedContent, sk.activeFile]);

  // 删除通道上提给 App：删除当前打开文档时走实例级 sk.deleteDoc
  // （先丢弃未保存防抖与 doc 缓存再删文件），卸载即注销
  useEffect(() => {
    deleteHandleRef.current = (file: string) => sk.deleteDoc(file);
    return () => {
      deleteHandleRef.current = null;
    };
  }, [deleteHandleRef, sk.deleteDoc]);

  // 标题：装载完成后为文件 title 键；装载期间回退文件名。无视图内改名入口，
  // 重命名走网格卡片右键菜单，成功后由 App 迁移页签 id
  const displayTitle = sk.title.trim() !== "" ? sk.title : fileName;

  const handleBack = () => {
    void sk.flush().then(onBackToList).catch(() => {});
  };

  // ---------------------------------------------------------------------------
  // 导入 .excalidraw（PRD R1：导入即新建，不覆盖当前画布）：
  // 前端结构预检（JSON + elements 数组）→ composeSketchJson 组项目格式 →
  // sketches_save（fileName 空 = 按标题派生 + -2 去重）→ 失效列表 → 打开新画布。
  // 校验失败走 notice 且不落盘，绝不产生半成品文件。
  // ---------------------------------------------------------------------------
  const [isImporting, setIsImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const handleImportFile = useCallback(
    (file: File) => {
      if (isImporting) return;
      setIsImporting(true);
      void (async () => {
        const text = await file.text();
        const result = parseExcalidrawImport(text);
        if (!result.ok) {
          onNotice(`导入失败：「${file.name}」${result.message}`);
          return;
        }
        const title = titleFromExcalidrawFileName(file.name);
        const content = composeSketchJson(result.scene, title, [], "draft");
        const created = await api.sketchesSave({
          fileName: "",
          title,
          content,
          tags: [],
          status: "draft",
        });
        await queryClient.invalidateQueries({ queryKey: SKETCHES_QUERY_KEY, exact: true });
        onOpenFile(created.fileName);
      })()
        .catch(() => {
          onNotice(`导入失败：「${file.name}」读取或保存出错`);
        })
        .finally(() => {
          setIsImporting(false);
        });
    },
    [isImporting, onNotice, onOpenFile, queryClient],
  );

  return (
    <section className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-canvas">
      {/* 顶栏（对齐 CanvasToolbar 形态）：折叠导航栏 + 返回 + 标题 + 保存状态 */}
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
          title="返回手绘列表"
          aria-label="返回手绘列表"
          className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
        >
          <ArrowLeftIcon size={15} />
        </button>
        <SketchIcon size={16} className="shrink-0 text-accent" />
        <h1
          className="min-w-0 truncate text-sm font-semibold text-fg"
          title={displayTitle}
        >
          {displayTitle}
        </h1>
        <button
          type="button"
          onClick={() => importInputRef.current?.click()}
          disabled={isImporting}
          title="导入 .excalidraw 场景文件（导入即新建一张手绘）"
          className="ml-auto inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs hover:bg-hover disabled:opacity-50"
        >
          {isImporting ? <SpinnerIcon size={12} /> : <UploadIcon size={12} />}
          <span>导入</span>
        </button>
        <button type="button" onClick={() => setLibraryOpen(!libraryOpen)} aria-pressed={libraryOpen} className="rounded border border-border px-2 py-1 text-xs hover:bg-hover">素材库</button>
        {sk.isSaving ? (
          <span className="shrink-0 text-[11px] text-fg-muted">保存中…</span>
        ) : null}
        {sk.saveError ? (
          <span
            className="truncate text-[11px] text-danger"
            title={sk.saveError}
            role="alert"
          >
            保存失败
          </span>
        ) : null}
        {/* 隐藏的 .excalidraw 导入入口（ImportNotesDialog 先例：input[type=file] 前端直读） */}
        <input
          ref={importInputRef}
          type="file"
          accept=".excalidraw"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file !== undefined) {
              handleImportFile(file);
            }
          }}
        />
      </header>

      {/* 元数据栏（对齐 CanvasView）：状态切换 + 公用标签编辑器 */}
      <div className="select-text flex flex-wrap items-center gap-3 border-b border-border-subtle bg-list/40 px-4 py-1.5">
        <button
          type="button"
          onClick={() =>
            sk.updateStatus(sk.status === "archived" ? "draft" : "archived")
          }
          title={sk.status === "archived" ? "已归档，点击转为草稿" : "草稿，点击设为已归档"}
          aria-label={sk.status === "archived" ? "转为草稿" : "设为已归档"}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium transition-colors ${
            sk.status === "archived"
              ? "border-border bg-subtle text-fg-secondary hover:bg-hover hover:text-fg"
              : "border-border-subtle bg-elevated text-fg-muted hover:border-accent/40 hover:text-accent"
          }`}
        >
          {sk.status === "archived" ? <ArchiveIcon size={12} /> : <DraftIcon size={12} />}
          <span>{STATUS_LABELS[sk.status]}</span>
        </button>
        <div className="min-w-[200px] flex-1">
          <TagInput
            tags={sk.tags}
            onTagsChange={sk.updateTags}
            draft={tagDraft}
            onDraftChange={setTagDraft}
          />
        </div>
      </div>

      {/* 编辑区：全宽 Excalidraw（文档列表在主网格，见 PRD D7） */}
      {sk.isDocLoading ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-fg-muted">
          <SpinnerIcon size={15} />
          加载文档…
        </div>
      ) : (
        <div className="relative flex min-h-0 min-w-0 flex-1">
          <div ref={canvasRef} className="relative min-h-0 min-w-0 flex-1">
          {sk.activeFile === null ? (
            <div className="flex h-full items-center justify-center text-sm text-fg-muted">
              未打开手绘
            </div>
          ) : (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-2 text-sm text-fg-muted">
                  <SpinnerIcon size={15} />
                  加载手绘编辑器…
                </div>
              }
            >
              <Excalidraw
                key={sk.activeFile}
                excalidrawAPI={(api) => { editorRef.current = api; }}
                initialData={initialData}
                langCode="zh-CN"
                theme={theme}
                onChange={(elements, appState, files) => {
                  // 旁路采集视口快照（不参与场景保存基线），按场景同节奏防抖落盘
                  viewportRef.current = {
                    scrollX: appState.scrollX,
                    scrollY: appState.scrollY,
                    zoom: appState.zoom.value,
                  };
                  viewportFileRef.current = sk.activeFile;
                  scheduleViewportWrite();
                  sk.updateScene({
                    elements,
                    viewBackgroundColor: appState.viewBackgroundColor,
                    files,
                  });
                }}
              />
            </Suspense>
          )}
          </div>
          {libraryOpen && <Suspense fallback={<div className="p-3 text-xs text-fg-muted">加载素材库…</div>}><ExcalidrawLibraryPanel onDropItem={insertLibraryItem} /></Suspense>}
        </div>
      )}
    </section>
  );
}
