import { useEffect, useState } from "react";
import {
  useSaveSyncConfig,
  useSyncConfig,
  useSyncNow,
  useSyncProgress,
  useSyncStatus,
  useTestSyncConnection,
} from "../../hooks";
import { formatFullLocalTime, formatRelativeTime } from "../../lib/format";
import type {
  ConflictStrategy,
  SaveSyncConfigInput,
  SyncConfigInput,
  SyncStage,
  ResourceSyncCategory,
  ResourceSyncRules,
} from "../../lib/types";
import { AlertIcon, CheckIcon, ChevronDownIcon, RefreshIcon, SpinnerIcon } from "../Icons";

interface SyncSectionProps {
  /** 弹窗打开中：控制查询开关 */
  isOpen: boolean;
}

type Feedback = { level: "ok" | "error"; text: string } | null;
/** 附件类目：可配置启用与大小上限 */
const RESOURCE_CATEGORIES: [ResourceSyncCategory, string][] = [
  ["document", "文档"], ["image", "图片"], ["audio", "音频"],
  ["video", "视频"], ["archive", "压缩包"], ["other", "其他"],
];
/** 网页收藏（`<id>.web` 载体文件）固定启用且不受大小上限约束（D13），单独渲染 */
const WEB_CATEGORY_KEY: ResourceSyncCategory = "web";
const DEFAULT_RULES = Object.fromEntries(
  [...RESOURCE_CATEGORIES.map(([key]) => key), WEB_CATEGORY_KEY].map((key) => [key, { enabled: true, maxSizeMb: 0 }]),
) as ResourceSyncRules;

const CONFLICT_STRATEGY_OPTIONS: {
  value: ConflictStrategy;
  label: string;
  hint: string;
}[] = [
  {
    value: "preserveCopy",
    label: "保留副本",
    hint: "两端同时修改同一路径时，落败版本另存为冲突副本笔记，内容不丢失",
  },
  {
    value: "latestWins",
    label: "最新覆盖",
    hint: "两端同时修改同一路径时，直接以修改时间较新的一方覆盖另一方",
  },
];

const STAGE_LABELS: Record<SyncStage, string> = {
  compare: "对比差异",
  upload: "上传变更",
  download: "下载变更",
  reconcile: "调和元数据",
  done: "完成",
  error: "同步失败",
};

const ACTION_LABELS: Record<string, string> = {
  upload: "上传",
  download: "下载",
  conflict: "冲突",
  delete: "删除",
};

interface SyncDraft {
  endpoint: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secret: string;
  conflictStrategy: ConflictStrategy;
  autoSyncMinutes: number;
  resourceSyncRules: ResourceSyncRules;
}

const EMPTY_DRAFT: SyncDraft = {
  endpoint: "",
  bucket: "",
  prefix: "",
  accessKeyId: "",
  secret: "",
  conflictStrategy: "preserveCopy",
  autoSyncMinutes: 10,
  resourceSyncRules: DEFAULT_RULES,
};

/** 同步分区：S3 兼容对象存储配置、测试连接与同步状态/报告。 */
export function SyncSection({ isOpen }: SyncSectionProps): JSX.Element {
  const configQuery = useSyncConfig(isOpen);
  const statusQuery = useSyncStatus(isOpen);
  const saveMutation = useSaveSyncConfig();
  const testMutation = useTestSyncConnection();
  const syncNowMutation = useSyncNow();
  const progress = useSyncProgress();

  const [draft, setDraft] = useState<SyncDraft>(EMPTY_DRAFT);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);

  // 后端配置到达 / 保存成功后回填表单（含清空 sk 输入）
  useEffect(() => {
    if (configQuery.data !== undefined) {
      const config = configQuery.data;
      setDraft({
        endpoint: config.endpoint,
        bucket: config.bucket,
        prefix: config.prefix,
        accessKeyId: config.accessKeyId,
        secret: "",
        conflictStrategy: config.conflictStrategy,
        autoSyncMinutes: config.autoSyncMinutes,
        resourceSyncRules: { ...DEFAULT_RULES, ...config.resourceSyncRules },
      });
    }
  }, [configQuery.data]);

  const saved = configQuery.data;
  const status = statusQuery.data;
  const isConfigured = saved?.configured ?? false;
  const isRunning = status?.running ?? false;

  const isBusy = saveMutation.isPending || testMutation.isPending;
  const trimmedSecret = draft.secret.trim();
  const isDirty =
    saved !== undefined &&
    (draft.endpoint.trim() !== saved.endpoint ||
      draft.bucket.trim() !== saved.bucket ||
      draft.prefix.trim() !== saved.prefix ||
      draft.accessKeyId.trim() !== saved.accessKeyId ||
      draft.conflictStrategy !== saved.conflictStrategy ||
      draft.autoSyncMinutes !== saved.autoSyncMinutes ||
      JSON.stringify(draft.resourceSyncRules) !== JSON.stringify({ ...DEFAULT_RULES, ...saved.resourceSyncRules }) ||
      trimmedSecret !== "");

  const buildConfigInput = (): SyncConfigInput => ({
    endpoint: draft.endpoint.trim(),
    bucket: draft.bucket.trim(),
    prefix: draft.prefix.trim(),
    accessKeyId: draft.accessKeyId.trim(),
    conflictStrategy: draft.conflictStrategy,
    resourceSyncRules: draft.resourceSyncRules,
    autoSyncMinutes: Number.isFinite(draft.autoSyncMinutes) && draft.autoSyncMinutes > 0
      ? Math.floor(draft.autoSyncMinutes)
      : 0,
  });

  const handleSave = async () => {
    setFeedback(null);
    try {
      const input: SaveSyncConfigInput = {
        config: buildConfigInput(),
        // 空 = 保持原值不变（清除场景 v1 不提供入口）
        secret: trimmedSecret === "" ? null : trimmedSecret,
      };
      await saveMutation.mutateAsync(input);
      setFeedback({ level: "ok", text: "同步配置已保存" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "保存同步配置失败";
      setFeedback({ level: "error", text: msg });
    }
  };

  const handleTest = async () => {
    setFeedback(null);
    try {
      // 测试针对已保存配置执行：先保存当前表单（含新输入的 sk）再测试
      const input: SaveSyncConfigInput = {
        config: buildConfigInput(),
        secret: trimmedSecret === "" ? null : trimmedSecret,
      };
      await saveMutation.mutateAsync(input);
      const result = await testMutation.mutateAsync();
      setFeedback({ level: result.ok ? "ok" : "error", text: result.message });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "连接测试失败";
      setFeedback({ level: "error", text: msg });
    }
  };

  const handleSyncNow = async () => {
    setFeedback(null);
    try {
      await syncNowMutation.mutateAsync();
      setFeedback({ level: "ok", text: "同步已开始，可在下方查看进度与结果" });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "触发同步失败";
      setFeedback({ level: "error", text: msg });
    }
  };

  const lastRun = status?.lastRun ?? null;
  const report = lastRun?.report ?? null;
  const hasDetails = report !== null && report.details.length > 0;

  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <RefreshIcon size={15} className="text-accent" />
          <h3 className="text-base font-semibold text-fg">跨设备同步</h3>
          {saved ? (
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                isConfigured ? "bg-accent-soft text-accent" : "bg-subtle text-fg-secondary"
              }`}
            >
              {isConfigured ? "已配置" : "未配置"}
            </span>
          ) : null}
          {isRunning ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent">
              <SpinnerIcon size={10} />
              同步中
            </span>
          ) : null}
        </div>
      </div>

      {/* 引导文案：未配置时详细说明双向同步语义与冲突策略 */}
      {isConfigured ? (
        <p className="text-[11px] text-fg-muted">
          笔记与资料会与云端对象存储双向同步（本地库数据库不参与同步，元数据由同步清单自动调和）。
        </p>
      ) : (
        <div className="space-y-1 rounded-md border border-border-subtle bg-list px-3 py-2.5">
          <p className="text-xs text-fg">
            还没有配置云同步。配置一个 S3 兼容对象存储（默认面向阿里云
            OSS）后，本机的笔记与资料将和云端双向同步：本地新增/修改会上传，云端变更会下载入库。
          </p>
          <p className="text-[11px] text-fg-muted">
            两台设备同时改动同一条笔记时按冲突策略处理：默认「保留副本」会把两个版本都留在本机，不会丢内容。
          </p>
        </div>
      )}

      {/* 配置表单 */}
      {configQuery.isLoading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-fg-muted">
          <SpinnerIcon size={13} />
          <span>正在加载同步配置…</span>
        </div>
      ) : (
        <div className="settings-sync-form space-y-3">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-fg">服务地址（Endpoint）</span>
            <input
              type="text"
              value={draft.endpoint}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, endpoint: event.target.value }))
              }
              placeholder="oss-cn-beijing.aliyuncs.com"
              aria-label="对象存储服务地址"
              autoComplete="off"
              className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
            />
          </label>

          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg">存储桶（Bucket）</span>
              <input
                type="text"
                value={draft.bucket}
                onChange={(event) => setDraft((prev) => ({ ...prev, bucket: event.target.value }))}
                placeholder="my-note-bucket"
                aria-label="存储桶名称"
                autoComplete="off"
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg">路径前缀（可选）</span>
              <input
                type="text"
                value={draft.prefix}
                onChange={(event) => setDraft((prev) => ({ ...prev, prefix: event.target.value }))}
                placeholder="留空使用桶根目录"
                aria-label="对象键路径前缀"
                autoComplete="off"
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg">AccessKeyId</span>
              <input
                type="text"
                value={draft.accessKeyId}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, accessKeyId: event.target.value }))
                }
                placeholder="LTAI…"
                aria-label="对象存储 AccessKeyId"
                autoComplete="off"
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-fg">AccessKeySecret</span>
              <input
                type="password"
                value={draft.secret}
                onChange={(event) => setDraft((prev) => ({ ...prev, secret: event.target.value }))}
                placeholder={saved?.hasSecret ? "已保存，留空保持不变" : "输入 AccessKeySecret"}
                aria-label="对象存储 AccessKeySecret"
                autoComplete="new-password"
                className="w-full rounded-md border border-border bg-canvas px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-muted focus:border-accent focus:outline-none"
              />
            </label>
          </div>

          <div className="space-y-1.5">
            <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3">
              <span className="text-xs font-medium text-fg">冲突策略</span>
              <div
                role="group"
                aria-label="同步冲突策略"
                className="inline-flex w-fit max-w-full flex-wrap rounded-md border border-border bg-subtle p-0.5"
              >
                {CONFLICT_STRATEGY_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() =>
                      setDraft((prev) => ({ ...prev, conflictStrategy: option.value }))
                    }
                    className={`rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors ${
                      draft.conflictStrategy === option.value
                        ? "bg-elevated text-fg shadow-sm"
                        : "text-fg-muted hover:text-fg"
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] gap-3"><span /><p className="text-[11px] text-fg-muted">
              {
                CONFLICT_STRATEGY_OPTIONS.find(
                  (option) => option.value === draft.conflictStrategy,
                )?.hint
              }
            </p></div>
          </div>

          <label className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3">
            <span className="shrink-0 text-xs font-medium text-fg">自动同步间隔</span>
            <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-fg-muted">
              每
              <input
                type="number"
                min={0}
                step={1}
                value={draft.autoSyncMinutes}
                onChange={(event) =>
                  setDraft((prev) => ({
                    ...prev,
                    autoSyncMinutes: Number(event.target.value),
                  }))
                }
                aria-label="自动同步间隔分钟数"
                className="w-16 rounded-md border border-border bg-canvas px-2 py-1 text-center font-mono text-xs text-fg focus:border-accent focus:outline-none"
              />
              分钟（0 = 关闭自动同步）
            </span>
          </label>

          <fieldset className="space-y-2 rounded-md border border-border p-3">
            <legend className="px-1 text-xs font-medium text-fg">资料同步</legend>
            <p className="text-[11px] text-fg-muted">按类别设置双向同步；大小上限为 0 表示不限制。旧清单缺少大小时，有上限的文件会暂时跳过。</p>
            {RESOURCE_CATEGORIES.map(([key, label]) => (
              <div key={key} className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3 text-xs text-fg">
                <span>{label}</span>
                <div className="flex min-w-0 flex-wrap items-center gap-3">
                  <input type="checkbox" aria-label={`同步${label}`} checked={draft.resourceSyncRules[key].enabled}
                    onChange={(event) => setDraft((prev) => ({ ...prev, resourceSyncRules: { ...prev.resourceSyncRules, [key]: { ...prev.resourceSyncRules[key], enabled: event.target.checked } } }))} />
                <label className="flex items-center gap-1 text-fg-muted">
                  上限
                  <input type="number" min={0} step={1} max={4294967295} aria-label={`${label}同步大小上限 MB`}
                    value={draft.resourceSyncRules[key].maxSizeMb}
                    onChange={(event) => setDraft((prev) => ({ ...prev, resourceSyncRules: { ...prev.resourceSyncRules, [key]: { ...prev.resourceSyncRules[key], maxSizeMb: Math.min(4294967295, Math.max(0, Math.floor(Number(event.target.value) || 0))) } } }))}
                    className="w-20 rounded-md border border-border bg-canvas px-2 py-1 text-fg" /> MB
                </label>
                </div>
              </div>
            ))}
            <div className="grid grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] items-center gap-3 text-xs text-fg">
              <span>网页</span>
              <div className="flex min-w-0 flex-wrap items-center gap-3">
                <input type="checkbox" aria-label="同步网页" checked disabled />
                <span className="text-fg-muted">固定同步，不限制大小</span>
              </div>
            </div>
          </fieldset>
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

          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleTest()}
              className="rounded-md border border-border bg-subtle px-2.5 py-1 text-xs font-medium text-fg-secondary transition-colors hover:bg-hover hover:text-fg disabled:opacity-40"
            >
              {testMutation.isPending ? <SpinnerIcon size={12} /> : null}
              <span>{testMutation.isPending ? "测试中…" : "测试连接"}</span>
            </button>
            <button
              type="button"
              disabled={isBusy || !isDirty}
              onClick={() => void handleSave()}
              className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {saveMutation.isPending ? "保存中…" : "保存"}
            </button>
          </div>
          <p className="text-[11px] text-fg-muted">
            测试连接会先保存当前表单，再校验凭据与桶可达；Secret 仅写入本地库，不会回传显示。
          </p>
        </div>
      )}

      <hr className="border-border-subtle" />

      {/* 已配置态：同步状态与最近报告 */}
      {!isConfigured ? (
        <p className="text-[11px] text-fg-muted">保存配置后，这里会显示同步状态与最近一次报告。</p>
      ) : (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-fg-secondary">
              {lastRun ? (
                <>
                  上次同步：
                  <span title={formatFullLocalTime(lastRun.finishedAt)}>
                    {formatRelativeTime(lastRun.finishedAt)}
                  </span>
                </>
              ) : (
                "尚未同步过"
              )}
            </span>
            <button
              type="button"
              disabled={isRunning || syncNowMutation.isPending}
              onClick={() => void handleSyncNow()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {isRunning || syncNowMutation.isPending ? <SpinnerIcon size={12} /> : null}
              <span>
                {isRunning
                  ? "同步中…"
                  : syncNowMutation.isPending
                    ? "启动中…"
                    : "立即同步"}
              </span>
            </button>
          </div>

          {/* 运行中：阶段进度文案 */}
          {isRunning ? (
            <div className="flex items-center gap-1.5 rounded-md border border-border-subtle bg-list px-2.5 py-1.5 text-xs text-fg-secondary">
              <SpinnerIcon size={12} className="text-accent" />
              <span>
                {progress !== null ? (
                  <>
                    {STAGE_LABELS[progress.stage]}：{progress.detail}
                  </>
                ) : (
                  "正在准备同步…"
                )}
              </span>
            </div>
          ) : null}

          {/* 最近报告 */}
          {report ? (
            <div className="rounded-md border border-border-subtle bg-list px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-fg-secondary">
                  上传 {report.uploaded} · 下载 {report.downloaded} · 冲突 {report.conflicts} ·
                  删除 {report.deleted}
                </span>
                {hasDetails ? (
                  <button
                    type="button"
                    onClick={() => setDetailsOpen((prev) => !prev)}
                    aria-expanded={detailsOpen}
                    className="inline-flex items-center gap-1 text-fg-muted transition-colors hover:text-accent"
                  >
                    <ChevronDownIcon
                      size={12}
                      className={`transition-transform ${detailsOpen ? "rotate-180" : ""}`}
                    />
                    <span>明细（{report.details.length}）</span>
                  </button>
                ) : (
                  <span className="text-[11px] text-fg-muted">
                    {report.details.length === 0 ? "本次无变更" : null}
                  </span>
                )}
              </div>
              {detailsOpen && hasDetails ? (
                <ul className="mt-2 max-h-44 space-y-1 overflow-y-auto scrollable">
                  {report.details.map((detail, index) => (
                    <li
                      key={`${detail.path}-${index}`}
                      className="flex min-w-0 items-center gap-1.5 text-[11px]"
                    >
                      <span
                        className={`shrink-0 rounded px-1 py-0.5 font-medium ${
                          detail.action === "conflict"
                            ? "bg-warning-soft text-warning"
                            : detail.action === "delete"
                              ? "bg-danger-soft text-danger"
                              : "bg-accent-soft text-accent"
                        }`}
                      >
                        {ACTION_LABELS[detail.action] ?? detail.action}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono" title={detail.path}>
                        {detail.path}
                      </span>
                      {detail.note ? (
                        <span className="shrink-0 text-fg-muted" title={detail.note}>
                          {detail.note}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
