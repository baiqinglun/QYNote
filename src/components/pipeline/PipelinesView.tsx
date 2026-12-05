import { useState } from "react";
import { useDeletePipeline, type usePipelines } from "../../hooks";
import type { PipelineDef } from "../../lib/types";
import { ConfirmDialog } from "../ConfirmDialog";
import { EditIcon, PanelLeftIcon, PipelineIcon, PlusIcon, TrashIcon } from "../Icons";
import { PipelineBuilderDialog } from "./PipelineBuilderDialog";
import { PIPELINE_STEP_LABELS } from "./stepMeta";

interface PipelinesViewProps {
  query: ReturnType<typeof usePipelines>;
  busy: boolean;
  isFocusMode: boolean;
  onToggleFocusMode: () => void;
  onRun: (id: string) => void;
  onDeleted: (id: string) => void;
}

export function PipelinesView({
  query, busy, isFocusMode, onToggleFocusMode, onRun, onDeleted,
}: PipelinesViewProps): JSX.Element {
  const [editor, setEditor] = useState<{ pipeline: PipelineDef | null } | null>(null);
  const [target, setTarget] = useState<PipelineDef | null>(null);
  const deletion = useDeletePipeline();
  const iconButton = "rounded-md p-2 text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40";

  function confirmDeletion(pipeline: PipelineDef) {
    if (busy) return;
    deletion.reset();
    setTarget(pipeline);
  }

  function remove() {
    if (!target || busy || deletion.isPending) return;
    deletion.mutate(target.id, {
      onSuccess: () => {
        onDeleted(target.id);
        setTarget(null);
      },
    });
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-border-subtle px-4 py-3">
        <button type="button" className={iconButton} onClick={onToggleFocusMode}
          aria-label={isFocusMode ? "展开侧栏" : "收起侧栏"}>
          <PanelLeftIcon size={16} />
        </button>
        <h1 className="flex-1 text-base font-semibold text-fg">管道</h1>
        <button type="button" onClick={() => setEditor({ pipeline: null })}
          className="inline-flex items-center gap-1 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg">
          <PlusIcon size={14} />新建管道
        </button>
      </header>
      <div className="scrollable flex-1 overflow-y-auto p-5">
        {query.isLoading ? <p role="status" className="text-sm text-fg-muted">正在加载管道…</p>
          : query.isError ? (
            <div role="alert" className="text-sm text-danger">
              {query.error.message}
              <button type="button" onClick={() => void query.refetch()} className="ml-2 text-accent">重试</button>
            </div>
          ) : !query.data?.length ? <p className="text-sm text-fg-muted">暂无管道。</p> : (
            <ul className="mx-auto max-w-5xl divide-y divide-border-subtle rounded-lg border border-border bg-elevated">
              {query.data.map((pipeline) => (
                <li key={pipeline.id} className="flex flex-wrap items-center gap-3 px-4 py-3"
                  onContextMenu={(event) => {
                    event.preventDefault();
                    confirmDeletion(pipeline);
                  }}>
                  <PipelineIcon size={18} className="shrink-0 text-accent" />
                  <div className="min-w-0 flex-1 basis-44">
                    <h2 className="break-words text-sm font-medium text-fg">{pipeline.name}</h2>
                    <p className="mt-1 text-xs leading-5 text-fg-secondary">
                      {pipeline.steps.map((step) => PIPELINE_STEP_LABELS[step.type]).join(" → ")}
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button type="button" disabled={busy} className={iconButton}
                      aria-label={`编辑「${pipeline.name}」`} title="编辑管道"
                      onClick={() => setEditor({ pipeline })}><EditIcon size={15} /></button>
                    <button type="button" disabled={busy} className={iconButton}
                      aria-label={`删除「${pipeline.name}」`} title="删除管道"
                      onClick={() => confirmDeletion(pipeline)}><TrashIcon size={15} /></button>
                    <button type="button" disabled={busy} onClick={() => onRun(pipeline.id)}
                      className="rounded-md border border-border px-3 py-1.5 text-xs text-fg hover:bg-hover disabled:opacity-40">运行</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
      </div>
      <PipelineBuilderDialog isOpen={editor !== null} editing={editor?.pipeline ?? null} onClose={() => setEditor(null)} />
      <ConfirmDialog isOpen={target !== null} title={`删除管道「${target?.name ?? ""}」？`}
        description={deletion.error?.message ?? "删除后无法恢复，已有运行记录会保留。"}
        isLoading={deletion.isPending} onClose={() => setTarget(null)}
        actions={[
          { label: "取消", variant: "ghost", onClick: () => setTarget(null) },
          { label: "确认删除", variant: "danger", disabled: busy, onClick: remove },
        ]}
      />
    </section>
  );
}
