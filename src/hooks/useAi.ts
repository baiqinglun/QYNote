import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { api } from "../lib/api";
import { buildChatTurn } from "../lib/aiAttachments";
import { useLibraryInfo } from "./useLibrary";
import type { AiAttachment, AiChatSummary, AiChatTurn, AiConfig, AiStreamEvent } from "../lib/types";

/** AI 服务配置（保存在库内 app_settings）。 */
export function useAiConfig(enabled = true): ReturnType<typeof useQuery<AiConfig, Error>> {
  return useQuery<AiConfig, Error>({
    queryKey: ["ai-config"],
    queryFn: () => api.getAiConfig(),
    enabled,
  });
}

/** 保存 AI 配置并同步缓存。 */
export function useSaveAiConfig() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: AiConfig) => api.saveAiConfig(input),
    onSuccess: (config) => {
      queryClient.setQueryData(["ai-config"], config);
    },
  });
}

/** 单个工具调用的活动步骤。 */
export interface AiToolStep {
  callId: string;
  name: string;
  state: "running" | "done" | "error";
  summary: string;
}

/** AI 面板中的一条消息；assistant 消息 id 即 requestId，用于匹配流事件。 */
export interface AiMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  steps: AiToolStep[];
  error?: string;
  attachments?: AiAttachment[];
}

/** 会改动库内笔记的工具：完成后需要刷新列表缓存。 */
const NOTE_MUTATING_TOOLS = new Set(["create_note", "update_note", "delete_note"]);

function newChatId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === "x" ? r : (r & 3) | 8).toString(16);
  });
}

/** AI 助手对话状态机：发送、流式接收、中止与清空。 */
export function useAiAgent(): {
  messages: AiMessage[];
  isStreaming: boolean;
  send: (text: string, noteContext: string | null, attachments?: AiAttachment[]) => void;
  abort: () => void;
  clear: () => void;
  chats: AiChatSummary[];
  chatId: string;
  historyQuery: string;
  setHistoryQuery: (query: string) => void;
  historyBusy: boolean;
  historyError: string | null;
  openChat: (id: string) => void;
} {
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [chatId, setChatId] = useState(newChatId);
  const [chats, setChats] = useState<AiChatSummary[]>([]);
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const saveQueue = useRef<Promise<void>>(Promise.resolve());
  const libraryRoot = useLibraryInfo().data?.currentRoot ?? null;
  const lastLibraryRoot = useRef<string | null>(null);
  const activeLibraryRoot = useRef(libraryRoot);
  activeLibraryRoot.current = libraryRoot;
  const [isStreaming, setIsStreaming] = useState(false);
  const activeRequestIdRef = useRef<string | null>(null);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (libraryRoot && lastLibraryRoot.current && lastLibraryRoot.current !== libraryRoot) {
      const active = activeRequestIdRef.current;
      activeRequestIdRef.current = null;
      if (active) void api.abortAiAgent(active).catch(() => {});
      setIsStreaming(false); setMessages([]); setChatId(newChatId()); setChats([]); setHistoryQuery(""); setHistoryError(null);
    }
    if (libraryRoot) lastLibraryRoot.current = libraryRoot;
  }, [libraryRoot]);

  const saveSnapshot = useCallback((id: string, snapshot: AiMessage[]) => {
    if (snapshot.length === 0) return Promise.resolve();
    if (!libraryRoot) return Promise.reject(new Error("笔记库尚未加载"));
    const root = libraryRoot;
    const pending = saveQueue.current.catch(() => {}).then(async () => {
      await api.saveAiChat(root, id, snapshot);
      if (activeLibraryRoot.current === root) { setHistoryError(null); setHistoryRevision((value) => value + 1); }
    });
    saveQueue.current = pending;
    return pending.catch((error: unknown) => {
      if (activeLibraryRoot.current === root) setHistoryError(`保存对话失败：${error instanceof Error ? error.message : String(error)}`);
      throw error;
    });
  }, [libraryRoot]);

  useEffect(() => {
    if (isStreaming || historyBusy || messages.length === 0 || !libraryRoot || lastLibraryRoot.current !== libraryRoot) return;
    const timer = window.setTimeout(() => { void saveSnapshot(chatId, messages).catch(() => {}); }, 350);
    return () => window.clearTimeout(timer);
  }, [chatId, messages, isStreaming, historyBusy, saveSnapshot, libraryRoot]);

  useEffect(() => {
    if (!libraryRoot) return;
    let current = true;
    const timer = window.setTimeout(() => {
      void api.listAiChats(libraryRoot, historyQuery).then((items) => { if (current) setChats(items); })
        .catch((error: unknown) => { if (current) setHistoryError(`读取历史失败：${error instanceof Error ? error.message : String(error)}`); });
    }, 200);
    return () => { current = false; window.clearTimeout(timer); };
  }, [historyQuery, historyRevision, libraryRoot]);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    void listen<AiStreamEvent>("ai://stream", (event) => {
      const payload = event.payload;
      if (payload.requestId !== activeRequestIdRef.current) {
        return;
      }
      const assistantId = payload.requestId;
      switch (payload.type) {
        case "delta": {
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId
                ? { ...message, content: message.content + payload.text }
                : message,
            ),
          );
          break;
        }
        case "toolStart": {
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId
                ? {
                    ...message,
                    steps: [
                      ...message.steps,
                      {
                        callId: payload.callId,
                        name: payload.name,
                        state: "running",
                        summary: "",
                      },
                    ],
                  }
                : message,
            ),
          );
          break;
        }
        case "toolDone": {
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId
                ? {
                    ...message,
                    steps: message.steps.map((step) =>
                      step.callId === payload.callId
                        ? {
                            ...step,
                            state: payload.ok ? "done" : "error",
                            summary: payload.summary,
                          }
                        : step,
                    ),
                  }
                : message,
            ),
          );
          // AI 改动了笔记：刷新列表缓存（不动编辑器草稿，冲突由保存路径处理）
          if (payload.ok && NOTE_MUTATING_TOOLS.has(payload.name)) {
            void queryClient.invalidateQueries({ queryKey: ["notes"] });
            void queryClient.invalidateQueries({ queryKey: ["note-cards"] });
            void queryClient.invalidateQueries({ queryKey: ["tags"] });
          }
          break;
        }
        case "done": {
          activeRequestIdRef.current = null;
          setIsStreaming(false);
          break;
        }
        case "error": {
          activeRequestIdRef.current = null;
          setIsStreaming(false);
          setMessages((prev) =>
            prev.map((message) =>
              message.id === assistantId ? { ...message, error: payload.message } : message,
            ),
          );
          break;
        }
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [queryClient]);

  const send = useCallback(
    (text: string, noteContext: string | null, attachments: AiAttachment[] = []) => {
      const trimmed = text.trim();
      if (trimmed === "" || activeRequestIdRef.current !== null || historyBusy || !libraryRoot) {
        return;
      }
      const requestId =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const history: AiChatTurn[] = messages
        .filter((message) => message.error === undefined && message.content.trim() !== "")
        .map((message) => buildChatTurn(message.role, message.content, message.attachments ?? []));
      history.push(buildChatTurn("user", trimmed, attachments));

      const userMessage: AiMessage = { id: `${requestId}-user`, role: "user", content: trimmed, steps: [], attachments };
      void saveSnapshot(chatId, [...messages, userMessage]).catch(() => {});
      setMessages((prev) => [
        ...prev,
        userMessage,
        { id: requestId, role: "assistant", content: "", steps: [] },
      ]);
      activeRequestIdRef.current = requestId;
      setIsStreaming(true);
      api
        .startAiAgent({ requestId, history, noteContext })
        .catch((error: unknown) => {
          // 启动即失败（如未配置 API Key）：不走事件流，直接落到消息错误位
          if (activeRequestIdRef.current === requestId) {
            activeRequestIdRef.current = null;
            setIsStreaming(false);
          }
          const message =
            error instanceof Error ? error.message : "AI 服务调用失败";
          setMessages((prev) =>
            prev.map((item) =>
              item.id === requestId ? { ...item, error: message } : item,
            ),
          );
        });
    },
    [messages, historyBusy, libraryRoot, chatId, saveSnapshot],
  );

  const abort = useCallback(() => {
    const requestId = activeRequestIdRef.current;
    if (requestId === null) {
      return;
    }
    activeRequestIdRef.current = null;
    setIsStreaming(false);
    void api.abortAiAgent(requestId).catch(() => undefined);
  }, []);

  const clear = useCallback(() => {
    if (activeRequestIdRef.current !== null || historyBusy || !libraryRoot) return;
    const root = libraryRoot;
    setHistoryBusy(true);
    void saveSnapshot(chatId, messages).then(() => { if (activeLibraryRoot.current === root) { setChatId(newChatId()); setMessages([]); } })
      .catch(() => {}).finally(() => setHistoryBusy(false));
  }, [chatId, messages, historyBusy, saveSnapshot, libraryRoot]);

  const openChat = useCallback((id: string) => {
    if (activeRequestIdRef.current !== null || historyBusy || id === chatId || !libraryRoot) return;
    setHistoryBusy(true);
    const root = libraryRoot;
    void saveSnapshot(chatId, messages).then(() => api.getAiChat(root, id)).then((loaded) => {
      if (activeLibraryRoot.current === root) { setChatId(id); setMessages(loaded); setHistoryError(null); }
    }).catch((error: unknown) => { if (activeLibraryRoot.current === root) setHistoryError(`打开历史失败：${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => setHistoryBusy(false));
  }, [chatId, messages, historyBusy, saveSnapshot, libraryRoot]);

  return { messages, isStreaming, send, abort, clear, chats, chatId, historyQuery, setHistoryQuery, historyBusy: historyBusy || !libraryRoot, historyError, openChat };
}
