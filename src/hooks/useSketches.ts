// 手绘单文档编辑状态中枢（镜像 useFlowcharts 防抖保存模式）。PRD D7（2026-12-02
// 验收改定）：无视图内文档列表，主网格手绘卡片即列表、点卡片以页签打开单文档编辑
// 视图——文档切换只剩「initialFile 变化 → flush 后重载」一条路径；列表查询与
// 新建 / 删除 / 改名的列表级操作在 useSketchesList（供 App 与网格视图复用）。
// - 当前文档（content 为 .excalidraw 原始 JSON，场景解析在装载时做）；
// - 编辑态场景（elements / viewBackgroundColor / files）保存在 ref，由 Excalidraw
//   onChange 增量写入；标题/标签/状态为普通本地态；
// - 防抖 800ms 组装 design.md §3 JSON 保存（基线 = 装载时按本地状态合成的内容，
//   未实际编辑不落盘），切文档 / 卸载 / 改名前 flush；
// - 删除 / 改名（走后端独立 sketches_rename，场景内容不动）异步操作。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { BinaryFiles } from "@excalidraw/excalidraw/types";
import type { OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import { api } from "../lib/api";
import type { NoteStatus } from "../lib/types";
import type { SketchDoc, SketchListItem } from "../lib/types";

export const SKETCHES_QUERY_KEY = ["sketches"] as const;

import { scheduleAutoSave, MAX_SAVE_MS, registerExitFlush } from "../lib/autoSave";

/** QYNote 手绘文件默认画布背景色（与官方 .excalidraw 默认一致） */
export const SKETCH_DEFAULT_BACKGROUND = "#ffffff";

/** 编辑态场景：onChange 持续更新的最小持久化子集（appState 只取 viewBackgroundColor） */
export interface SketchScene {
  elements: readonly OrderedExcalidrawElement[];
  viewBackgroundColor: string;
  files: BinaryFiles;
}

/**
 * 按 design.md §3 组装落盘 JSON：官方 .excalidraw 结构 + QYNote 扩展键
 * （title/tags/status）。appState 只挑持久字段，不存缩放/滚动，
 * 文件在 excalidraw.com / Obsidian 等原生环境无损打开（restore 忽略未知键）。
 */
export function composeSketchJson(
  scene: SketchScene,
  title: string,
  tags: string[],
  status: NoteStatus,
): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "qynote",
    elements: scene.elements,
    appState: { viewBackgroundColor: scene.viewBackgroundColor },
    files: scene.files,
    title,
    tags,
    status,
  });
}

/**
 * 解析文件原始 JSON 为编辑态场景：损坏 / 缺键容错回退空场景
 * （与后端 read_doc 容错一致，前端 restore 再兜底）。
 */
export function parseSketchScene(content: string): SketchScene {
  try {
    const raw = JSON.parse(content) as {
      elements?: unknown;
      appState?: { viewBackgroundColor?: unknown } | null;
      files?: unknown;
    };
    const elements = Array.isArray(raw.elements)
      ? (raw.elements as OrderedExcalidrawElement[])
      : [];
    const viewBackgroundColor =
      typeof raw.appState?.viewBackgroundColor === "string"
        ? raw.appState.viewBackgroundColor
        : SKETCH_DEFAULT_BACKGROUND;
    const files =
      raw.files !== null && typeof raw.files === "object"
        ? (raw.files as BinaryFiles)
        : {};
    return { elements, viewBackgroundColor, files };
  } catch {
    return {
      elements: [],
      viewBackgroundColor: SKETCH_DEFAULT_BACKGROUND,
      files: {},
    };
  }
}

/** 手绘列表与增删改名 Hook（与 useFlowchartsList 对齐，供 App 与网格视图复用）。 */
export function useSketchesList() {
  const queryClient = useQueryClient();
  const listQuery = useQuery({
    queryKey: SKETCHES_QUERY_KEY,
    queryFn: () => api.sketchesList(),
  });

  const createDoc = useCallback(
    async (newTitle: string): Promise<string> => {
      const created = await api.sketchesCreate(newTitle);
      await queryClient.invalidateQueries({ queryKey: SKETCHES_QUERY_KEY, exact: true });
      return created.fileName;
    },
    [queryClient],
  );

  const renameDoc = useCallback(
    async (file: string, newTitle: string): Promise<string> => {
      const trimmed = newTitle.trim();
      if (trimmed === "") {
        return file;
      }
      const result = await api.sketchesRename(file, trimmed);
      const nextFile = result.fileName;
      await queryClient.invalidateQueries({ queryKey: SKETCHES_QUERY_KEY, exact: true });
      if (nextFile !== file) {
        queryClient.removeQueries({
          queryKey: [...SKETCHES_QUERY_KEY, "doc", file],
          exact: true,
        });
      } else {
        await queryClient.invalidateQueries({
          queryKey: [...SKETCHES_QUERY_KEY, "doc", file],
          exact: true,
        });
      }
      return nextFile;
    },
    [queryClient],
  );

  const deleteDoc = useCallback(
    async (file: string): Promise<boolean> => {
      const result = await api.sketchesDelete(file);
      await queryClient.invalidateQueries({ queryKey: SKETCHES_QUERY_KEY, exact: true });
      await queryClient.invalidateQueries({ queryKey: ["tags"] });
      queryClient.removeQueries({
        queryKey: [...SKETCHES_QUERY_KEY, "doc", file],
        exact: true,
      });
      return result.deleted;
    },
    [queryClient],
  );

  const updateDocMeta = useCallback(
    async (
      file: string,
      patch: { tags?: string[]; status?: NoteStatus },
    ): Promise<SketchListItem> => {
      const updated = await api.sketchesUpdateMeta(file, patch);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: SKETCHES_QUERY_KEY, exact: true }),
        queryClient.invalidateQueries({
          queryKey: [...SKETCHES_QUERY_KEY, "doc", file],
          exact: true,
        }),
        queryClient.invalidateQueries({ queryKey: ["tags"] }),
      ]);
      return updated;
    },
    [queryClient],
  );

  return {
    docs: listQuery.data ?? [],
    isListLoading: listQuery.isLoading,
    listError: listQuery.error,
    createDoc,
    renameDoc,
    updateDocMeta,
    deleteDoc,
  };
}

export type UseSketchesListReturn = ReturnType<typeof useSketchesList>;

export function useSketches(initialFile: string | null = null) {
  const queryClient = useQueryClient();

  const [activeFile, setActiveFile] = useState<string | null>(initialFile);
  const docQuery = useQuery({
    queryKey: [...SKETCHES_QUERY_KEY, "doc", activeFile],
    queryFn: () => api.sketchesGet(activeFile ?? ""),
    enabled: activeFile !== null,
    // 编辑态场景保存在 ref（见 sceneRef）：服务端数据仅在装载新文档时应用一次，
    // 避免窗口聚焦等触发的 refetch 覆盖未保存编辑；手动重读场景走 reload()
    staleTime: Infinity,
  });

  const [title, setTitle] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [status, setStatus] = useState<NoteStatus>("draft");
  const titleRef = useRef("");
  const tagsRef = useRef<string[]>([]);
  const statusRef = useRef<NoteStatus>("draft");
  /** 编辑态场景（elements / viewBackgroundColor / files），onChange 增量更新 */
  const sceneRef = useRef<SketchScene>({
    elements: [],
    viewBackgroundColor: SKETCH_DEFAULT_BACKGROUND,
    files: {},
  });
  const dirtyRef = useRef(false);
  const activeFileRef = useRef<string | null>(initialFile);
  /** 当前文件最近一次持久化的 JSON（保存去重基准，装载时按本地状态合成） */
  const savedContentRef = useRef<string | null>(null);
  /** 已应用过服务端数据的文件（防同文件 refetch 覆盖本地编辑） */
  const loadedFileRef = useRef<string | null>(null);
  const forceApplyRef = useRef(false);

  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const savingRef = useRef<Promise<void> | null>(null);

  /** 装载完成的文档原始 JSON（供视图构建编辑器 initialData；装载 effect 同步本地态） */
  const loadedContent = useMemo(
    () =>
      docQuery.data && docQuery.data.fileName === activeFile ? docQuery.data.content : null,
    [docQuery.data, activeFile],
  );

  useEffect(() => {
    activeFileRef.current = activeFile;
  }, [activeFile]);

  const applyTitle = useCallback((next: string) => {
    titleRef.current = next;
    setTitle(next);
  }, []);

  const applyTags = useCallback((next: string[]) => {
    tagsRef.current = next;
    setTags(next);
  }, []);

  const applyStatus = useCallback((next: NoteStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  // ---------------------------------------------------------------------------
  // 服务端文档 → 本地场景（仅装载新文件或显式 reload 时应用一次）。
  // 保存基线按本地状态合成（而非原始文本）：装载后未实际编辑绝不落盘，
  // 抵御 Excalidraw 装载即触发 onChange 造成的"打开即更新"噪音。
  // ---------------------------------------------------------------------------
  useEffect(() => {
    const data = docQuery.data;
    const file = activeFile;
    if (!data || file === null || data.fileName !== file) {
      return;
    }
    const isSameFile = loadedFileRef.current === file;
    const shouldApply = forceApplyRef.current || !isSameFile;
    if (!shouldApply) {
      return;
    }
    forceApplyRef.current = false;
    loadedFileRef.current = file;
    const scene = parseSketchScene(data.content);
    sceneRef.current = scene;
    applyTitle(data.title);
    applyTags(data.tags);
    applyStatus(data.status);
    savedContentRef.current = composeSketchJson(scene, data.title, data.tags, data.status);
    dirtyRef.current = false;
  }, [docQuery.data, activeFile, applyTitle, applyTags, applyStatus]);

  // ---------------------------------------------------------------------------
  // 防抖序列化保存（组装 §3 JSON，基线去重，上限防御）
  // ---------------------------------------------------------------------------
  const runSaveLoop = useCallback(async () => {
    while (savingRef.current) {
      await savingRef.current;
    }
    if (!dirtyRef.current) return;
    const file = activeFileRef.current;
    if (file === null) {
      return;
    }
    const save = (async () => {
      setIsSaving(true);
      try {
      for (let guard = 0; guard < 10; guard += 1) {
        // 保存期间当前文档被删除 / 切走则中止（防止在途保存复活已删文件）
        if (activeFileRef.current !== file) {
          break;
        }
        const content = composeSketchJson(
          sceneRef.current,
          titleRef.current,
          tagsRef.current,
          statusRef.current,
        );
        if (content === savedContentRef.current) {
          dirtyRef.current = false;
          break;
        }
        dirtyRef.current = false;
        await api.sketchesSave({
          fileName: file,
          title: titleRef.current,
          content,
          tags: tagsRef.current,
          status: statusRef.current,
        });
        savedContentRef.current = content;
        // 同步缓存，避免后续读取/重载拿到旧正文；列表标题、标签、状态与更新时间同步刷新
        const nowIso = new Date().toISOString();
        queryClient.setQueryData<SketchDoc>(
          [...SKETCHES_QUERY_KEY, "doc", file],
          (old) =>
            old
              ? {
                  ...old,
                  title: titleRef.current,
                  tags: tagsRef.current,
                  status: statusRef.current,
                  content,
                }
              : old,
        );
        queryClient.setQueryData<SketchListItem[]>(SKETCHES_QUERY_KEY, (old) =>
          old?.map((item) =>
            item.fileName === file
              ? {
                  ...item,
                  title: titleRef.current,
                  tags: tagsRef.current,
                  status: statusRef.current,
                  updatedAt: nowIso,
                }
              : item,
          ),
        );
        void queryClient.invalidateQueries({ queryKey: ["tags"] });
      }
      setSaveError(null);
    } catch (err) {
      dirtyRef.current = true;
      setSaveError(err instanceof Error ? err.message : "保存手绘失败");
      throw err;
    } finally {
      setIsSaving(false);
    }
    })();
    savingRef.current = save;
    try {
      await save;
    } finally {
      if (savingRef.current === save) savingRef.current = null;
    }
  }, [queryClient]);

  const scheduleSave = useCallback(() => {
    scheduleAutoSave(saveTimerRef, () => flushRef.current());
  }, []);

  /** 立即保存（切文档 / 卸载 / 改名前调用） */
  const flush = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    do {
      await runSaveLoop();
    } while (dirtyRef.current && activeFileRef.current !== null);
  }, [runSaveLoop]);

  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);

  useEffect(() => {
    const stop = registerExitFlush(() => flushRef.current());
    const timer = window.setInterval(() => {
      if (saveTimerRef.current !== null) void flushRef.current().catch(() => {});
    }, MAX_SAVE_MS);
    return () => { stop(); window.clearInterval(timer); };
  }, []);

  // 卸载时 flush（section 切换即 SketchView 卸载）
  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void flushRef.current().catch(() => {});
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 本地编辑入口（编辑后统一进入防抖保存）
  // ---------------------------------------------------------------------------
  const updateTitle = useCallback(
    (next: string) => {
      dirtyRef.current = true;
      applyTitle(next);
      scheduleSave();
    },
    [applyTitle, scheduleSave],
  );

  const updateTags = useCallback(
    (next: string[]) => {
      dirtyRef.current = true;
      applyTags(next);
      scheduleSave();
    },
    [applyTags, scheduleSave],
  );

  const updateStatus = useCallback(
    (next: NoteStatus) => {
      dirtyRef.current = true;
      applyStatus(next);
      scheduleSave();
    },
    [applyStatus, scheduleSave],
  );

  /** Excalidraw onChange 入口：更新场景引用并进入防抖保存 */
  const updateScene = useCallback(
    (scene: SketchScene) => {
      sceneRef.current = scene;
      dirtyRef.current = true;
      scheduleSave();
    },
    [scheduleSave],
  );

  // 外部 initialFile 变化时先 flush 再切换（同步更新 ref 避免重命名回传触发重复切换）
  useEffect(() => {
    if (initialFile === activeFileRef.current) {
      return;
    }
    let cancelled = false;
    void (async () => {
      await flushRef.current();
      if (!cancelled) {
        activeFileRef.current = initialFile;
        setActiveFile(initialFile);
      }
    })().catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [initialFile]);

  // ---------------------------------------------------------------------------
  // 删除 / 改名（列表级入口在 useSketchesList；此处为当前打开文档的实例级通道）
  // ---------------------------------------------------------------------------
  const deleteDoc = useCallback(
    async (file: string): Promise<boolean> => {
      if (file === activeFileRef.current) await flushRef.current();
      const result = await api.sketchesDelete(file);
      // 删除成功后清理当前文档状态，失败时保留草稿。
      if (file === activeFileRef.current) {
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        activeFileRef.current = null;
        loadedFileRef.current = null;
        savedContentRef.current = null;
        dirtyRef.current = false;
        applyTitle("");
        applyTags([]);
        applyStatus("draft");
        sceneRef.current = {
          elements: [],
          viewBackgroundColor: SKETCH_DEFAULT_BACKGROUND,
          files: {},
        };
        setActiveFile(null);
      }
      await queryClient.invalidateQueries({ queryKey: SKETCHES_QUERY_KEY, exact: true });
      await queryClient.invalidateQueries({ queryKey: ["tags"] });
      queryClient.removeQueries({
        queryKey: [...SKETCHES_QUERY_KEY, "doc", file],
        exact: true,
      });
      return result.deleted;
    },
    [applyStatus, applyTags, applyTitle, queryClient],
  );

  /**
   * 改名（标题 → 文件名联动）：走后端独立 `sketches_rename`——按新标题派生文件名
   * （非法字符过滤 + -2 去重），场景内容不动、JSON 扩展键 title 重写。
   * 成功后迁移本地基线并切到新文件。
   */
  const renameDoc = useCallback(
    async (file: string, newTitle: string): Promise<string> => {
      const trimmed = newTitle.trim();
      if (trimmed === "") {
        return file;
      }
      if (file === activeFileRef.current) {
        await flushRef.current();
      }
      const result = await api.sketchesRename(file, trimmed);
      const nextFile = result.fileName;
      await queryClient.invalidateQueries({ queryKey: SKETCHES_QUERY_KEY, exact: true });
      if (file === activeFileRef.current) {
        if (nextFile !== file) {
          // 预填新文件缓存（场景未动、仅 title 键变化）：避免切换后 docQuery
          // 短暂无数据导致编辑器以空场景重挂载（initialData 只在装载时应用）
          const content = composeSketchJson(
            sceneRef.current,
            trimmed,
            tagsRef.current,
            statusRef.current,
          );
          queryClient.setQueryData<SketchDoc>([...SKETCHES_QUERY_KEY, "doc", nextFile], {
            fileName: nextFile,
            title: trimmed,
            tags: tagsRef.current,
            status: statusRef.current,
            content,
          });
          queryClient.removeQueries({
            queryKey: [...SKETCHES_QUERY_KEY, "doc", file],
            exact: true,
          });
          activeFileRef.current = nextFile;
          loadedFileRef.current = nextFile;
          // 场景未被 rename 改动，保存基线随新标题同步，仅切换文件标识
          savedContentRef.current = content;
          forceApplyRef.current = false;
          setActiveFile(nextFile);
        }
        applyTitle(trimmed);
      } else if (nextFile !== file) {
        // 非 active 文档改名：旧文件名的 doc 缓存（staleTime: Infinity）若残留，
        // 之后新建同名文档会命中陈旧缓存并以旧内容覆盖新文件——与列表级
        // renameDoc 行为对齐，按旧 key 清除
        queryClient.removeQueries({
          queryKey: [...SKETCHES_QUERY_KEY, "doc", file],
          exact: true,
        });
      }
      return nextFile;
    },
    [applyTitle, queryClient],
  );

  return {
    /** 当前打开的文档文件名（null = 未打开，如当前文档被删除后） */
    activeFile,
    /** 当前文档标题、标签与状态 */
    title,
    tags,
    status,
    /** 装载完成的文档原始 JSON（编辑器 initialData 由视图解析） */
    loadedContent,
    isDocLoading: activeFile !== null && docQuery.isPending && loadedFileRef.current !== activeFile,
    docError: docQuery.error,
    updateTitle,
    updateTags,
    updateStatus,
    /** Excalidraw onChange 入口 */
    updateScene,
    isSaving,
    saveError,
    flush,
    deleteDoc,
    renameDoc,
  };
}

export type UseSketchesReturn = ReturnType<typeof useSketches>;
