// 流程图工作视图状态中枢（参照 useCanvas 防抖保存模式）：
// - 文档列表查询 + 当前文档（markdown → 大纲树本地态，编辑全部发生在树上）；
// - 防抖 800ms 序列化保存（2 空格缩进规范输出），切文档 / 卸载 flush；
// - 新建 / 删除 / 改名（save 新名 + delete 旧名组合）异步操作；
// - 每文档模式偏好（流程图 / 大纲）持久化至 localStorage（key 含 fileName）。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import {
  composeFlowchartMarkdown,
  deleteOutlineNode,
  insertOutlineChild,
  insertOutlineSibling,
  moveOutlineNode,
  parseOutline,
  parseOutlineBody,
  reparentOutlineNode,
  replaceOutlineLineText,
  type OutlineTreeOpResult,
} from "../lib/outline";
import type { FlowchartMode } from "../lib/constants";
import type {
  FlowchartDoc,
  FlowchartListItem,
  NoteStatus,
} from "../lib/types";

export const FLOWCHARTS_QUERY_KEY = ["flowcharts"] as const;

import { scheduleAutoSave, MAX_SAVE_MS, registerExitFlush } from "../lib/autoSave";

/** 每文档模式偏好存储键前缀（key 含 fileName） */
const MODE_STORAGE_PREFIX = "qynote-flowchart-mode:";

function isFlowchartMode(value: unknown): value is FlowchartMode {
  return value === "diagram" || value === "outline";
}

function loadMode(fileName: string): FlowchartMode {
  try {
    const raw = window.localStorage.getItem(MODE_STORAGE_PREFIX + fileName);
    // 大纲是数据入口，默认落在大纲模式
    return isFlowchartMode(raw) ? raw : "outline";
  } catch {
    return "outline";
  }
}

function saveMode(fileName: string, mode: FlowchartMode): void {
  try {
    window.localStorage.setItem(MODE_STORAGE_PREFIX + fileName, mode);
  } catch {
    // 忽略受限环境下的 localStorage 异常
  }
}

/** 流程图列表与增删改名 Hook（与 useCanvases 对齐，供 App 与网格视图复用）。 */
export function useFlowchartsList() {
  const queryClient = useQueryClient();
  const listQuery = useQuery({
    queryKey: FLOWCHARTS_QUERY_KEY,
    queryFn: () => api.flowchartsList(),
  });

  const createDoc = useCallback(
    async (newTitle: string): Promise<string> => {
      const created = await api.flowchartsCreate(newTitle);
      await queryClient.invalidateQueries({ queryKey: FLOWCHARTS_QUERY_KEY, exact: true });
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
      const result = await api.flowchartsRename(file, trimmed);
      const nextFile = result.fileName;
      await queryClient.invalidateQueries({ queryKey: FLOWCHARTS_QUERY_KEY, exact: true });
      if (nextFile !== file) {
        queryClient.removeQueries({
          queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", file],
          exact: true,
        });
      } else {
        await queryClient.invalidateQueries({
          queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", file],
          exact: true,
        });
      }
      return nextFile;
    },
    [queryClient],
  );

  const deleteDoc = useCallback(
    async (file: string): Promise<boolean> => {
      const result = await api.flowchartsDelete(file);
      await queryClient.invalidateQueries({ queryKey: FLOWCHARTS_QUERY_KEY, exact: true });
      await queryClient.invalidateQueries({ queryKey: ["tags"] });
      queryClient.removeQueries({
        queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", file],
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
    ): Promise<FlowchartListItem> => {
      const updated = await api.flowchartsUpdateMeta(file, patch);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: FLOWCHARTS_QUERY_KEY, exact: true }),
        queryClient.invalidateQueries({
          queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", file],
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

export type UseFlowchartsListReturn = ReturnType<typeof useFlowchartsList>;

export function useFlowcharts(initialFile: string | null = null) {
  const queryClient = useQueryClient();
  const listQuery = useQuery({
    queryKey: FLOWCHARTS_QUERY_KEY,
    queryFn: () => api.flowchartsList(),
  });

  const [activeFile, setActiveFile] = useState<string | null>(initialFile);
  const docQuery = useQuery({
    queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", activeFile],
    queryFn: () => api.flowchartsGet(activeFile ?? ""),
    enabled: activeFile !== null,
    // 本地树是唯一编辑态：服务端数据仅在装载新文档时应用一次（见 loadedFileRef），
    // 避免窗口聚焦等触发的 refetch 覆盖未保存编辑；手动重读走 reload()
    staleTime: Infinity,
  });

  const [title, setTitle] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [status, setStatus] = useState<NoteStatus>("draft");
  const [bodyMarkdown, setBodyMarkdown] = useState("");
  const titleRef = useRef("");
  const tagsRef = useRef<string[]>([]);
  const statusRef = useRef<NoteStatus>("draft");
  const bodyMarkdownRef = useRef("");
  const dirtyRef = useRef(false);
  const activeFileRef = useRef<string | null>(initialFile);
  /** 当前文件最近一次持久化的 markdown（保存去重基准） */
  const savedMarkdownRef = useRef<string | null>(null);
  /** 已应用过服务端数据的文件（防同文件 refetch 覆盖本地编辑） */
  const loadedFileRef = useRef<string | null>(null);
  const forceApplyRef = useRef(false);
  const [mode, setModeState] = useState<FlowchartMode>("outline");
  const modeRef = useRef<FlowchartMode>("outline");

  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const savingRef = useRef<Promise<void> | null>(null);

  const nodes = useMemo(() => parseOutlineBody(bodyMarkdown), [bodyMarkdown]);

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

  const applyBodyMarkdown = useCallback((next: string) => {
    bodyMarkdownRef.current = next;
    setBodyMarkdown(next);
  }, []);

  // ---------------------------------------------------------------------------
  // 服务端文档 → 本地 Markdown（仅装载新文件或显式 reload 时应用一次）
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
    savedMarkdownRef.current = data.markdown;
    dirtyRef.current = false;
    const parsed = parseOutline(data.markdown);
    applyTitle(parsed.title);
    applyTags(parsed.tags.length > 0 ? parsed.tags : data.tags);
    applyStatus(parsed.status ?? data.status);
    applyBodyMarkdown(parsed.body);
    modeRef.current = loadMode(file);
    setModeState(modeRef.current);
  }, [docQuery.data, activeFile, applyTitle, applyTags, applyStatus, applyBodyMarkdown]);

  // ---------------------------------------------------------------------------
  // 防抖序列化保存（保留用户原 Markdown 正文，上限防御）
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
        const markdown = composeFlowchartMarkdown(
          titleRef.current,
          bodyMarkdownRef.current,
          {
            tags: tagsRef.current,
            status: statusRef.current,
          },
        );
        if (markdown === savedMarkdownRef.current) {
          dirtyRef.current = false;
          break;
        }
        dirtyRef.current = false;
        await api.flowchartsSave({
          fileName: file,
          title: titleRef.current,
          markdown,
          tags: tagsRef.current,
          status: statusRef.current,
        });
        savedMarkdownRef.current = markdown;
        // 同步缓存，避免后续读取/重载拿到旧正文；列表标题、标签、状态与更新时间同步刷新
        const nowIso = new Date().toISOString();
        queryClient.setQueryData<FlowchartDoc>(
          [...FLOWCHARTS_QUERY_KEY, "doc", file],
          (old) =>
            old
              ? {
                  ...old,
                  title: titleRef.current,
                  tags: tagsRef.current,
                  status: statusRef.current,
                  markdown,
                }
              : old,
        );
        queryClient.setQueryData<FlowchartListItem[]>(FLOWCHARTS_QUERY_KEY, (old) =>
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
      setSaveError(err instanceof Error ? err.message : "保存流程图失败");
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

  // 卸载时 flush（section 切换即 FlowchartView 卸载）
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

  const updateBodyMarkdown = useCallback(
    (next: string) => {
      dirtyRef.current = true;
      applyBodyMarkdown(next);
      scheduleSave();
    },
    [applyBodyMarkdown, scheduleSave],
  );

  const updateNodeText = useCallback(
    (lineIndex: number, nextText: string) => {
      const updated = replaceOutlineLineText(
        bodyMarkdownRef.current,
        lineIndex,
        nextText,
      );
      if (updated === bodyMarkdownRef.current) {
        return;
      }
      dirtyRef.current = true;
      applyBodyMarkdown(updated);
      scheduleSave();
    },
    [applyBodyMarkdown, scheduleSave],
  );

  // -------------------------------------------------------------------------
  // 视图模式结构编辑（XMind 方块图快捷键 / 拖拽）：与 updateNodeText 同一
  // 「markdown 行级变换写回」模式，全部经防抖保存落盘。
  // -------------------------------------------------------------------------

  /** 统一执行一个正文变换：正文有变化时标记脏并进入防抖保存 */
  const runOutlineOp = useCallback(
    (op: (body: string) => OutlineTreeOpResult): OutlineTreeOpResult => {
      const result = op(bodyMarkdownRef.current);
      if (result.body !== bodyMarkdownRef.current) {
        dirtyRef.current = true;
        applyBodyMarkdown(result.body);
        scheduleSave();
      }
      return result;
    },
    [applyBodyMarkdown, scheduleSave],
  );

  /** 在指定行节点后插入同级节点（返回新节点行号供自动进入编辑） */
  const insertSiblingNode = useCallback(
    (lineIndex: number, text: string): OutlineTreeOpResult =>
      runOutlineOp((body) => insertOutlineSibling(body, lineIndex, text)),
    [runOutlineOp],
  );

  /** 在指定行节点下插入子级节点 */
  const insertChildNode = useCallback(
    (lineIndex: number, text: string): OutlineTreeOpResult =>
      runOutlineOp((body) => insertOutlineChild(body, lineIndex, text)),
    [runOutlineOp],
  );

  /** 删除指定行节点（子级上提一级），返回 lineIndex 恒为 null */
  const deleteNodeAt = useCallback(
    (lineIndex: number): OutlineTreeOpResult =>
      runOutlineOp((body) => deleteOutlineNode(body, lineIndex)),
    [runOutlineOp],
  );

  /** 同级换位移动：offset -1 上移 / +1 下移，返回移动后的新行号 */
  const moveNodeAt = useCallback(
    (lineIndex: number, offset: -1 | 1): OutlineTreeOpResult =>
      runOutlineOp((body) => moveOutlineNode(body, lineIndex, offset)),
    [runOutlineOp],
  );

  /** 重挂父级：把 dragged 整棵子树移动为 parentLineIndex 节点的子级 */
  const reparentNode = useCallback(
    (draggedLineIndex: number, parentLineIndex: number): OutlineTreeOpResult =>
      runOutlineOp((body) =>
        reparentOutlineNode(body, draggedLineIndex, parentLineIndex),
      ),
    [runOutlineOp],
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

  /** 切换文档：先 flush 当前未保存内容再切换 */
  const selectDoc = useCallback((file: string) => {
    void (async () => {
      await flushRef.current();
      setActiveFile(file);
    })().catch(() => {});
  }, []);

  /** 手动重读当前文档（flush 后强制重新应用服务端数据，覆盖本地态） */
  const reload = useCallback(async () => {
    const file = activeFileRef.current;
    if (file === null) {
      return;
    }
    await flushRef.current();
    loadedFileRef.current = null;
    forceApplyRef.current = true;
    await queryClient.refetchQueries({
      queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", file],
      exact: true,
    });
  }, [queryClient]);

  // ---------------------------------------------------------------------------
  // 新建 / 删除 / 改名
  // ---------------------------------------------------------------------------
  const createDoc = useCallback(
    async (newTitle: string): Promise<string> => {
      const created = await api.flowchartsCreate(newTitle);
      await queryClient.invalidateQueries({ queryKey: FLOWCHARTS_QUERY_KEY, exact: true });
      await flushRef.current();
      setActiveFile(created.fileName);
      return created.fileName;
    },
    [queryClient],
  );

  const deleteDoc = useCallback(
    async (file: string): Promise<boolean> => {
      if (file === activeFileRef.current) await flushRef.current();
      const result = await api.flowchartsDelete(file);
      // 删除成功后清理当前文档状态，失败时保留草稿。
      if (file === activeFileRef.current) {
        if (saveTimerRef.current !== null) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        activeFileRef.current = null;
        loadedFileRef.current = null;
        savedMarkdownRef.current = null;
        dirtyRef.current = false;
        applyTitle("");
        applyTags([]);
        applyStatus("draft");
        applyBodyMarkdown("");
        setActiveFile(null);
      }
      await queryClient.invalidateQueries({ queryKey: FLOWCHARTS_QUERY_KEY, exact: true });
      await queryClient.invalidateQueries({ queryKey: ["tags"] });
      queryClient.removeQueries({
        queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", file],
        exact: true,
      });
      return result.deleted;
    },
    [applyBodyMarkdown, applyStatus, applyTags, applyTitle, queryClient],
  );

  /**
   * 改名（标题 → 文件名联动）：走后端独立 `flowcharts_rename`——按新标题派生文件名
   * （非法字符过滤 + -2 去重），正文不动、frontmatter 标题重写。成功后迁移本地基线并切到新文件。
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
      const result = await api.flowchartsRename(file, trimmed);
      const nextFile = result.fileName;
      await queryClient.invalidateQueries({ queryKey: FLOWCHARTS_QUERY_KEY, exact: true });
      if (file === activeFileRef.current) {
        if (nextFile !== file) {
          // 模式偏好随文档迁移
          saveMode(nextFile, modeRef.current);
          queryClient.removeQueries({
            queryKey: [...FLOWCHARTS_QUERY_KEY, "doc", file],
            exact: true,
          });
          activeFileRef.current = nextFile;
          loadedFileRef.current = nextFile;
          // 正文未被 rename 改动，保存基线依旧成立，仅切换文件标识
          forceApplyRef.current = false;
          setActiveFile(nextFile);
        }
        applyTitle(trimmed);
      }
      return nextFile;
    },
    [applyTitle, queryClient],
  );

  const setMode = useCallback((next: FlowchartMode) => {
    modeRef.current = next;
    setModeState(next);
    if (activeFileRef.current !== null) {
      saveMode(activeFileRef.current, next);
    }
  }, []);

  return {
    /** 文档列表（flowcharts_list，按文件名排序） */
    docs: listQuery.data ?? [],
    isListLoading: listQuery.isLoading,
    listError: listQuery.error,
    /** 当前打开的文档文件名（null = 未打开） */
    activeFile,
    selectDoc,
    /** 当前文档标题、标签、状态、Markdown 正文与派生大纲树 */
    title,
    tags,
    status,
    bodyMarkdown,
    nodes,
    isDocLoading: activeFile !== null && docQuery.isPending && loadedFileRef.current !== activeFile,
    docError: docQuery.error,
    updateTitle,
    updateTags,
    updateStatus,
    updateBodyMarkdown,
    updateNodeText,
    /** 视图模式结构编辑（快捷键 / 拖拽）：markdown 行级变换 + 防抖保存 */
    insertSiblingNode,
    insertChildNode,
    deleteNodeAt,
    moveNodeAt,
    reparentNode,
    isSaving,
    saveError,
    flush,
    reload,
    createDoc,
    deleteDoc,
    renameDoc,
    /** 每文档记住的双模式偏好（localStorage） */
    mode,
    setMode,
  };
}

export type UseFlowchartsReturn = ReturnType<typeof useFlowcharts>;
