import { useEffect, useRef, useState } from "react";
import {
  MCP_DEFAULT_PORT,
  MCP_PORT_MAX,
  MCP_PORT_MIN,
  useMcpConfig,
  useSaveMcpConfig,
} from "../../hooks";
import type { McpConfigInput, ZoteroServerStatus } from "../../lib/types";
import { AlertIcon, CheckIcon, LinkIcon, SpinnerIcon } from "../Icons";

interface McpSectionProps {
  /** 弹窗打开中：控制查询开关 */
  isOpen: boolean;
}

type Feedback = { level: "ok" | "error"; text: string } | null;

/** MCP 服务表单草稿：启用开关 + 端口 */
interface McpDraft {
  enabled: boolean;
  port: number;
}

const EMPTY_MCP_DRAFT: McpDraft = {
  enabled: false,
  port: MCP_DEFAULT_PORT,
};

/** 服务状态徽标（running=绿 / stopped=灰 / error=红，详情走 title 展开） */
const SERVER_STATUS_META: Record<
  ZoteroServerStatus,
  { label: string; dot: string; badge: string }
> = {
  running: {
    label: "运行中",
    dot: "bg-success",
    badge: "bg-success-soft text-success",
  },
  stopped: {
    label: "已停止",
    dot: "bg-fg-muted",
    badge: "bg-subtle text-fg-secondary",
  },
  error: {
    label: "启动失败",
    dot: "bg-danger",
    badge: "bg-danger-soft text-danger",
  },
};

/** MCP 分区：外部 AI 客户端只读查询本地资料（Streamable HTTP，仅绑定 127.0.0.1）。 */
export function McpSection({ isOpen }: McpSectionProps): JSX.Element {
  const mcpQuery = useMcpConfig(isOpen);
  const saveMutation = useSaveMcpConfig();

  const [draft, setDraft] = useState<McpDraft>(EMPTY_MCP_DRAFT);
  const [feedback, setFeedback] = useState<Feedback>(null);
  /** 连接地址复制成功反馈（2 秒后自动复原） */
  const [urlCopied, setUrlCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (mcpQuery.data !== undefined) {
      setDraft({
        enabled: mcpQuery.data.enabled,
        port: mcpQuery.data.port,
      });
    }
  }, [mcpQuery.data]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const saved = mcpQuery.data;
  const isDirty =
    saved !== undefined && (draft.enabled !== saved.enabled || draft.port !== saved.port);
  const isBusy = saveMutation.isPending;
  const isFormLocked = saved === undefined;
  const isPortValid =
    Number.isInteger(draft.port) && draft.port >= MCP_PORT_MIN && draft.port <= MCP_PORT_MAX;

  /** 连接地址（展示已生效端口：实际监听端口优先，未加载时回退草稿端口） */
  const mcpUrl = `http://127.0.0.1:${saved?.serverPort ?? saved?.port ?? draft.port}/mcp`;

  const statusMeta = saved !== undefined ? SERVER_STATUS_META[saved.serverStatus] : null;
  const effectivePort = saved?.serverPort ?? saved?.port;
  const statusLabel =
    saved !== undefined && saved.serverStatus === "running"
      ? `${statusMeta?.label ?? "运行中"} · 端口 ${effectivePort}`
      : statusMeta?.label ?? "";
  const statusTitle =
    saved === undefined
      ? undefined
      : saved.serverStatus === "error"
        ? saved.serverMessage ?? "MCP 服务启动失败"
        : `127.0.0.1:${effectivePort}`;

  const handleSave = async () => {
    setFeedback(null);
    if (!isPortValid) {
      setFeedback({
        level: "error",
        text: `MCP 端口需为 ${MCP_PORT_MIN}–${MCP_PORT_MAX} 之间的整数`,
      });
      return;
    }
    const input: McpConfigInput = {
      enabled: draft.enabled,
      port: draft.port,
    };
    try {
      await saveMutation.mutateAsync(input);
      setFeedback({ level: "ok", text: "MCP 服务配置已保存，服务已按新配置重启生效" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "保存 MCP 配置失败";
      setFeedback({ level: "error", text: msg });
    }
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setUrlCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => setUrlCopied(false), 2000);
    } catch {
      setUrlCopied(false);
    }
  };

  return (
    <section className="space-y-3">
      <div className="flex items-center gap-1.5">
        <LinkIcon size={15} className="text-accent" />
        <h3 className="text-sm font-medium text-fg">MCP 服务</h3>
        {saved?.enabled ? (
          <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">
            已启用
          </span>
        ) : null}
      </div>
      <p className="text-[11px] text-fg-muted">
        开启后，支持 MCP（Streamable HTTP）的外部 AI
        客户端可只读检索本地笔记、标签与资料库（含 PDF 文本抽取）；工具全部只读，不会修改笔记。
      </p>

      {mcpQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-fg-muted">
          <SpinnerIcon size={13} />
          <span>正在加载 MCP 配置…</span>
        </div>
      ) : null}
      {mcpQuery.isError ? (
        <p className="break-all text-[11px] text-danger">
          MCP 配置加载失败：{mcpQuery.error.message}
        </p>
      ) : null}

      {/* 启用 MCP 服务 */}
      <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-fg">启用 MCP 服务</div>
        </div>
        <div className="min-w-0 space-y-1">
        <input
          type="checkbox"
          checked={draft.enabled}
          disabled={isFormLocked || isBusy}
          onChange={(event) => setDraft((prev) => ({ ...prev, enabled: event.target.checked }))}
          aria-label="启用 MCP 服务"
          className="h-3.5 w-3.5 rounded border-border accent-accent"
        />
          <p className="mt-0.5 text-[11px] text-fg-muted">
            关闭后端口立即释放；应用退出时自然回收
          </p>
        </div>
      </div>

      {/* 端口 + 服务状态 */}
      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-fg">监听端口</span>
          <input
            type="number"
            min={MCP_PORT_MIN}
            max={MCP_PORT_MAX}
            step={1}
            value={draft.port}
            disabled={isFormLocked || isBusy}
            onChange={(event) =>
              setDraft((prev) => ({ ...prev, port: Number(event.target.value) }))
            }
            aria-label="MCP 服务监听端口"
            className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 text-center font-mono text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
          />
          <p className={`text-[11px] ${isPortValid ? "text-fg-muted" : "text-danger"}`}>
            {isPortValid
              ? `改动后保存生效（${MCP_PORT_MIN}–${MCP_PORT_MAX}）`
              : `端口需为 ${MCP_PORT_MIN}–${MCP_PORT_MAX} 之间的整数`}
          </p>
        </label>
        <div className="block space-y-1">
          <span className="text-xs font-medium text-fg">服务状态</span>
          <div className="flex min-h-[30px] items-center">
            {saved !== undefined && statusMeta !== null ? (
              <span
                title={statusTitle}
                className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium ${statusMeta.badge}`}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusMeta.dot}`} />
                {statusLabel}
              </span>
            ) : (
              <span className="text-[11px] text-fg-muted">—</span>
            )}
          </div>
          <p className="text-[11px] text-fg-muted">状态在保存重启后刷新</p>
        </div>
      </div>

      {/* 连接地址 + 一键复制 */}
      <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3">
        <span className="text-xs font-medium text-fg">连接地址</span>
        <div className="min-w-0 space-y-1">
        <div className="flex items-end gap-2">
          <code
            title={mcpUrl}
            className="min-w-0 flex-1 truncate rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg-secondary"
          >
            {mcpUrl}
          </code>
          <button
            type="button"
            onClick={() => void handleCopyUrl()}
            className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-xs text-fg-secondary transition-colors hover:text-fg"
          >
            {urlCopied ? "已复制" : "复制"}
          </button>
        </div>
        <p className="text-[11px] text-fg-muted">
          仅本机可访问；外部 AI 客户端按 MCP（Streamable HTTP）方式添加此地址；勿将端口暴露到公网
        </p>
        </div>
      </div>

      {/* 只读工具一览 */}
      <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3">
        <span className="text-xs font-medium text-fg">已开放只读工具</span>
        <ul className="min-w-0 space-y-0.5 break-words font-mono text-[11px] text-fg-muted">
          <li>search_notes — 按关键词或标签搜索笔记</li>
          <li>read_note — 读取指定笔记全文与属性</li>
          <li>list_resources — 浏览本地资料库文件</li>
          <li>read_resource_text — 抽取 PDF / 文本资料内容</li>
          <li>list_tags — 获取全库标签及使用计数</li>
        </ul>
      </div>

      {feedback ? (
        <div
          className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs ${
            feedback.level === "ok"
              ? "border-success/30 bg-success-soft text-success"
              : "border-danger/30 bg-danger-soft text-danger"
          }`}
        >
          {feedback.level === "ok" ? <CheckIcon size={13} /> : <AlertIcon size={13} />}
          <span className="min-w-0 break-all">{feedback.text}</span>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-fg-muted">
          保存后 MCP 服务按新配置热重启（改端口旧端口立即失效）。
        </span>
        <button
          type="button"
          disabled={isBusy || !isDirty || !isPortValid}
          onClick={() => void handleSave()}
          className="shrink-0 rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {isBusy ? "保存中…" : "保存"}
        </button>
      </div>
    </section>
  );
}
