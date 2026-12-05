import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { MarkdownPreview } from "./MarkdownPreview";
import {
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  FolderOpenIcon,
  HistoryIcon,
  PlusIcon,
  SendIcon,
  SettingsIcon,
  SparklesIcon,
  SpinnerIcon,
  StopIcon,
  XIcon,
} from "./Icons";
import { useAiMemory } from "../hooks/useAiMemory";
import { AiAttachments } from "./AiAttachments";
import { AiPromptTemplates } from "./AiPromptTemplates";
import type { AiMessage, AiToolStep } from "../hooks/useAi";
import { formatFullLocalTime, formatRelativeTime } from "../lib/format";
import type { AiAttachment, AiChatSummary, AiConfig, NoteSummary, ResourceItem } from "../lib/types";

interface AiPanelProps {
  config: AiConfig | undefined;
  messages: AiMessage[];
  isStreaming: boolean;
  onClose: () => void;
  onSend: (text: string, includeNoteContext: boolean, attachments?: AiAttachment[]) => void;
  notes: NoteSummary[];
  resources: ResourceItem[];
  chats: AiChatSummary[];
  chatId: string;
  historyQuery: string;
  onHistoryQueryChange: (query: string) => void;
  historyBusy: boolean;
  historyError: string | null;
  onOpenChat: (id: string) => void;
  onAbort: () => void;
  onClear: () => void;
  onOpenSettings: () => void;
  currentNoteTitle: string | null;
}

const TOOL_LABELS: Record<string, string> = {
  list_notes: "查询笔记",
  get_note: "读取笔记",
  create_note: "创建笔记",
  update_note: "更新笔记",
  delete_note: "删除笔记",
  list_tags: "查询标签",
};

const EMPTY_SUGGESTIONS = [
  "总结一下我的知识库里有哪些主题",
  "帮我新建一张卡片，记录：本地优先软件的优势",
  "查找包含「架构」标签的笔记并概括要点",
];

/** AI 回复中的 Markdown 不做笔记内链解析，复用空映射。 */
const EMPTY_NOTES_BY_ID = new Map();

/** ai-memory 变更动作的中文标签（changelog action）。 */
const MEMORY_ACTION_LABELS: Record<string, string> = {
  created: "新建",
  updated: "更新",
  deleted: "删除",
  imported: "导入",
};

/** ai-memory 变更动作的徽标配色。 */
const MEMORY_ACTION_STYLES: Record<string, string> = {
  created: "bg-accent-soft text-accent",
  updated: "bg-success-soft text-success",
  deleted: "bg-danger-soft text-danger",
  imported: "bg-subtle text-fg-secondary",
};

function ToolStepRow({ step }: { step: AiToolStep }): JSX.Element {
  const label = TOOL_LABELS[step.name] ?? step.name;
  return (
    <div
      className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
        step.state === "running"
          ? "border-border-subtle bg-subtle/60 text-fg-secondary"
          : step.state === "done"
            ? "border-success/25 bg-success-soft/50 text-fg-secondary"
            : "border-danger/30 bg-danger-soft/60 text-danger"
      }`}
    >
      {step.state === "running" ? (
        <SpinnerIcon size={12} />
      ) : step.state === "done" ? (
        <CheckIcon size={12} className="text-success" />
      ) : (
        <AlertIcon size={12} />
      )}
      <span className="font-medium">{label}</span>
      {step.summary !== "" ? (
        <span className="min-w-0 truncate text-fg-muted" title={step.summary}>
          {step.summary}
        </span>
      ) : null}
    </div>
  );
}

function MessageBubble({
  message,
  onRetryConfigure,
  isActive,
}: {
  message: AiMessage;
  onRetryConfigure?: () => void;
  isActive: boolean;
}): JSX.Element {
  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[92%] whitespace-pre-wrap break-words rounded-lg rounded-br-sm bg-accent-soft px-3 py-2 text-[13px] leading-relaxed text-fg">
          {message.content}
          {message.attachments && message.attachments.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{message.attachments.map((item) => <span key={item.id} className="rounded border border-accent/20 px-1.5 py-0.5 text-[10px]">{item.name}</span>)}</div>}
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      {message.steps.length > 0 ? (
        <div className="space-y-1">
          {message.steps.map((step) => (
            <ToolStepRow key={step.callId} step={step} />
          ))}
        </div>
      ) : null}
      {message.content !== "" ? (
        <div className="rounded-lg rounded-bl-sm border border-border-subtle bg-elevated px-3 py-2">
          <MarkdownPreview
            content={message.content}
            notesById={EMPTY_NOTES_BY_ID}
            onNavigateNote={() => undefined}
          />
        </div>
      ) : null}
      {isActive && message.content === "" && message.steps.every((step) => step.state === "done") && !message.error ? (
        <div className="flex items-center gap-1.5 text-[11px] text-fg-muted">
          <SpinnerIcon size={12} />
          <span>思考中…</span>
        </div>
      ) : null}
      {message.error !== undefined ? (
        <div className="flex items-start gap-1.5 rounded-md border border-danger/30 bg-danger-soft px-2.5 py-1.5 text-xs text-danger">
          <AlertIcon size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-all">
            {message.error}
            {onRetryConfigure ? (
              <>
                {" "}
                <button
                  type="button"
                  onClick={onRetryConfigure}
                  className="font-medium underline underline-offset-2"
                >
                  打开设置
                </button>
              </>
            ) : null}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** 知识库记忆区块：折叠态仅单行头（图标 + 变更数徽标），统计与整理入口仅展开态渲染（R5 透明可控）。 */
function MemorySection({ isConfigured }: { isConfigured: boolean }): JSX.Element | null {
  const memory = useAiMemory();
  const [isExpanded, setIsExpanded] = useState(false);
  const overview = memory.overview;

  if (overview === undefined) {
    // 读取失败给出可重试提示；初次加载静默等待
    if (memory.error !== null) {
      return (
        <div className="mx-3 mt-3 flex shrink-0 items-start gap-1.5 rounded-md border border-danger/30 bg-danger-soft px-2.5 py-2 text-[11px] text-danger">
          <AlertIcon size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-all">
            知识库记忆读取失败：{memory.error.message}
          </span>
          <button
            type="button"
            onClick={memory.refresh}
            className="shrink-0 font-medium underline underline-offset-2"
          >
            重试
          </button>
        </div>
      );
    }
    return null;
  }

  // 记忆功能关闭：不渲染区块
  if (!overview.enabled) {
    return null;
  }

  // 统计摘要收进折叠头的 title tooltip，不常驻占行
  const lastConsolidated =
    overview.lastConsolidatedAt === null
      ? "未整理过"
      : formatFullLocalTime(overview.lastConsolidatedAt);
  const memorySummary = `共 ${overview.changelogTotal} 条变更 · ${overview.topics.length} 个主题 · 上次整理：${lastConsolidated}`;

  return (
    <div className="mx-3 mt-3 shrink-0 rounded-md border border-border-subtle bg-list/60">
      {/* 单行头：点按展开/收起，徽标为变更总数 */}
      <div className="flex items-center justify-between gap-2 px-2.5 py-2">
        <button
          type="button"
          onClick={() => setIsExpanded((value) => !value)}
          aria-expanded={isExpanded}
          title={isExpanded ? "收起记忆详情" : `${memorySummary}（点击查看记忆文件）`}
          className="flex min-w-0 items-center gap-1 text-xs font-medium text-fg-secondary transition-colors hover:text-fg"
        >
          <ChevronDownIcon
            size={13}
            className={`text-fg-muted transition-transform ${isExpanded ? "" : "-rotate-90"}`}
          />
          <FolderOpenIcon size={13} className="text-fg-muted" />
          <span className="shrink-0">知识库记忆</span>
          <span className="rounded-full bg-subtle px-1.5 py-px text-[10px] tabular-nums text-fg-muted">
            {overview.changelogTotal}
          </span>
        </button>
        {isExpanded ? (
          <button
            type="button"
            disabled={memory.isConsolidating || !isConfigured}
            onClick={memory.consolidate}
            title={isConfigured ? "让 AI 依据变更记录整理记忆" : "请先在偏好设置中配置 AI 服务"}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-subtle px-2 py-1 text-[11px] font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-50"
          >
            {memory.isConsolidating ? <SpinnerIcon size={11} /> : <SparklesIcon size={11} />}
            <span>{memory.isConsolidating ? "整理中…" : "整理记忆"}</span>
          </button>
        ) : null}
      </div>

      {/* 整理反馈与详情仅展开态渲染 */}
      {isExpanded ? (
        <>
          {memory.consolidateError !== null ? (
            <div className="mx-2.5 mb-2 flex items-start gap-1.5 rounded-md border border-danger/30 bg-danger-soft px-2 py-1.5 text-[11px] text-danger">
              <AlertIcon size={12} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-all">{memory.consolidateError}</span>
            </div>
          ) : null}
          {memory.consolidateMessage !== null ? (
            <div className="mx-2.5 mb-2 flex items-start gap-1.5 rounded-md border border-success/30 bg-success-soft px-2 py-1.5 text-[11px] text-success">
              <CheckIcon size={12} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-all">{memory.consolidateMessage}</span>
            </div>
          ) : null}

          <div
            className="scrollable max-h-80 space-y-3 overflow-y-auto border-t border-border-subtle px-2.5 py-2.5"
            style={{ scrollbarGutter: "stable" }}
          >
            <button
              type="button"
              onClick={memory.openDir}
              title="在文件管理器中打开 ai-memory 文件夹"
              className="inline-flex items-center gap-1 text-[11px] text-fg-muted transition-colors hover:text-accent"
            >
              <FolderOpenIcon size={12} />
              <span>打开记忆文件夹</span>
            </button>

            {/* INDEX.md：AI 管理的概览与主题地图 */}
            <section>
              <div
                className="mb-1 text-[11px] font-medium text-fg-secondary"
                title="INDEX.md · 整理时由 AI 重写"
              >
                知识库概览
              </div>
              <div
                className="scrollable max-h-44 overflow-y-auto rounded-md border border-border-subtle bg-canvas px-2 py-1.5"
                style={{ scrollbarGutter: "stable" }}
              >
                <MarkdownPreview
                  content={overview.indexMd}
                  notesById={EMPTY_NOTES_BY_ID}
                  onNavigateNote={() => undefined}
                />
              </div>
            </section>

            {/* custom.md：用户拥有的持久约定 */}
            <section>
              <div
                className="mb-1 text-[11px] font-medium text-fg-secondary"
                title="custom.md · 可手工编辑"
              >
                用户约定
              </div>
              <div
                className="scrollable max-h-36 overflow-y-auto rounded-md border border-border-subtle bg-canvas px-2 py-1.5"
                style={{ scrollbarGutter: "stable" }}
              >
                <MarkdownPreview
                  content={overview.customMd}
                  notesById={EMPTY_NOTES_BY_ID}
                  onNavigateNote={() => undefined}
                />
              </div>
            </section>

            {/* 最近变更（changelog） */}
            <section>
              <div
                className="mb-1 text-[11px] font-medium text-fg-secondary"
                title={`含归档共 ${overview.changelogTotal} 条`}
              >
                最近变更
              </div>
              {overview.changelog.length === 0 ? (
                <div className="text-[11px] text-fg-muted">暂无变更记录</div>
              ) : (
                <ul
                  className="scrollable max-h-36 space-y-1 overflow-y-auto"
                  style={{ scrollbarGutter: "stable" }}
                >
                  {overview.changelog.map((item) => {
                    const label = MEMORY_ACTION_LABELS[item.action] ?? item.action;
                    const badge = MEMORY_ACTION_STYLES[item.action] ?? "bg-subtle text-fg-muted";
                    return (
                      <li key={`${item.at}-${item.noteId}`} className="flex items-center gap-1.5 text-[11px]">
                        <span className="shrink-0 text-fg-muted" title={formatFullLocalTime(item.at)}>
                          {formatRelativeTime(item.at)}
                        </span>
                        <span className={`shrink-0 rounded px-1 py-px font-medium ${badge}`}>
                          {label}
                        </span>
                        <span className="min-w-0 truncate text-fg-secondary" title={item.title}>
                          {item.title}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* 主题摘要 */}
            <section>
              <div
                className="mb-1 text-[11px] font-medium text-fg-secondary"
                title={`共 ${overview.topics.length} 个主题`}
              >
                主题
              </div>
              {overview.topics.length === 0 ? (
                <div className="text-[11px] text-fg-muted">整理记忆后生成主题摘要</div>
              ) : (
                <div className="flex flex-wrap gap-1">
                  {overview.topics.map((topic) => (
                    <span
                      key={topic.name}
                      title={topic.contentMd !== "" ? topic.contentMd : topic.name}
                      className="max-w-full truncate rounded-full border border-border-subtle bg-subtle px-2 py-0.5 text-[11px] text-fg-secondary"
                    >
                      {topic.name}
                    </span>
                  ))}
                </div>
              )}
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** 右侧 AI 助手面板：流式问答、工具活动展示与可选的当前笔记上下文。 */
export function AiPanel({
  config,
  messages,
  isStreaming,
  onClose,
  onSend,
  onAbort,
  onClear,
  onOpenSettings,
  currentNoteTitle,
  notes,
  resources,
  chats,
  chatId,
  historyQuery,
  onHistoryQueryChange,
  historyBusy,
  historyError,
  onOpenChat,
}: AiPanelProps): JSX.Element {
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<AiAttachment[]>([]);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showPromptTemplates, setShowPromptTemplates] = useState(false);
  const [includeNoteContext, setIncludeNoteContext] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const isConfigured = config !== undefined && config.apiKey.trim() !== "";

  useEffect(() => {
    const node = listRef.current;
    if (node) {
      node.scrollTop = node.scrollHeight;
    }
  }, [messages]);

  useEffect(() => { setDraft(""); setAttachments([]); }, [chatId]);

  const canSend = draft.trim() !== "" && isConfigured && !isStreaming && !attachmentBusy && !historyBusy;

  const handleSend = () => {
    if (!canSend) {
      return;
    }
    onSend(draft, includeNoteContext && currentNoteTitle !== null, attachments);
    setDraft("");
    setAttachments([]);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      handleSend();
    }
  };

  return (
    <aside
      aria-label="AI 助手面板"
      className="flex h-full w-[340px] shrink-0 flex-col border-l border-border bg-rail"
    >
      {/* 头部 */}
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border-subtle px-3">
        <div className="flex items-center gap-1.5">
          <SparklesIcon size={15} className="text-accent" />
          <span className="text-sm font-semibold text-fg">AI 助手</span>
          {config !== undefined && isConfigured ? (
            <span className="rounded-full bg-subtle px-2 py-0.5 text-[10px] text-fg-muted">
              {config.model}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => { onClear(); setShowHistory(false); }}
              disabled={isStreaming || historyBusy || attachmentBusy}
              title="新建对话"
              aria-label="新建对话"
              className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <PlusIcon size={15} />
            </button>
          <button type="button" onClick={() => setShowHistory(!showHistory)} aria-label="历史对话" aria-expanded={showHistory} title="历史对话" className="rounded-md p-1.5 text-fg-muted hover:bg-hover hover:text-fg"><HistoryIcon size={15} /></button>
          <button
            type="button"
            onClick={onClose}
            title="关闭 AI 助手"
            aria-label="关闭 AI 助手"
            className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <XIcon size={15} />
          </button>
        </div>
      </div>

      {/* 未配置提示：单行 + 设置入口，说明文案收进 hover title */}
      {!isConfigured ? (
        <div className="mx-3 mt-3 flex items-center justify-between gap-2 rounded-md border border-accent/30 bg-accent-soft/60 px-2.5 py-1.5 text-xs text-fg-secondary">
          <span
            className="flex min-w-0 items-center gap-1.5"
            title="在偏好设置中填写 DeepSeek 等 OpenAI 兼容接口的 API Key 即可开始使用"
          >
            <SparklesIcon size={13} className="shrink-0 text-accent" />
            <span className="truncate">尚未配置 AI 服务</span>
          </span>
          <button
            type="button"
            onClick={onOpenSettings}
            title="打开偏好设置"
            aria-label="打开偏好设置"
            className="shrink-0 rounded-md p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <SettingsIcon size={14} />
          </button>
        </div>
      ) : null}

      {/* 知识库记忆（R5 透明可控；记忆关闭时区块不渲染） */}
      <MemorySection isConfigured={isConfigured} />

      {historyError && <p role="alert" className="mx-3 mt-2 break-words text-xs text-danger">{historyError}</p>}
      {showHistory && <div className="mx-3 mt-2 shrink-0 rounded-md border border-border bg-elevated p-2">
        <input aria-label="搜索历史对话" value={historyQuery} onChange={(event) => onHistoryQueryChange(event.target.value)} placeholder="搜索对话标题或内容" className="w-full rounded border border-border bg-canvas px-2 py-1.5 text-xs" />
        <div className="scrollable mt-1 max-h-48 overflow-y-auto">{chats.length ? chats.map((chat) => <button key={chat.id} type="button" disabled={isStreaming || historyBusy || attachmentBusy} onClick={() => { onOpenChat(chat.id); setShowHistory(false); }} className={`block w-full rounded px-2 py-1.5 text-left text-xs hover:bg-hover disabled:opacity-50 ${chat.id === chatId ? "text-accent" : "text-fg"}`}><span className="block truncate">{chat.title}</span><span className="text-[10px] text-fg-muted">{formatRelativeTime(chat.updatedAt)} · {chat.messageCount} 条消息</span></button>) : <p className="px-2 py-3 text-xs text-fg-muted">{historyQuery ? "没有匹配的对话" : "暂无历史对话"}</p>}</div>
      </div>}

      {/* 消息列表 */}
      <div
        ref={listRef}
        className="scrollable min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3"
        style={{ scrollbarGutter: "stable" }}
      >
        {messages.length === 0 ? (
          <div className="space-y-3 pt-4 text-center">
            <SparklesIcon size={28} className="mx-auto text-fg-muted/60" />
            <p className="text-xs leading-relaxed text-fg-muted">
              AI 可以检索、创建、修改你的笔记
              <br />
              试试下面的问题：
            </p>
            <div className="space-y-1.5">
              {EMPTY_SUGGESTIONS.map((suggestion) => (
                <button
                  key={suggestion}
                  type="button"
                  disabled={!isConfigured || isStreaming || attachmentBusy}
                  onClick={() => { onSend(suggestion, false, attachments); setAttachments([]); }}
                  className="w-full rounded-md border border-border-subtle bg-elevated px-2.5 py-1.5 text-left text-[11px] text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
                >
                  {suggestion}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((message) => (
            <MessageBubble key={message.id} message={message} onRetryConfigure={onOpenSettings} isActive={isStreaming && message.id === messages[messages.length - 1]?.id} />
          ))
        )}
      </div>

      {/* 输入区 */}
      <div className="shrink-0 border-t border-border-subtle p-2.5">
        <button type="button" onClick={() => setShowPromptTemplates((open) => !open)} aria-expanded={showPromptTemplates} className="mb-2 rounded-md border border-border px-2 py-1 text-xs text-fg-secondary hover:bg-hover hover:text-fg">提示词模板</button>
        {showPromptTemplates && <AiPromptTemplates onClose={() => setShowPromptTemplates(false)} onInsert={(text) => { setDraft((previous) => previous.trim() ? `${previous}\n\n${text}` : text); inputRef.current?.focus(); }} />}
        <AiAttachments notes={notes} resources={resources} attachments={attachments} onChange={setAttachments} onBusyChange={setAttachmentBusy} disabled={isStreaming} />
        {currentNoteTitle !== null ? (
          <label
            className={`mb-2 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
              includeNoteContext
                ? "border-accent/40 bg-accent-soft text-accent"
                : "border-border-subtle bg-subtle text-fg-muted"
            }`}
            title="发送时附带当前打开笔记的正文作为参考上下文"
          >
            <input
              type="checkbox"
              checked={includeNoteContext}
              onChange={(event) => setIncludeNoteContext(event.target.checked)}
              className="h-3 w-3 accent-accent"
            />
            <span className="truncate">附带《{currentNoteTitle}》</span>
          </label>
        ) : null}
        <div className="flex items-end gap-1.5">
          <textarea
            ref={inputRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              isConfigured
                ? "询问或让 AI 操作笔记…（Enter 发送，Shift+Enter 换行）"
                : "请先在偏好设置中填写 API Key"
            }
            aria-label="AI 对话输入"
            rows={2}
            className="min-h-0 flex-1 resize-none rounded-md border border-border bg-canvas px-2.5 py-1.5 text-xs leading-relaxed text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
          />
          {isStreaming ? (
            <button
              type="button"
              onClick={onAbort}
              title="停止生成"
              aria-label="停止生成"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border bg-subtle text-fg-secondary transition-colors hover:bg-hover hover:text-fg"
            >
              <StopIcon size={13} />
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSend}
              disabled={!canSend}
              title="发送"
              aria-label="发送"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-accent text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              <SendIcon size={14} />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
