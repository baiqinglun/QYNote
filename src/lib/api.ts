// Tauri invoke 封装：唯一的 IPC 出口（design.md §1）。
// 命令错误统一转换为 AppError（保留 code / currentVersion）。

import { invoke } from "@tauri-apps/api/core";
import type { SavedFilter } from "./noteFilters";
import type { AiMessage } from "../hooks/useAi";
import type { AiPromptTemplate } from "./aiPromptTemplates";
import {
  AppError,
  type AddResourceFromPathInput,
  type AddResourceInput,
  type AddWebResourceInput,
  type AiAgentStartInput,
  type AiConfig,
  type AiChatSummary,
  type AiMemoryConsolidateResult,
  type AiMemoryOverview,
  type AiTestConnectionResult,
  type CanvasCreateItemInput,
  type CanvasDeleteItemsInput,
  type CanvasDeleteItemsResult,
  type CanvasDeleteResult,
  type CanvasDeleteStrokesInput,
  type CanvasDeleteStrokesResult,
  type CanvasEntity,
  type CanvasItem,
  type CanvasSaveStrokesInput,
  type CanvasStroke,
  type CanvasStrokesGetInput,
  type CanvasUpsertItemsInput,
  type CreateNoteInput,
  type DrawioDeleteResult,
  type DrawioDoc,
  type DrawioMetaSaveInput,
  type DrawioFileNameResult,
  type DrawioListItem,
  type DrawioSaveInput,
  type DiaryDeleteResult,
  type DiaryEntry,
  type DiaryEntryMeta,
  type DiaryTemplate,
  type FlowchartDeleteResult,
  type FlowchartDoc,
  type FlowchartFileNameResult,
  type FlowchartListItem,
  type FlowchartSaveInput,
  type ImportNotesInput,
  type ImportNotesResult,
  type LibraryInfo,
  type LocalDraft,
  type McpConfigInput,
  type McpConfigPublic,
  type NoteChangelog,
  type NoteDetail,
  type NoteGridItem,
  type NoteKind,
  type NoteLinksResult,
  type NoteStatus,
  type NoteSummary,
  type NoteTemplate,
  type PicgoConfigInput,
  type PicgoConfigPublic,
  type PicgoTestResult,
  type PicgoUploadResult,
  type PipelineDef,
  type PipelineRunHandle,
  type PipelineRunRecord,
  type PipelineSaveInput,
  type RunPeriodInput,
  type RecoveryReport,
  type RenameTagOutcome,
  type SaveDiaryInput,
  type SaveDiaryTemplateInput,
  type SaveScheduleInput,
  type ResourceCategory,
  type ResourceItem,
  type ResourcePreview,
  type SaveInput,
  type SaveResult,
  type SketchDeleteResult,
  type SketchDoc,
  type SketchFileNameResult,
  type SketchListItem,
  type SketchSaveInput,
  type SwitchLibraryInput,
  type TagUsage,
  type TemplateDeleteResult,
  type TemplateUpsertInput,
  type TriggerRunRecord,
  type TriggerSchedule,
  type TodoDeleteResult,
  type TodoItem,
  type UpdateResourceInput,
  type UpdateRevisionSummaryInput,
  type UpdateWebResourceInput,
  type UpsertTodoInput,
  type AppErrorPayload,
  type SaveSyncConfigInput,
  type SyncConfigPublic,
  type SyncStatus,
  type SyncTestResult,
  type ZoteroConfigInput,
  type ZoteroConfigPublic,
} from "./types";

function isAppErrorPayload(value: unknown): value is AppErrorPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    "message" in value &&
    typeof (value as Record<string, unknown>).code === "string" &&
    typeof (value as Record<string, unknown>).message === "string"
  );
}

/** 把 invoke 抛出的任意值转换为 AppError */
export function toAppError(raw: unknown): AppError {
  if (isAppErrorPayload(raw)) {
    return new AppError(raw);
  }
  if (raw instanceof Error) {
    return new AppError({ code: "UNKNOWN", message: raw.message });
  }
  return new AppError({ code: "UNKNOWN", message: String(raw) });
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (raw) {
    throw toAppError(raw);
  }
}

export interface ExcallibCatalogItem { id: string; name: string; description: string; sourceUrl: string; tags: string[] }
export interface ExcallibLocalItem { fileName: string; name: string; itemCount: number }

export const api = {
  backupList(): Promise<{ directory: string; entries: { id: string; createdAt: string; automatic: boolean }[] }> {
    return call("backup_list");
  },
  backupCreate(destination: string | null): Promise<string> {
    return call("backup_create", { destination });
  },
  backupRestore(source: string, destination: string): Promise<string> {
    return call("backup_restore", { source, destination });
  },
  listDeletedNotes(): Promise<{ id: string; title: string; kind: NoteKind; deletedAt: string }[]> {
    return call("list_deleted_notes");
  },
  restoreDeletedNote(id: string): Promise<Omit<NoteDetail, "revision" | "libraryId">> {
    return call("restore_deleted_note", { id });
  },
  listNoteSnapshots(id: string): Promise<{ version: number; title: string; createdAt: string }[]> {
    return call("list_note_snapshots", { id });
  },
  getNoteSnapshot(id: string, version: number): Promise<Omit<NoteDetail, "revision" | "libraryId">> {
    return call("get_note_snapshot", { id, version });
  },
  storeDraft(libraryId: string, key: string, draft: LocalDraft | null): Promise<void> {
    return call("store_draft", { libraryId, key, draft });
  },
  listDrafts(): Promise<{ libraryId: string; items: LocalDraft[]; unreadable: number }> {
    return call("list_drafts");
  },
  exportDraft(folder: string, draft: LocalDraft): Promise<string> {
    return call("export_draft", { folder, draft });
  },
  excallibsSearch(query: string): Promise<{ items: ExcallibCatalogItem[] }> {
    return call("excallibs_search", { query });
  },
  excallibsDownload(url: string, name: string): Promise<{ fileName: string }> {
    return call("excallibs_download", { input: { url, name } });
  },
  excallibsList(): Promise<ExcallibLocalItem[]> { return call("excallibs_list"); },
  excallibsGet(fileName: string): Promise<string> { return call("excallibs_get", { fileName }); },
  excallibsDelete(fileName: string): Promise<{ deleted: boolean }> { return call("excallibs_delete", { fileName }); },
  createNote(input: CreateNoteInput): Promise<NoteDetail> {
    return call<NoteDetail>("create_note", { input });
  },
  importNotes(input: ImportNotesInput): Promise<ImportNotesResult> {
    return call<ImportNotesResult>("import_notes", { input });
  },
  listNotes(kind?: NoteKind): Promise<NoteSummary[]> {
    return call<NoteSummary[]>("list_notes", { kind: kind ?? null });
  },
  listNoteCards(kind?: NoteKind): Promise<NoteGridItem[]> {
    return call<NoteGridItem[]>("list_note_cards", { kind: kind ?? null });
  },
  getNote(id: string): Promise<NoteDetail> {
    return call<NoteDetail>("get_note", { id });
  },
  saveNote(input: SaveInput): Promise<SaveResult> {
    return call<SaveResult>("save_note", { input, baseRevision: input.baseRevision });
  },
  deleteNote(id: string): Promise<void> {
    return call<void>("delete_note", { id });
  },
  getRecoveryReport(): Promise<RecoveryReport> {
    return call<RecoveryReport>("get_recovery_report");
  },
  listNoteLinks(id: string): Promise<NoteLinksResult> {
    return call<NoteLinksResult>("list_note_links", { id });
  },
  listPropertyKeys(): Promise<string[]> {
    return call<string[]>("list_property_keys");
  },
  listSystemFonts(): Promise<string[]> {
    return call<string[]>("list_system_fonts");
  },
  listTags(): Promise<string[]> {
    return call<string[]>("list_tags");
  },
  /** 全库标签 + 使用计数（频次降序、名称升序；标签管理页用） */
  listTagsWithCount(): Promise<TagUsage[]> {
    return call<TagUsage[]>("list_tags_with_count");
  },
  createTag(name: string): Promise<void> {
    return call<void>("create_tag", { name });
  },
  /** 重命名标签：目标名已存在 → 自动合并，返回 `{ merged, affectedNotes }` */
  renameTag(oldName: string, newName: string): Promise<RenameTagOutcome> {
    return call<RenameTagOutcome>("rename_tag", { old: oldName, new: newName });
  },
  /** 删除标签（从全部笔记移除，CASCADE）；返回受影响笔记数 */
  deleteTag(name: string): Promise<number> {
    return call<number>("delete_tag", { name });
  },
  getNoteChangelog(id: string): Promise<NoteChangelog> {
    return call<NoteChangelog>("get_note_changelog", { id });
  },
  updateRevisionSummary(input: UpdateRevisionSummaryInput): Promise<NoteChangelog> {
    return call<NoteChangelog>("update_revision_summary", { input });
  },
  openNoteChangelog(id: string): Promise<void> {
    return call<void>("open_note_changelog", { id });
  },
  revealNoteChangelog(id: string): Promise<void> {
    return call<void>("reveal_note_changelog", { id });
  },
  addResource(input: AddResourceInput): Promise<ResourceItem> {
    return call<ResourceItem>("add_resource", { input });
  },
  addResourceFromPath(input: AddResourceFromPathInput): Promise<ResourceItem> {
    return call<ResourceItem>("add_resource_from_path", { input });
  },
  pickResourceFiles(): Promise<string[]> {
    return call<string[]>("pick_resource_files");
  },
  listResources(category?: ResourceCategory): Promise<ResourceItem[]> {
    return call<ResourceItem[]>("list_resources", { category: category ?? null });
  },
  updateResource(input: UpdateResourceInput): Promise<ResourceItem> {
    return call<ResourceItem>("update_resource", { input });
  },
  addWebResource(input: AddWebResourceInput): Promise<ResourceItem> {
    return call<ResourceItem>("add_web_resource", { input });
  },
  updateWebResource(input: UpdateWebResourceInput): Promise<ResourceItem> {
    return call<ResourceItem>("update_web_resource", { input });
  },
  /** 自动识别网页标题；失败/未识别返回 null（镜像后端 Option<String>） */
  fetchWebPageTitle(url: string): Promise<string | null> {
    return call<string | null>("fetch_web_page_title", { url });
  },
  deleteResource(id: string): Promise<void> {
    return call<void>("delete_resource", { id });
  },
  readResourcePreview(id: string): Promise<ResourcePreview> {
    return call<ResourcePreview>("read_resource_preview", { id });
  },
  openExternalLink(url: string): Promise<void> {
    return call<void>("open_external_link", { url });
  },
  openResource(id: string): Promise<void> {
    return call<void>("open_resource", { id });
  },
  revealResource(id: string): Promise<void> {
    return call<void>("reveal_resource", { id });
  },
  listResourceBacklinks(id: string): Promise<NoteSummary[]> {
    return call<NoteSummary[]>("list_resource_backlinks", { id });
  },
  getLibraryInfo(): Promise<LibraryInfo> {
    return call<LibraryInfo>("get_library_info");
  },
  pickLibraryFolder(): Promise<string | null> {
    return call<string | null>("pick_library_folder");
  },
  setLibraryFolder(input: SwitchLibraryInput): Promise<LibraryInfo> {
    return call<LibraryInfo>("set_library_folder", { input });
  },
  resetLibraryFolder(copyExisting = false): Promise<LibraryInfo> {
    return call<LibraryInfo>("reset_library_folder", { copyExisting });
  },
  openLibraryFolder(): Promise<void> {
    return call<void>("open_library_folder");
  },
  getAiConfig(): Promise<AiConfig> {
    return call<AiConfig>("get_ai_config");
  },
  saveAiConfig(input: AiConfig): Promise<AiConfig> {
    return call<AiConfig>("save_ai_config", { input });
  },
  testAiConnection(): Promise<AiTestConnectionResult> {
    return call<AiTestConnectionResult>("test_ai_connection");
  },
  startAiAgent(input: AiAgentStartInput): Promise<void> {
    return call<void>("ai_agent_start", {
      requestId: input.requestId,
      history: input.history,
      noteContext: input.noteContext,
    });
  },
  saveAiChat(libraryRoot: string, id: string, messages: AiMessage[]): Promise<AiChatSummary> {
    return call<AiChatSummary>("ai_chat_save", { libraryRoot, id, messages });
  },
  listAiChats(libraryRoot: string, query: string): Promise<AiChatSummary[]> {
    return call<AiChatSummary[]>("ai_chat_list", { libraryRoot, query });
  },
  getAiChat(libraryRoot: string, id: string): Promise<AiMessage[]> {
    return call<AiMessage[]>("ai_chat_get", { libraryRoot, id });
  },
  abortAiAgent(requestId: string): Promise<void> {
    return call<void>("ai_agent_abort", { requestId });
  },
  readAiMemory(): Promise<AiMemoryOverview> {
    return call<AiMemoryOverview>("ai_memory_read");
  },
  consolidateAiMemory(): Promise<AiMemoryConsolidateResult> {
    return call<AiMemoryConsolidateResult>("ai_memory_consolidate");
  },
  setAiMemoryEnabled(enabled: boolean): Promise<boolean> {
    return call<boolean>("set_ai_memory_enabled", { enabled });
  },
  openAiMemoryDir(): Promise<void> {
    return call<void>("open_ai_memory_dir");
  },
  canvasList(): Promise<CanvasEntity[]> {
    return call<CanvasEntity[]>("canvas_list");
  },
  /** 重名由后端自动追加 -2 后缀 */
  canvasCreate(name: string): Promise<CanvasEntity> {
    return call<CanvasEntity>("canvas_create", { name });
  },
  canvasRename(id: string, name: string): Promise<CanvasEntity> {
    return call<CanvasEntity>("canvas_rename", { id, name });
  },
  canvasUpdateMeta(
    id: string,
    patch: { tags?: string[]; status?: NoteStatus },
  ): Promise<CanvasEntity> {
    return call<CanvasEntity>("canvas_update_meta", {
      id,
      tags: patch.tags,
      status: patch.status,
    });
  },
  /** 末张画布后端拒绝（抛错）；删除级联清空该画布所有项；返回 { deleted } */
  canvasDelete(id: string): Promise<CanvasDeleteResult> {
    return call<CanvasDeleteResult>("canvas_delete", { id });
  },
  canvasGet(canvasId: string): Promise<CanvasItem[]> {
    return call<CanvasItem[]>("canvas_get", { canvasId });
  },
  canvasCreateItem(input: CanvasCreateItemInput): Promise<CanvasItem> {
    return call<CanvasItem>("canvas_create_item", { input });
  },
  /** 批量保存位置/尺寸/z/成员/组标题颜色；返回保存后该画布的全量项（覆盖本地态） */
  canvasUpsertItems(input: CanvasUpsertItemsInput): Promise<CanvasItem[]> {
    return call<CanvasItem[]>("canvas_upsert_items", {
      items: input.items,
      canvasId: input.canvasId,
    });
  },
  canvasDeleteItems(input: CanvasDeleteItemsInput): Promise<CanvasDeleteItemsResult> {
    return call<CanvasDeleteItemsResult>("canvas_delete_items", {
      ids: input.ids,
      canvasId: input.canvasId,
    });
  },
  /** 读取画布全部白板笔画（z 升序；strokes 走独立命令，canvas_get 契约不变） */
  canvasStrokesGet(input: CanvasStrokesGetInput): Promise<CanvasStroke[]> {
    return call<CanvasStroke[]>("canvas_strokes_get", { canvasId: input.canvasId });
  },
  /** 批量保存笔画补丁（三态语义）；返回保存后该画布的全量笔画（覆盖本地基准） */
  canvasSaveStrokes(input: CanvasSaveStrokesInput): Promise<CanvasStroke[]> {
    return call<CanvasStroke[]>("canvas_save_strokes", {
      canvasId: input.canvasId,
      strokes: input.strokes,
    });
  },
  canvasDeleteStrokes(input: CanvasDeleteStrokesInput): Promise<CanvasDeleteStrokesResult> {
    return call<CanvasDeleteStrokesResult>("canvas_delete_strokes", {
      canvasId: input.canvasId,
      ids: input.ids,
    });
  },
  getSyncConfig(): Promise<SyncConfigPublic> {
    return call<SyncConfigPublic>("get_sync_config");
  },
  /** secret：null=保持原值，空串=清除，有值=覆盖；返回更新后的公开配置 */
  saveSyncConfig(input: SaveSyncConfigInput): Promise<SyncConfigPublic> {
    return call<SyncConfigPublic>("save_sync_config", {
      config: input.config,
      secret: input.secret,
    });
  },
  testSyncConnection(): Promise<SyncTestResult> {
    return call<SyncTestResult>("test_sync_connection");
  },
  /** 触发后台同步；未配置或进行中会抛错 */
  syncNow(): Promise<void> {
    return call<void>("sync_now");
  },
  async getSyncStatus(): Promise<SyncStatus> {
    type WireReport = {
      uploads: string[]; downloads: string[]; deletes: string[];
      conflicts: Array<{ path: string; copyPath?: string; winner: string }>;
    };
    const status = await call<{ configured: boolean; running: boolean; lastRun: { finishedAt: string; report: WireReport } | null }>("get_sync_status");
    if (!status.lastRun) return { ...status, lastRun: null };
    const report = status.lastRun.report;
    return {
      ...status,
      lastRun: {
        finishedAt: status.lastRun.finishedAt,
        report: {
          uploaded: report.uploads.length,
          downloaded: report.downloads.length,
          deleted: report.deletes.length,
          conflicts: report.conflicts.length,
          details: [
            ...report.uploads.map((path) => ({ path, action: "upload" as const })),
            ...report.downloads.map((path) => ({ path, action: "download" as const })),
            ...report.deletes.map((path) => ({ path, action: "delete" as const })),
            ...report.conflicts.map((item) => ({ path: item.path, action: "conflict" as const, note: item.copyPath ? `保留副本：${item.copyPath}` : `结果：${item.winner}` })),
          ],
        },
      },
    };
  },
  flowchartsList(): Promise<FlowchartListItem[]> {
    return call<FlowchartListItem[]>("flowcharts_list");
  },
  /** 返回原始 markdown；树解析在前端做（outline.ts） */
  flowchartsGet(fileName: string): Promise<FlowchartDoc> {
    return call<FlowchartDoc>("flowcharts_get", { fileName });
  },
  /** 后端入参为嵌套 `{ input }`（契约见 commands/flowcharts.rs） */
  flowchartsSave(input: FlowchartSaveInput): Promise<FlowchartFileNameResult> {
    return call<FlowchartFileNameResult>("flowcharts_save", { input });
  },
  flowchartsCreate(title: string): Promise<FlowchartFileNameResult> {
    return call<FlowchartFileNameResult>("flowcharts_create", { title });
  },
  flowchartsDelete(fileName: string): Promise<FlowchartDeleteResult> {
    return call<FlowchartDeleteResult>("flowcharts_delete", { fileName });
  },
  /**
   * 改名走后端独立 `flowcharts_rename`：按新标题派生文件名（非法字符过滤 + -2 去重），
   * 正文不动、frontmatter 标题重写。返回最终 fileName。
   */
  flowchartsRename(fileName: string, title: string): Promise<FlowchartFileNameResult> {
    return call<FlowchartFileNameResult>("flowcharts_rename", { fileName, title });
  },
  flowchartsUpdateMeta(
    fileName: string,
    patch: { tags?: string[]; status?: NoteStatus },
  ): Promise<FlowchartListItem> {
    return call<FlowchartListItem>("flowcharts_update_meta", {
      fileName,
      tags: patch.tags,
      status: patch.status,
    });
  },
  sketchesList(): Promise<SketchListItem[]> {
    return call<SketchListItem[]>("sketches_list");
  },
  /** 返回文件原始 .excalidraw JSON 全文；场景解析在前端 restore 做 */
  sketchesGet(fileName: string): Promise<SketchDoc> {
    return call<SketchDoc>("sketches_get", { fileName });
  },
  /** 后端入参为嵌套 `{ input }`（契约见 commands/sketches.rs）；fileName 空 = 按标题派生 + -2 去重 */
  sketchesSave(input: SketchSaveInput): Promise<SketchFileNameResult> {
    return call<SketchFileNameResult>("sketches_save", { input });
  },
  sketchesCreate(title: string): Promise<SketchFileNameResult> {
    return call<SketchFileNameResult>("sketches_create", { title });
  },
  sketchesDelete(fileName: string): Promise<SketchDeleteResult> {
    return call<SketchDeleteResult>("sketches_delete", { fileName });
  },
  /**
   * 改名走后端独立 `sketches_rename`：按新标题派生文件名（非法字符过滤 + -2 去重），
   * 场景内容不动、JSON 扩展键 title 重写。返回最终 fileName。
   */
  sketchesRename(fileName: string, title: string): Promise<SketchFileNameResult> {
    return call<SketchFileNameResult>("sketches_rename", { fileName, title });
  },
  sketchesUpdateMeta(
    fileName: string,
    patch: { tags?: string[]; status?: NoteStatus },
  ): Promise<SketchListItem> {
    return call<SketchListItem>("sketches_update_meta", {
      fileName,
      tags: patch.tags,
      status: patch.status,
    });
  },
  drawiosList(): Promise<DrawioListItem[]> {
    return call<DrawioListItem[]>("drawio_list");
  },
  /** 返回文件原始 mxfile XML 全文；不存在返回 exists=false（不抛错，照 diary_get 先例） */
  drawiosGet(fileName: string): Promise<DrawioDoc> {
    return call<DrawioDoc>("drawio_get", { fileName });
  },
  /** 后端入参为嵌套 `{ input }`（契约见 commands/drawio.rs）；fileName 空 = 按标题派生 + -2 去重；content 空 = 服务端落空白 mxfile。返回最终落盘名 */
  drawiosSave(input: DrawioSaveInput): Promise<DrawioFileNameResult> {
    return call<DrawioFileNameResult>("drawio_save", { input });
  },
  drawiosDelete(fileName: string): Promise<DrawioDeleteResult> {
    return call<DrawioDeleteResult>("drawio_delete", { fileName });
  },
  /**
   * 改名走后端独立 `drawio_rename`：按新标题派生文件名（非法字符过滤 + -2 去重），
   * XML 内容不动。返回最终 fileName。
   */
  drawiosRename(fileName: string, title: string): Promise<DrawioFileNameResult> {
    return call<DrawioFileNameResult>("drawio_rename", { fileName, title });
  },
  /** 保存伴随元数据（合并语义：未传字段沿用既有值）。返回最终 fileName */
  drawiosMetaSave(input: DrawioMetaSaveInput): Promise<DrawioFileNameResult> {
    return call<DrawioFileNameResult>("drawio_meta_save", { input });
  },
  templatesList(): Promise<NoteTemplate[]> {
    return call<NoteTemplate[]>("templates_list");
  },
  aiPromptTemplatesList(): Promise<AiPromptTemplate[]> {
    return call<AiPromptTemplate[]>("ai_prompt_templates_list");
  },
  aiPromptTemplatesSave(item: AiPromptTemplate, onlyIfMissing = false): Promise<void> {
    return call<void>("ai_prompt_templates_save", { item, onlyIfMissing });
  },
  aiPromptTemplatesDelete(id: string): Promise<void> {
    return call<void>("ai_prompt_templates_delete", { id });
  },
  resourceReferenceCounts(): Promise<Record<string, number>> {
    return call<Record<string, number>>("resource_reference_counts");
  },
  deleteUnreferencedResource(id: string): Promise<void> {
    return call<void>("delete_unreferenced_resource", { id });
  },
  /**
   * 新建 / 更新模板（后端入参为嵌套 `{ input }`，契约见 commands/templates.rs）。
   * fileName null = 新建；有值 = 更新（name 与现名不同 = 改名）；
   * 返回含改名 / 去重后的最终 fileName。
   */
  templatesUpsert(input: TemplateUpsertInput): Promise<NoteTemplate> {
    return call<NoteTemplate>("templates_upsert", { input });
  },
  templatesDelete(fileName: string): Promise<TemplateDeleteResult> {
    return call<TemplateDeleteResult>("templates_delete", { fileName });
  },
  /** 管道列表（updatedAt 倒序） */
  pipelinesList(): Promise<PipelineDef[]> {
    return call<PipelineDef[]>("pipelines_list");
  },
  /**
   * 保存管道（后端入参为嵌套 `{ input }`，契约见 commands/pipeline.rs）。
   * 与现名不同的重名由后端 -2 处理，返回最终定义（name 可能带后缀）。
   */
  pipelineSave(input: PipelineSaveInput): Promise<PipelineDef> {
    return call<PipelineDef>("pipeline_save", { input });
  },
  pipelineDelete(id: string): Promise<{ deleted: boolean }> {
    return call<{ deleted: boolean }>("pipeline_delete", { id });
  },
  /** 启动执行（未配置 AI / 已有运行 / 非法管道时后端抛可读错误） */
  /**
   * 运行管道。`period` 仅 collect-period 管道需要：手动选择的时间窗（design.md §9.4），
   * 后端据此组 PeriodContext（diary_target_date=windowEndDate，标题取「时段内容」）。
   */
  pipelineRun(
    pipelineId: string,
    filePaths: string[],
    period?: RunPeriodInput | null,
  ): Promise<PipelineRunHandle> {
    return call<PipelineRunHandle>("pipeline_run", { pipelineId, filePaths, period: period ?? null });
  },
  /** 中止运行：当前文件跑完即停 */
  pipelineAbort(runId: string): Promise<void> {
    return call<void>("pipeline_abort", { runId });
  },
  /** 最近 20 条运行记录（新→旧） */
  pipelineRunsList(): Promise<PipelineRunRecord[]> {
    return call<PipelineRunRecord[]>("pipeline_runs_list");
  },
  /** 定时调度列表（schedules_list，全部调度） */
  schedulesList(): Promise<TriggerSchedule[]> {
    return call<TriggerSchedule[]>("schedules_list");
  },
  /** 新建 / 更新调度（后端入参为嵌套 `{ input }`，契约见 commands/schedule.rs；可选字段缺省走后端默认值） */
  scheduleSave(input: SaveScheduleInput): Promise<TriggerSchedule> {
    return call<TriggerSchedule>("schedule_save", { input });
  },
  /** 删除调度（历史触发记录保留，trigger_runs 无外键） */
  scheduleDelete(id: string): Promise<{ deleted: boolean }> {
    return call<{ deleted: boolean }>("schedule_delete", { id });
  },
  /** 定时触发记录（trigger_runs_list，创建时间倒序；scheduleId/limit 缺省 = 全部 / 后端默认 50 条） */
  triggerRunsList(scheduleId?: string | null, limit?: number): Promise<TriggerRunRecord[]> {
    return call<TriggerRunRecord[]>("trigger_runs_list", {
      scheduleId: scheduleId ?? null,
      limit: limit ?? null,
    });
  },
  getZoteroConfig(): Promise<ZoteroConfigPublic> {
    return call<ZoteroConfigPublic>("get_zotero_config");
  },
  /** 保存并热重启监听；返回更新后的公开配置（含重启后的服务状态） */
  saveZoteroConfig(input: ZoteroConfigInput): Promise<ZoteroConfigPublic> {
    return call<ZoteroConfigPublic>("save_zotero_config", { config: input });
  },
  getPicgoConfig(): Promise<PicgoConfigPublic> {
    return call<PicgoConfigPublic>("get_picgo_config");
  },
  /** 保存图床配置；返回持久化后的公开配置（后端嵌套 `{ config }` 接收） */
  savePicgoConfig(input: PicgoConfigInput): Promise<PicgoConfigPublic> {
    return call<PicgoConfigPublic>("save_picgo_config", { config: input });
  },
  /**
   * 上传资源库图片到 PicGo 图床，返回 `{ url }` 供调用方替换 resource:// 引用
   * （粘贴管线 / 批量上传 / 预览悬浮上传三处共用同一入口）。
   * 资源缺失或非图片、PicGo 不可达时抛 AppError（message 已含引导文案）。
   */
  uploadPicgoImage(resourceId: string): Promise<PicgoUploadResult> {
    return call<PicgoUploadResult>("upload_picgo_image", { resourceId });
  },
  /** 用已保存的服务器地址探测 PicGo；不可达返回 `{ ok: false, message }` 而非抛错 */
  testPicgoConnection(): Promise<PicgoTestResult> {
    return call<PicgoTestResult>("test_picgo_connection");
  },
  getMcpConfig(): Promise<McpConfigPublic> {
    return call<McpConfigPublic>("get_mcp_config");
  },
  /** 保存并热重启监听；返回更新后的公开配置（含重启后的服务状态） */
  saveMcpConfig(input: McpConfigInput): Promise<McpConfigPublic> {
    return call<McpConfigPublic>("save_mcp_config", { config: input });
  },
  getSavedFilters(): Promise<SavedFilter[]> {
    return call<SavedFilter[]>("get_saved_filters");
  },
  saveSavedFilters(filters: SavedFilter[]): Promise<SavedFilter[]> {
    return call<SavedFilter[]>("save_saved_filters", { filters });
  },
  /** 日记列表（diary_list，仅顶层 YYYY-MM-DD.md，按日期排序） */
  diaryList(): Promise<DiaryEntryMeta[]> {
    return call<DiaryEntryMeta[]>("diary_list");
  },
  /** 单篇日记；不存在返回 exists=false + 空 content（不抛错） */
  diaryGet(entryDate: string): Promise<DiaryEntry> {
    return call<DiaryEntry>("diary_get", { entryDate });
  },
  /** 保存日记（同日重复保存即覆盖；后端入参为嵌套 `{ input }`，契约见 commands/diary.rs） */
  diarySave(input: SaveDiaryInput): Promise<DiaryEntryMeta> {
    return call<DiaryEntryMeta>("diary_save", { input });
  },
  /** 删除日记；不存在返回 { deleted: false }，幂等 */
  diaryDelete(entryDate: string): Promise<DiaryDeleteResult> {
    return call<DiaryDeleteResult>("diary_delete", { entryDate });
  },
  /** 日记模板列表（diary_templates_list，按文件名排序） */
  diaryTemplatesList(): Promise<DiaryTemplate[]> {
    return call<DiaryTemplate[]>("diary_templates_list");
  },
  /** 保存日记模板（重名由后端 -2 处理；后端入参为嵌套 `{ input }`） */
  diaryTemplatesSave(input: SaveDiaryTemplateInput): Promise<DiaryTemplate> {
    return call<DiaryTemplate>("diary_templates_save", { input });
  },
  /** 改名日记模板（冲突自动 -2，返回最终名） */
  diaryTemplatesRename(name: string, newName: string): Promise<DiaryTemplate> {
    return call<DiaryTemplate>("diary_templates_rename", { name, newName });
  },
  /** 删除日记模板；不存在返回 { deleted: false }，幂等 */
  diaryTemplatesDelete(name: string): Promise<DiaryDeleteResult> {
    return call<DiaryDeleteResult>("diary_templates_delete", { name });
  },
  /** 待办列表（todos_list，date 升序 null 最后 + createdAt 排序） */
  todosList(): Promise<TodoItem[]> {
    return call<TodoItem[]>("todos_list");
  },
  /**
   * 新建 / 更新待办（后端入参为嵌套 `{ input }`，契约见 design.md §2.4；
   * id null = 新建）。返回排序后全量列表，调用方一次覆盖本地缓存。
   */
  todosUpsert(input: UpsertTodoInput): Promise<TodoItem[]> {
    return call<TodoItem[]>("todos_upsert", { input });
  },
  /** 删除待办（幂等）；不存在返回 { deleted: false } */
  todosDelete(id: string): Promise<TodoDeleteResult> {
    return call<TodoDeleteResult>("todos_delete", { id });
  },
};

// AI 知识库记忆类型随命令一并从本模块导出（调用方统一从 api 取）。
export type { AiMemoryConsolidateResult, AiMemoryOverview } from "./types";
