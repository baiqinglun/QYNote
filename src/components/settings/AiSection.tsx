import { useEffect, useState } from "react";
import { useAiConfig, useAiMemory, useSaveAiConfig } from "../../hooks";
import { api } from "../../lib/api";
import type { AiConfig } from "../../lib/types";
import { AlertIcon, CheckIcon, SparklesIcon, SpinnerIcon } from "../Icons";

interface AiSectionProps {
  /** 弹窗打开中：控制查询开关 */
  isOpen: boolean;
}

type Feedback = { level: "ok" | "error"; text: string } | null;

/** AI 分区：连接配置、测试连接与知识库记忆开关。 */
export function AiSection({ isOpen }: AiSectionProps): JSX.Element {
  const aiConfigQuery = useAiConfig(isOpen);
  const saveAiMutation = useSaveAiConfig();
  const memoryState = useAiMemory(isOpen);

  const [aiDraft, setAiDraft] = useState<AiConfig>({ apiKey: "", baseUrl: "", model: "" });
  const [aiSaved, setAiSaved] = useState<AiConfig>({ apiKey: "", baseUrl: "", model: "" });
  const [aiTesting, setAiTesting] = useState(false);
  const [aiTestModels, setAiTestModels] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<Feedback>(null);

  useEffect(() => {
    if (aiConfigQuery.data !== undefined) {
      setAiDraft(aiConfigQuery.data);
      setAiSaved(aiConfigQuery.data);
    }
  }, [aiConfigQuery.data]);

  const isAiDirty = JSON.stringify(aiDraft) !== JSON.stringify(aiSaved);
  const isAiBusy = saveAiMutation.isPending || aiTesting;

  const handleSaveAi = async () => {
    setFeedback(null);
    try {
      const saved = await saveAiMutation.mutateAsync(aiDraft);
      setAiSaved(saved);
      setFeedback({ level: "ok", text: "AI 配置已保存" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "保存 AI 配置失败";
      setFeedback({ level: "error", text: msg });
    }
  };

  const handleTestAi = async () => {
    setFeedback(null);
    setAiTesting(true);
    try {
      // 测试使用当前表单配置：先保存（含校验）再连接 /models
      const saved = await saveAiMutation.mutateAsync(aiDraft);
      setAiSaved(saved);
      const result = await api.testAiConnection();
      setAiTestModels(result.models);
      setFeedback({ level: result.ok ? "ok" : "error", text: result.message });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "连接测试失败";
      setFeedback({ level: "error", text: msg });
    } finally {
      setAiTesting(false);
    }
  };

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <SparklesIcon size={15} className="text-accent" />
          <h3 className="text-sm font-medium text-fg">AI 助手</h3>
          {aiSaved.apiKey.trim() !== "" ? (
            <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">
              已配置
            </span>
          ) : null}
        </div>
      </div>
      <p className="text-[11px] text-fg-muted">
        默认对接 DeepSeek 官方接口，也支持任意 OpenAI 兼容服务（如本地 Ollama：
        http://127.0.0.1:11434/v1）。API Key 保存在本地库中。
      </p>

      <label className="block space-y-1">
        <span className="text-xs font-medium text-fg">API Key</span>
        <input
          type="password"
          value={aiDraft.apiKey}
          onChange={(event) => setAiDraft((prev) => ({ ...prev, apiKey: event.target.value }))}
          placeholder="sk-…"
          aria-label="AI 服务 API Key"
          autoComplete="off"
          className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
        />
      </label>

      <div className="grid grid-cols-2 gap-2">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-fg">接口地址</span>
          <input
            type="text"
            value={aiDraft.baseUrl}
            onChange={(event) => setAiDraft((prev) => ({ ...prev, baseUrl: event.target.value }))}
            placeholder="https://api.deepseek.com"
            aria-label="AI 接口地址"
            className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-fg">模型</span>
          <input
            type="text"
            value={aiDraft.model}
            onChange={(event) => setAiDraft((prev) => ({ ...prev, model: event.target.value }))}
            placeholder="deepseek-chat"
            aria-label="AI 模型名称"
            list="ai-model-options"
            className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
          />
          <datalist id="ai-model-options">
            {aiTestModels.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </label>
      </div>

      {/* 知识库记忆开关（关闭后：不追加变更记录、不注入 AI 上下文） */}
      <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-fg">知识库记忆</div>
        </div>
        <div className="min-w-0 space-y-1">
        <input
          type="checkbox"
          checked={memoryState.overview?.enabled ?? false}
          disabled={memoryState.overview === undefined || memoryState.isSetEnabledPending}
          onChange={(event) => memoryState.setEnabled(event.target.checked)}
          aria-label="启用知识库记忆"
          className="h-3.5 w-3.5 rounded border-border accent-accent"
        />
          <p className="mt-0.5 text-[11px] text-fg-muted">
            记录笔记变更到库内 ai-memory 文件夹，并在 AI 会话中注入记忆上下文
          </p>
          {memoryState.setEnabledError !== null ? (
            <p className="mt-1 break-all text-[11px] text-danger">{memoryState.setEnabledError}</p>
          ) : null}
        </div>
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
          测试连接会先保存当前表单，再请求服务的模型列表。
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={isAiBusy}
            onClick={() => void handleTestAi()}
            className="rounded-md border border-border bg-subtle px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
          >
            {aiTesting ? <SpinnerIcon size={12} /> : null}
            <span>{aiTesting ? "测试中…" : "测试连接"}</span>
          </button>
          <button
            type="button"
            disabled={isAiBusy || !isAiDirty}
            onClick={() => void handleSaveAi()}
            className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
          >
            {saveAiMutation.isPending ? "保存中…" : "保存"}
          </button>
        </div>
      </div>
    </section>
  );
}
