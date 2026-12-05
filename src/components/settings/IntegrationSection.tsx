import { useEffect, useState } from "react";
import {
  usePicgoConfig,
  usePipelines,
  useSavePicgoConfig,
  useSaveZoteroConfig,
  useTestPicgoConnection,
  useZoteroConfig,
  PICGO_DEFAULT_SERVER_URL,
  ZOTERO_DEFAULT_PORT,
  ZOTERO_PORT_MAX,
  ZOTERO_PORT_MIN,
} from "../../hooks";
import type {
  PicgoConfigInput,
  PicgoPasteImageMode,
  ZoteroConfigInput,
  ZoteroServerStatus,
} from "../../lib/types";
import {
  AlertIcon,
  CheckIcon,
  ChevronDownIcon,
  ImageIcon,
  PlugIcon,
  SpinnerIcon,
} from "../Icons";

interface IntegrationSectionProps {
  /** 弹窗打开中：控制查询开关 */
  isOpen: boolean;
}

type Feedback = { level: "ok" | "error"; text: string } | null;

interface ZoteroDraft {
  enabled: boolean;
  port: number;
  autoRunPipeline: boolean;
  defaultPipelineId: string | null;
}

const EMPTY_DRAFT: ZoteroDraft = {
  enabled: false,
  port: ZOTERO_DEFAULT_PORT,
  autoRunPipeline: true,
  defaultPipelineId: null,
};

/** 图床（PicGo）表单草稿：地址 + 粘贴行为 */
interface PicgoDraft {
  serverUrl: string;
  pasteImageMode: PicgoPasteImageMode;
}

const EMPTY_PICGO_DRAFT: PicgoDraft = {
  serverUrl: PICGO_DEFAULT_SERVER_URL,
  pasteImageMode: "library",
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

/** 集成分区：Zotero 本地接收服务（启用/端口/状态）、自动管道与图床（PicGo）设置。 */
export function IntegrationSection({ isOpen }: IntegrationSectionProps): JSX.Element {
  const configQuery = useZoteroConfig(isOpen);
  const saveMutation = useSaveZoteroConfig();
  const pipelinesQuery = usePipelines(isOpen);
  const picgoQuery = usePicgoConfig(isOpen);
  const picgoSaveMutation = useSavePicgoConfig();
  const picgoTestMutation = useTestPicgoConnection();

  const [draft, setDraft] = useState<ZoteroDraft>(EMPTY_DRAFT);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [picgoDraft, setPicgoDraft] = useState<PicgoDraft>(EMPTY_PICGO_DRAFT);
  /** 测试连接的就地反馈（与保存反馈分开，避免互相覆盖） */
  const [picgoTest, setPicgoTest] = useState<Feedback>(null);

  // 后端配置到达 / 保存成功（缓存回写）后回填表单
  useEffect(() => {
    if (configQuery.data !== undefined) {
      const config = configQuery.data;
      setDraft({
        enabled: config.enabled,
        port: config.port,
        autoRunPipeline: config.autoRunPipeline,
        defaultPipelineId: config.defaultPipelineId,
      });
    }
  }, [configQuery.data]);

  useEffect(() => {
    if (picgoQuery.data !== undefined) {
      const config = picgoQuery.data;
      setPicgoDraft({
        serverUrl: config.serverUrl,
        pasteImageMode: config.pasteImageMode,
      });
    }
  }, [picgoQuery.data]);

  const saved = configQuery.data;
  const picgoSaved = picgoQuery.data;
  const pipelines = pipelinesQuery.data ?? [];

  const isDirty =
    saved !== undefined &&
    (draft.enabled !== saved.enabled ||
      draft.port !== saved.port ||
      draft.autoRunPipeline !== saved.autoRunPipeline ||
      draft.defaultPipelineId !== saved.defaultPipelineId);

  /** 图床草稿与已保存配置是否不一致（决定保存按钮是否携带图床部分） */
  const isPicgoDirty =
    picgoSaved !== undefined &&
    (picgoDraft.serverUrl !== picgoSaved.serverUrl ||
      picgoDraft.pasteImageMode !== picgoSaved.pasteImageMode);

  const isBusy = saveMutation.isPending || picgoSaveMutation.isPending;
  /** 配置未就绪（加载中/加载失败）时表单只读，字段缺失显示缺省占位 */
  const isFormLocked = saved === undefined;
  const isPicgoFormLocked = picgoSaved === undefined;
  const isPortValid =
    Number.isInteger(draft.port) && draft.port >= ZOTERO_PORT_MIN && draft.port <= ZOTERO_PORT_MAX;
  /** 图床地址前端形态校验（完整校验在后端：http(s) URL + 主机名） */
  const isPicgoUrlValid = /^https?:\/\//i.test(picgoDraft.serverUrl.trim());

  const handleSave = async () => {
    setFeedback(null);
    setPicgoTest(null);
    if (!isPortValid) {
      setFeedback({
        level: "error",
        text: `端口需为 ${ZOTERO_PORT_MIN}–${ZOTERO_PORT_MAX} 之间的整数`,
      });
      return;
    }
    if (isPicgoDirty && !isPicgoUrlValid) {
      setFeedback({ level: "error", text: "图床服务器地址需以 http:// 或 https:// 开头" });
      return;
    }
    const input: ZoteroConfigInput = {
      enabled: draft.enabled,
      port: draft.port,
      autoRunPipeline: draft.autoRunPipeline,
      defaultPipelineId: draft.defaultPipelineId,
    };
    try {
      const parts: string[] = [];
      // 各份配置按需保存：只保存有改动的部分（Zotero 保存会热重启监听，无改动不触发）
      if (isDirty) {
        await saveMutation.mutateAsync(input);
        parts.push("集成配置已保存，接收服务已按新配置重启生效");
      }
      if (isPicgoDirty) {
        const picgoInput: PicgoConfigInput = {
          serverUrl: picgoDraft.serverUrl.trim(),
          pasteImageMode: picgoDraft.pasteImageMode,
        };
        await picgoSaveMutation.mutateAsync(picgoInput);
        parts.push("图床配置已保存");
      }
      setFeedback({ level: "ok", text: parts.join("；") || "配置未改动" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "保存集成配置失败";
      setFeedback({ level: "error", text: msg });
    }
  };

  /** 测试 PicGo 连接（用已保存地址；地址有改动需先保存，按钮已禁用） */
  const handlePicgoTest = async () => {
    setPicgoTest(null);
    try {
      const result = await picgoTestMutation.mutateAsync();
      setPicgoTest({
        level: result.ok ? "ok" : "error",
        text: result.ok ? `可达：${result.message}` : result.message,
      });
    } catch (error) {
      setPicgoTest({
        level: "error",
        text: error instanceof Error ? error.message : "测试连接失败",
      });
    }
  };

  const statusMeta = saved !== undefined ? SERVER_STATUS_META[saved.serverStatus] : null;
  /** 实际监听端口（服务端回报的实际值优先，缺省回退配置端口） */
  const effectivePort = saved?.serverPort ?? saved?.port;
  const statusLabel =
    saved !== undefined && saved.serverStatus === "running"
      ? `${statusMeta?.label ?? "运行中"} · 端口 ${effectivePort}`
      : statusMeta?.label ?? "";
  /** title 展开：error 展开失败原因，running 展开监听地址 */
  const statusTitle =
    saved === undefined
      ? undefined
      : saved.serverStatus === "error"
        ? saved.serverMessage ?? "接收服务启动失败"
        : `127.0.0.1:${effectivePort}`;

  return (
    <section className="space-y-3">
      <div className="flex items-center gap-1.5">
        <PlugIcon size={15} className="text-accent" />
        <h3 className="text-sm font-medium text-fg">Zotero 集成</h3>
        {saved?.enabled ? (
          <span className="rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">
            已启用
          </span>
        ) : null}
      </div>
      <p className="text-[11px] text-fg-muted">
        安装 Zotero 插件后，在 Zotero 中右键文献条目即可把元数据与 PDF
        导入到 QYNote；接收服务仅监听本机 127.0.0.1。
      </p>

      {configQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-fg-muted">
          <SpinnerIcon size={13} />
          <span>正在加载集成配置…</span>
        </div>
      ) : null}
      {configQuery.isError ? (
        <p className="break-all text-[11px] text-danger">
          集成配置加载失败：{configQuery.error.message}
        </p>
      ) : null}

      {/* 启用本地接收服务 */}
      <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3">
        <div className="min-w-0">
          <div className="text-xs font-medium text-fg">启用本地接收服务</div>
        </div>
        <div className="min-w-0 space-y-1">
        <input
          type="checkbox"
          checked={draft.enabled}
          disabled={isFormLocked || isBusy}
          onChange={(event) => setDraft((prev) => ({ ...prev, enabled: event.target.checked }))}
          aria-label="启用本地接收服务"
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
            min={ZOTERO_PORT_MIN}
            max={ZOTERO_PORT_MAX}
            step={1}
            value={draft.port}
            disabled={isFormLocked || isBusy}
            onChange={(event) =>
              setDraft((prev) => ({ ...prev, port: Number(event.target.value) }))
            }
            aria-label="本地接收服务监听端口"
            className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 text-center font-mono text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
          />
          <p className={`text-[11px] ${isPortValid ? "text-fg-muted" : "text-danger"}`}>
            {isPortValid
              ? `改动后保存生效（${ZOTERO_PORT_MIN}–${ZOTERO_PORT_MAX}）`
              : `端口需为 ${ZOTERO_PORT_MIN}–${ZOTERO_PORT_MAX} 之间的整数`}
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

      {/* 自动执行默认管道 */}
      <div className="rounded-md border border-border-subtle bg-list px-3 py-2.5">
        <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3">
          <div className="min-w-0">
            <div className="text-xs font-medium text-fg">自动执行默认管道</div>
          </div>
          <div className="min-w-0 space-y-1">
          <input
            type="checkbox"
            checked={draft.autoRunPipeline}
            disabled={isFormLocked || isBusy}
            onChange={(event) => {
              const checked = event.target.checked;
              const suggested = pipelines.find((pipeline) => pipeline.name === "Zotero 文献导入");
              setDraft((prev) => ({ ...prev, autoRunPipeline: checked, defaultPipelineId: prev.defaultPipelineId ?? (checked ? suggested?.id ?? null : null) }));
            }}
            aria-label="自动执行默认管道"
            className="h-3.5 w-3.5 shrink-0 rounded border-border accent-accent"
          />
          <p className="text-[11px] text-fg-muted">
            默认开：导入后自动生成 AI 阅读笔记（需已配置 AI；未选默认管道时用内置「Zotero 文献导入」）；关闭则仅导入 PDF 与元数据笔记
          </p>
          </div>
        </div>
        <div className="mt-2 grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3">
          <span className="shrink-0 text-xs text-fg-secondary">默认管道</span>
          <select
            value={draft.defaultPipelineId ?? ""}
            disabled={isFormLocked || isBusy}
            onChange={(event) =>
              setDraft((prev) => ({
                ...prev,
                defaultPipelineId: event.target.value === "" ? null : event.target.value,
              }))
            }
            aria-label="默认流程管道"
            className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
          >
            <option value="">内置：Zotero 文献导入</option>
            {pipelines.map((pipeline) => (
              <option key={pipeline.id} value={pipeline.id}>
                {pipeline.name}
              </option>
            ))}
          </select>
        </div>
        {pipelines.length === 0 ? (
          <p className="mt-1 text-[11px] text-fg-muted">
            尚无自定义管道：自动执行将使用内置「Zotero 文献导入」
          </p>
        ) : draft.autoRunPipeline && draft.defaultPipelineId === null ? (
          <p className="mt-1 text-[11px] text-fg-muted">
            未选默认管道：使用内置「Zotero 文献导入」
          </p>
        ) : null}
      </div>

      {/* 插件安装引导（折叠行） */}
      <div className="rounded-md border border-border-subtle bg-list">
        <button
          type="button"
          onClick={() => setGuideOpen((prev) => !prev)}
          aria-expanded={guideOpen}
          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[11px] text-fg-secondary transition-colors hover:text-fg"
        >
          <span>插件安装说明（.xpi 由用户按仓库 zotero-plugin/ 自行打包安装）</span>
          <ChevronDownIcon
            size={12}
            className={`shrink-0 transition-transform ${guideOpen ? "rotate-180" : ""}`}
          />
        </button>
        {guideOpen ? (
          <ol className="list-inside list-decimal space-y-1 border-t border-border-subtle px-3 py-2 text-[11px] text-fg-muted">
            <li>按仓库 zotero-plugin/ 目录内的打包脚本生成 qynote-zotero.xpi</li>
            <li>
              Zotero（7–10）→「工具 → 插件」→ 齿轮菜单 →「Install Plugin From
              File…」选择该 .xpi 安装
            </li>
            <li>安装后在 Zotero 文献条目右键菜单出现「导入到 QYNote」</li>
          </ol>
        ) : null}
      </div>

      {/* 图床（PicGo）：本机 PicGo Server 上传与粘贴行为 */}
      <div className="flex items-center gap-1.5">
        <ImageIcon size={15} className="text-accent" />
        <h3 className="text-sm font-medium text-fg">图床（PicGo）</h3>
      </div>
      <p className="text-[11px] text-fg-muted">
        本机运行 PicGo 并在其设置中开启 Server
        后，图片可一键上传图床并把引用替换为云端 URL；本地资源库始终保留底档。
      </p>

      {picgoQuery.isError ? (
        <p className="break-all text-[11px] text-danger">
          图床配置加载失败：{picgoQuery.error.message}
        </p>
      ) : null}

      <div className="space-y-2 rounded-md border border-border-subtle bg-list px-3 py-2.5">
        {/* 服务器地址 + 测试连接 */}
        <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-start gap-3">
          <label htmlFor="picgo-server-address" className="pt-1.5 text-xs font-medium text-fg">服务器地址</label>
          <div className="flex min-w-0 items-center gap-2">
            <input
              id="picgo-server-address"
              type="text"
              value={picgoDraft.serverUrl}
              placeholder={PICGO_DEFAULT_SERVER_URL}
              disabled={isPicgoFormLocked || isBusy}
              onChange={(event) =>
                setPicgoDraft((prev) => ({ ...prev, serverUrl: event.target.value }))
              }
              aria-label="PicGo 服务器地址"
              className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
            />
          <button
            type="button"
            onClick={() => void handlePicgoTest()}
            disabled={
              isPicgoFormLocked || isBusy || isPicgoDirty || picgoTestMutation.isPending
            }
            title={
              isPicgoDirty
                ? "地址已修改，保存后再测试"
                : `测试已保存地址 ${picgoSaved?.serverUrl ?? ""} 的连通性`
            }
            className="shrink-0 rounded-md border border-border px-2.5 py-1.5 text-xs text-fg-secondary transition-colors hover:text-fg disabled:opacity-40"
          >
            {picgoTestMutation.isPending ? "测试中…" : "测试连接"}
          </button>
          </div>
        </div>
        <p
          className={`text-[11px] ${
            isPicgoUrlValid || picgoDraft.serverUrl.trim() === ""
              ? "text-fg-muted"
              : "text-danger"
          }`}
        >
          {isPicgoUrlValid || picgoDraft.serverUrl.trim() === ""
            ? `默认 ${PICGO_DEFAULT_SERVER_URL}；测试连接探测的是已保存的地址`
            : "地址需以 http:// 或 https:// 开头"}
        </p>

        {/* 粘贴图片行为 */}
        <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3">
          <span className="shrink-0 text-xs text-fg-secondary">粘贴图片</span>
          <select
            value={picgoDraft.pasteImageMode}
            disabled={isPicgoFormLocked || isBusy}
            onChange={(event) =>
              setPicgoDraft((prev) => ({
                ...prev,
                pasteImageMode: event.target.value === "upload" ? "upload" : "library",
              }))
            }
            aria-label="粘贴图片行为"
            className="min-w-0 flex-1 rounded-md border border-border bg-elevated px-2 py-1 text-xs text-fg focus:border-accent focus:outline-none disabled:opacity-50"
          >
            <option value="library">存到资源库（默认）</option>
            <option value="upload">直接上传图床</option>
          </select>
        </div>
        <p className="text-[11px] text-fg-muted">
          选择「直接上传图床」时，粘贴截图先入库底档再上传，失败自动回退保留 resource:// 引用
        </p>

        {/* 测试连接就地反馈 */}
        {picgoTest ? (
          <div
            className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs ${
              picgoTest.level === "ok"
                ? "border-success/30 bg-success-soft text-success"
                : "border-danger/30 bg-danger-soft text-danger"
            }`}
          >
            {picgoTest.level === "ok" ? <CheckIcon size={13} /> : <AlertIcon size={13} />}
            <span className="min-w-0 break-all">{picgoTest.text}</span>
          </div>
        ) : null}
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
          保存后接收服务按新配置热重启（改端口旧端口立即失效）；图床配置保存后立即生效。
        </span>
        <button
          type="button"
          disabled={isBusy || (!isDirty && !isPicgoDirty) || !isPortValid}
          onClick={() => void handleSave()}
          className="shrink-0 rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {isBusy ? "保存中…" : "保存"}
        </button>
      </div>
    </section>
  );
}
