// 与 Rust 端 serde 结构对齐的类型（serde 全部 rename_all = "camelCase"）。
// 字段一一对照 src-tauri/src/notes/model.rs，两端同文件对照修改（design.md §10）。

export type NoteKind = "card" | "long" | "table";

export type NoteStatus = "draft" | "archived";

export interface NoteProperty {
  key: string;
  type: "text" | "url" | "date" | "number" | "checkbox";
  value: string;
}

/** 列表项：不含正文（NoteSummary） */
export interface NoteSummary {
  id: string;
  kind: NoteKind;
  title: string;
  status: NoteStatus;
  saveVersion: number;
  createdAt: string;
  updatedAt: string;
}

/** 详情：列表项 + 正文 + 标签（NoteDetail，serde flatten） */
export interface NoteDetail extends NoteSummary {
  revision: string;
  libraryId: string;
  content: string;
  tags: string[];
  properties: NoteProperty[];
}

/** 网格卡片项：列表项 + 纯文本正文摘录 + 标签（NoteGridItem，serde flatten） */
export interface NoteGridItem extends NoteSummary {
  excerpt: string;
  tags: string[];
  properties: NoteProperty[];
}

/** create_note 入参（CreateNoteInput） */
export interface CreateNoteInput {
  kind: NoteKind;
  title: string;
  content?: string;
  tags?: string[];
  properties?: NoteProperty[];
}

/** import_notes 入参（ImportNotesInput） */
export interface ImportNotesInput {
  items: CreateNoteInput[];
}

/** 单条导入失败明细（ImportNoteFailure） */
export interface ImportNoteFailure {
  index: number;
  title: string;
  reason: string;
}

/** import_notes 返回（ImportNotesResult） */
export interface ImportNotesResult {
  imported: NoteSummary[];
  failed: ImportNoteFailure[];
}

/** save_note 入参：baseVersion 为读取时的保存版本，用于并发冲突检测（SaveInput） */
export interface SaveInput {
  id: string;
  baseVersion: number;
  baseRevision: string;
  title: string;
  kind: NoteKind;
  status?: NoteStatus;
  content: string;
  tags?: string[];
  properties?: NoteProperty[];
  changeSummary?: string;
  bumpVersion?: boolean;
}

/** save_note 返回（SaveResult） */
export interface LocalDraft extends Required<CreateNoteInput> {
  key: string;
  noteId: string;
  savedAt: string;
  status: NoteStatus;
}

export interface SaveResult {
  revision: string;
  libraryId: string;
  id: string;
  saveVersion: number;
  savedAt: string;
}

/** 标签使用统计项（TagUsage）：list_tags_with_count 返回（频次降序、名称升序） */
export interface TagUsage {
  name: string;
  /** 挂有该标签的笔记数（未挂任何笔记的孤立标签计 0） */
  count: number;
}

/** 标签重命名结果（RenameTagOutcome）：merged = 目标名已存在，已自动合并 */
export interface RenameTagOutcome {
  merged: boolean;
  /** 原持有旧标签的笔记数（供提示文案） */
  affectedNotes: number;
}

/** 正向链接项（OutgoingLinkItem） */
export interface OutgoingLinkItem {
  targetId: string;
  note: NoteSummary | null;
  isBroken: boolean;
}

/** 正向资料引用项（OutgoingResourceLinkItem） */
export interface OutgoingResourceLinkItem {
  resourceId: string;
  resource: ResourceItem | null;
  isBroken: boolean;
}

/** 正反链查询结果（NoteLinksResult） */
export interface NoteLinksResult {
  outgoing: OutgoingLinkItem[];
  outgoingResources: OutgoingResourceLinkItem[];
  backlinks: NoteSummary[];
}

/** 单条版本修改记录（NoteRevisionItem） */
export interface NoteRevisionItem {
  version: number;
  summary: string;
  detail: string;
  titleSnapshot: string;
  charCount: number;
  createdAt: string;
}

/** 笔记伴生版本说明文件（NoteChangelog） */
export interface NoteChangelog {
  noteId: string;
  fileName: string;
  filePath: string;
  markdown: string;
  revisions: NoteRevisionItem[];
}

/** 修改某条版本说明的入参（UpdateRevisionSummaryInput） */
export interface UpdateRevisionSummaryInput {
  noteId: string;
  version: number;
  summary: string;
}

/** 恢复冲突项（RecoveryConflict） */
export interface RecoveryConflict {
  noteId: string;
  expectedNewHash: string;
  expectedPreviousHash: string;
  actualHash: string;
  targetPath: string;
  temporaryPath: string;
  temporaryHash: string | null;
}

/** 启动恢复报告（RecoveryReport） */
export interface RecoveryReport {
  committed: string[];
  rolledBack: string[];
  conflicts: RecoveryConflict[];
  errors: string[];
  ranAt: string | null;
}

/** Rust AppError 序列化形态：{ code, message, currentVersion? } */
export interface AppErrorPayload {
  code: string;
  message: string;
  currentVersion?: number;
}

/** 前端错误类型：保留 code 与 currentVersion 供 UI 分支处理 */
export class AppError extends Error {
  readonly code: string;
  readonly currentVersion?: number;

  constructor(payload: AppErrorPayload) {
    super(payload.message);
    this.name = "AppError";
    this.code = payload.code;
    this.currentVersion = payload.currentVersion;
  }
}

/** 编辑器状态条消息 */
export type SaveStatus = { level: "ok" | "error"; text: string };

/** 资料库文件分类（ResourceCategory）；web 为网页收藏（`<id>.web` 载体文件 + DB 行） */
export type ResourceCategory =
  | "document"
  | "image"
  | "audio"
  | "video"
  | "archive"
  | "other"
  | "web";

/** 资料库文件条目（ResourceItem） */
export interface ResourceItem {
  id: string;
  name: string;
  extension: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  category: ResourceCategory;
  description: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  sourcePath?: string | null;
  /** 网页地址；仅 category = web 的条目有值，文件型恒为空串 */
  url: string;
}

/** add_resource 入参（AddResourceInput） */
export interface AddResourceInput {
  name: string;
  mimeType?: string;
  description?: string;
  tags?: string[];
  dataBase64: string;
}

/** add_resource_from_path 入参（AddResourceFromPathInput） */
export interface AddResourceFromPathInput {
  path: string;
  link?: boolean;
  name?: string;
  description?: string;
  tags?: string[];
}

/** update_resource 入参（UpdateResourceInput） */
export interface UpdateResourceInput {
  id: string;
  name: string;
  description: string;
  tags?: string[];
}

/** add_web_resource 入参：新增网页收藏（AddWebResourceInput） */
export interface AddWebResourceInput {
  title: string;
  url: string;
  description?: string;
  tags?: string[];
}

/** update_web_resource 入参：tags 省略时保留现有标签（UpdateWebResourceInput） */
export interface UpdateWebResourceInput {
  id: string;
  title: string;
  url: string;
  description: string;
  tags?: string[];
}

/** 资料库预览类型（ResourcePreviewKind） */
export type ResourcePreviewKind = "image" | "text" | "pdf" | "unsupported";

/** read_resource_preview 返回（ResourcePreview） */
export interface ResourcePreview {
  id: string;
  mimeType: string;
  kind: ResourcePreviewKind;
  dataBase64?: string;
  textContent?: string;
  previewUrl?: string;
}

/** 项目文件夹布局与默认回退信息（LibraryInfo） */
export interface LibraryInfo {
  currentRoot: string;
  defaultRoot: string;
  isDefault: boolean;
  notesDir: string;
  resourcesDir: string;
  dbPath: string;
}

/** set_library_folder 入参（SwitchLibraryInput） */
export interface SwitchLibraryInput {
  rootPath: string;
  copyExisting?: boolean;
}

/** AI 服务配置（OpenAI 兼容接口，AiConfig） */
export interface AiConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

/** test_ai_connection 返回（AiTestConnectionResult） */
export interface AiTestConnectionResult {
  ok: boolean;
  models: string[];
  message: string;
}

/** AI 多轮历史消息（仅 user / assistant 文本） */
export interface AiChatTurn {
  role: "user" | "assistant";
  content: string;
  images?: string[];
}

export interface AiAttachment {
  id: string;
  name: string;
  kind: "text" | "image";
  content: string;
}

export interface AiChatSummary {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
}

/** ai_agent_start 入参 */
export interface AiAgentStartInput {
  requestId: string;
  history: AiChatTurn[];
  noteContext: string | null;
}

/** ai-memory 变更日志条目（MemoryEvent，serde rename_all = "camelCase"） */
export interface AiMemoryEventItem {
  at: string;
  action: string; // created | updated | deleted | imported
  noteId: string;
  title: string;
  kind: string;
  tags: string[];
}

/** ai-memory 主题摘要（topics/<name>.md） */
export interface AiMemoryTopic {
  name: string;
  contentMd: string;
}

/** ai_memory_read 返回（AiMemoryOverview） */
export interface AiMemoryOverview {
  enabled: boolean;
  dirPath: string;
  indexMd: string;
  customMd: string;
  changelog: AiMemoryEventItem[];
  /** 活跃 + 归档总条数 */
  changelogTotal: number;
  topics: AiMemoryTopic[];
  /** INDEX.md frontmatter 读取，从未整理过为 null */
  lastConsolidatedAt: string | null;
}

/** ai_memory_consolidate 返回 */
export interface AiMemoryConsolidateResult {
  ok: boolean;
  message: string;
}

/** 画布项类型（CanvasItemType）：笔记引用卡片 / 组框，两类同级实体 */
export type CanvasItemType = "note" | "group";

/** 画布项（CanvasItem，serde camelCase）：位置尺寸 + join 出的同源渲染数据 */
export interface CanvasItem {
  id: string;
  itemType: CanvasItemType;
  /** note 型引用的笔记 id；失效后为 null */
  noteId: string | null;
  /** 笔记删除前的显示名快照（失效项用它渲染） */
  staleTitle: string | null;
  /** 单层成员关系：仅 note 型可指向 group，组恒为 null（组不可嵌套） */
  parentGroupId: string | null;
  /** 展示标题：存活笔记 = notes 表实时值（后端自动同源）；失效项 = 快照 */
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** 叠放序，拖动置顶 */
  z: number;
  /** 组颜色（主题色板 key）；note 型为 null */
  color: string | null;
  /** note 型且笔记存在时的纯文本摘要；失效项 / 组为 null */
  excerpt: string | null;
  /** note 型且笔记存在时的标签列表；其余为空 */
  tags: string[];
  /** note 型且笔记存在时的笔记类型；其余为 null */
  kind: NoteKind | null;
  /** note 型时笔记是否仍存在（false = 已失效，灰显标记） */
  noteExists: boolean;
}

/** 画布实体（CanvasEntity）：多画布任务新增，与表格同级（canvas_list 等返回） */
export interface CanvasEntity {
  id: string;
  name: string;
  tags: string[];
  status: NoteStatus;
  createdAt: string;
  updatedAt: string;
}

/** canvas_delete 返回（DeleteCanvasResult） */
export interface CanvasDeleteResult {
  deleted: boolean;
}

/** canvas_create_item 入参（CreateItemInput）。位置缺省 0,0，尺寸缺省 280/160 */
export interface CanvasCreateItemInput {
  /** 目标画布 id（多画布任务：前端一律显式传入，不依赖后端缺省语义） */
  canvasId?: string;
  itemType: CanvasItemType;
  /** note 型必填且指向存在的笔记；组型必须为空 */
  noteId?: string;
  /** 组标题；组型缺省「分组」（note 型忽略，以 notes 表为准） */
  title?: string;
  /** 组颜色（主题色板 key）；组型可选 */
  color?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  z?: number;
}

/**
 * canvas_upsert_items 单项补丁（UpsertItemPatch）。字段缺省 = 不变更；
 * `color` / `parentGroupId` 为三态语义——JSON `null` = 显式置空（退出组 / 去色），
 * 有值 = 设值。组不可嵌套：parentGroupId 不能指向另一个组型项。
 */
export interface CanvasUpsertItemPatch {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  z?: number;
  /** 组标题改名（trim 后为空则忽略）；note 型忽略 */
  title?: string;
  /** 组颜色；null = 清空。序列化时 undefined 字段不会出现在 JSON 中（= 不变更） */
  color?: string | null;
  /** 成员关系；null = 退出所在组。注意与 undefined（不变更）的区别 */
  parentGroupId?: string | null;
}

/** canvas_delete_items 返回（DeleteItemsResult） */
export interface CanvasDeleteItemsResult {
  deleted: number;
}

/** canvas_upsert_items 入参：补丁集合显式绑定目标画布（多画布任务 D6） */
export interface CanvasUpsertItemsInput {
  canvasId: string;
  items: CanvasUpsertItemPatch[];
}

/** canvas_delete_items 入参：待删集合显式绑定目标画布 */
export interface CanvasDeleteItemsInput {
  canvasId: string;
  ids: string[];
}

// ---------------------------------------------------------------------------
// 画布白板笔画（任务 12-01-canvas-whiteboard，design.md §3/§4）：
// canvas_strokes 表对应实体。path 型 points 为绝对世界坐标点列（前端抽稀整数化），
// text 型 points 恒为 null；width 对 path 是线宽、对 text 是字号。
// ---------------------------------------------------------------------------

/** 笔画种类（CanvasStrokeKind）：手绘路径 / 文字节点 */
export type CanvasStrokeKind = "path" | "text";

/** 白板笔画（CanvasStroke，serde camelCase）：z 升序返回 */
export interface CanvasStroke {
  id: string;
  kind: CanvasStrokeKind;
  /** path 线颜色 / text 字色（css 颜色串） */
  color: string;
  /** path 线宽（世界单位）；text = 字号 */
  width: number;
  /** kind='text' 的内容；kind='path' 恒为 null */
  text: string | null;
  /** kind='path' 的绝对世界坐标点列；kind='text' 恒为 null */
  points: [number, number][] | null;
  /** 包围盒（世界坐标；由前端计算提供，后端透传存储） */
  x: number;
  y: number;
  w: number;
  h: number;
  /** 叠放序（新笔画取 max+1） */
  z: number;
}

/**
 * canvas_save_strokes 单项补丁（StrokePatch）。字段**严格三态语义**——
 * 缺省（JSON 中不出现）= 不变更，`null` = 显式清空，有值 = 设值；
 * 与 canvas_items upsert 同实现模式（serde Option<Option<T>>）。
 * text / points 互斥：设 text 时应将 points 置 null，反之亦然。
 */
export interface CanvasStrokePatch {
  id: string;
  kind?: CanvasStrokeKind;
  color?: string;
  width?: number;
  text?: string | null;
  points?: [number, number][] | null;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  z?: number;
}

/** canvas_strokes_get 入参：显式绑定目标画布 */
export interface CanvasStrokesGetInput {
  canvasId: string;
}

/** canvas_save_strokes 入参：补丁集合显式绑定目标画布 */
export interface CanvasSaveStrokesInput {
  canvasId: string;
  strokes: CanvasStrokePatch[];
}

/** canvas_delete_strokes 入参：待删集合显式绑定目标画布 */
export interface CanvasDeleteStrokesInput {
  canvasId: string;
  ids: string[];
}

/** canvas_delete_strokes 返回（DeleteStrokesResult） */
export interface CanvasDeleteStrokesResult {
  deleted: number;
}

/** 同步冲突策略（ConflictStrategy）：保留冲突副本 | 最新覆盖 */
export type ConflictStrategy = "preserveCopy" | "latestWins";
export type ResourceSyncCategory =
  | "document"
  | "image"
  | "audio"
  | "video"
  | "archive"
  | "other"
  | "web";
export type ResourceSyncRules = Record<ResourceSyncCategory, { enabled: boolean; maxSizeMb: number }>;

/** get_sync_config 返回的同步配置公开形态（SyncConfigPublic，sk 永不回传） */
export interface SyncConfigPublic {
  endpoint: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  conflictStrategy: ConflictStrategy;
  /** 自动同步间隔（分钟），0 = 关闭 */
  autoSyncMinutes: number;
  resourceSyncRules: ResourceSyncRules;
  /** 后端是否已保存 AccessKeySecret */
  hasSecret: boolean;
  /** 是否已完成首次配置（未配置时同步分区显示引导态） */
  configured: boolean;
}

/** save_sync_config 入参中的配置体（SyncConfigInput） */
export interface SyncConfigInput {
  endpoint: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  conflictStrategy: ConflictStrategy;
  autoSyncMinutes: number;
  resourceSyncRules: ResourceSyncRules;
}

/** save_sync_config 入参（secret：null=保持原值，空串=清除，有值=覆盖） */
export interface SaveSyncConfigInput {
  config: SyncConfigInput;
  secret: string | null;
}

/** test_sync_connection 返回（SyncTestResult） */
export interface SyncTestResult {
  ok: boolean;
  message: string;
}

/** 同步明细单条动作（SyncDetailAction） */
export type SyncDetailAction = "upload" | "download" | "conflict" | "delete";

/** 同步报告明细条目（SyncDetailItem） */
export interface SyncDetailItem {
  path: string;
  action: SyncDetailAction;
  note?: string;
}

/** 同步完成报告（SyncReport） */
export interface SyncReport {
  uploaded: number;
  downloaded: number;
  conflicts: number;
  deleted: number;
  details: SyncDetailItem[];
}

/** 上次同步记录（SyncLastRun） */
export interface SyncLastRun {
  finishedAt: string;
  report: SyncReport;
}

/** get_sync_status 返回（SyncStatus） */
export interface SyncStatus {
  configured: boolean;
  running: boolean;
  lastRun: SyncLastRun | null;
}

/** `sync://progress` 阶段（SyncStage，与 sync::engine 实际推送对齐） */
export type SyncStage = "compare" | "upload" | "download" | "reconcile" | "done" | "error";

/** `sync://progress` 事件负载（sync::engine 推送） */
export interface SyncProgressEvent {
  stage: SyncStage;
  detail: string;
  uploaded: number;
  downloaded: number;
  conflicts: number;
  deleted: number;
}

// ---------------------------------------------------------------------------
// 流程图工作视图（flowcharts 域：纯文件 IO，camelCase 契约见任务 design.md §1）
// ---------------------------------------------------------------------------

/** flowcharts_list 返回项（按文件名排序） */
export interface FlowchartListItem {
  fileName: string;
  title: string;
  tags: string[];
  status: NoteStatus;
  createdAt: string;
  updatedAt: string;
}

/** flowcharts_get 返回：原始 markdown（树解析在前端做） */
export interface FlowchartDoc {
  fileName: string;
  title: string;
  tags: string[];
  status: NoteStatus;
  markdown: string;
}

/** flowcharts_save 入参：fileName 为最终文件名（改名 = 以新名保存 + 删除旧文件） */
export interface FlowchartSaveInput {
  fileName: string;
  title: string;
  markdown: string;
  tags?: string[];
  status?: NoteStatus;
}

/** flowcharts_save / flowcharts_create 返回 */
export interface FlowchartFileNameResult {
  fileName: string;
}

/** flowcharts_delete 返回 */
export interface FlowchartDeleteResult {
  deleted: boolean;
}

// ---------------------------------------------------------------------------
// 手绘白板（sketches 域：纯文件 IO，camelCase 契约见任务 design.md §1）：
// 文件存于库根 sketches/<文件名>.excalidraw，内容为官方 .excalidraw JSON
// + QYNote 扩展键（title/tags/status），场景解析在前端 restore 做。
// ---------------------------------------------------------------------------

/** sketches_list 返回项（按文件名排序；元数据来自文件 JSON 扩展键） */
export interface SketchListItem {
  fileName: string;
  title: string;
  tags: string[];
  status: NoteStatus;
  createdAt: string;
  updatedAt: string;
}

/** sketches_get 返回：content = 文件原始 .excalidraw JSON 全文（restore 解析在前端做） */
export interface SketchDoc {
  fileName: string;
  title: string;
  tags: string[];
  status: NoteStatus;
  content: string;
}

/** sketches_save 入参：fileName 空 = 按 title 派生 + 自动 -2 去重 */
export interface SketchSaveInput {
  fileName: string;
  title: string;
  content: string;
  tags?: string[];
  status?: NoteStatus;
}

/** sketches_save / sketches_create / sketches_rename 返回 */
export interface SketchFileNameResult {
  fileName: string;
}

/** sketches_delete 返回 */
export interface SketchDeleteResult {
  deleted: boolean;
}

// ---------------------------------------------------------------------------
// drawio 图表（drawio 域：纯文件 IO，camelCase 契约见任务 design.md §1）：
// 文件存于库根 drawio/<名称>.drawio，内容为 mxfile / 裸 mxGraphModel XML。
// ---------------------------------------------------------------------------

/** drawio_list 返回项（按 updatedAt 降序；tags/status/thumb 来自伴随元数据，无则兜底） */
export interface DrawioListItem {
  fileName: string;
  sizeBytes: number;
  updatedAt: string;
  createdAt: string;
  tags: string[];
  status: NoteStatus;
  /** 缩略图 dataURL（从未编辑过或超限缺省，序列化省略） */
  thumb?: string;
}

/** drawio_get 返回：content = 文件原始 XML 全文；文件不存在时 exists=false、content/updatedAt 为空串（不抛错） */
export interface DrawioDoc {
  fileName: string;
  exists: boolean;
  content: string;
  updatedAt: string;
}

/**
 * drawio_save 入参（三字段均可缺省语义见 commands/drawio.rs）：
 * fileName 非空 = 原名覆盖；空 = 按 title 派生 + 自动 -2 去重；
 * content 空串 = 服务端落最小空白 mxfile（新建空白图）；非空必须过 XML 良构校验。
 */
export interface DrawioSaveInput {
  fileName: string;
  title: string;
  content: string;
}

/**
 * drawio_meta_save 入参（None 字段沿用伴随文件既有值，Some([]) 清空 tags）：
 * thumb 传 dataURL；空串 = 删除缩略图。主文件不存在时后端 InvalidInput。
 */
export interface DrawioMetaSaveInput {
  fileName: string;
  tags?: string[];
  status?: NoteStatus;
  thumb?: string;
}

/** drawio_save / drawio_rename 返回（最终落盘文件名） */
export interface DrawioFileNameResult {
  fileName: string;
}

/** drawio_delete 返回（幂等） */
export interface DrawioDeleteResult {
  deleted: boolean;
}

// ---------------------------------------------------------------------------
// 笔记模板（templates 域：纯文件 IO，camelCase 契约见任务 design.md §3）：
// 文件存于库根 templates/<模板名>.md，frontmatter 携带 kind/tags，正文即初始内容。
// ---------------------------------------------------------------------------

/** 模板条目（NoteTemplate）：templates_list 返回（按文件名排序），文件名 = 模板名 */
export interface NoteTemplate {
  fileName: string;
  name: string;
  kind: NoteKind;
  tags: string[];
  content: string;
}

/** templates_upsert 入参（TemplateUpsertInput） */
export interface TemplateUpsertInput {
  /** null = 新建；有值 = 更新该文件（name 与现名不同 = 改名，后端处理去重） */
  fileName: string | null;
  /** 模板名（决定文件名，非法字符由后端过滤） */
  name: string;
  kind: NoteKind;
  tags: string[];
  content: string;
}

/** templates_delete 返回（DeleteTemplateResult） */
export interface TemplateDeleteResult {
  deleted: boolean;
}

/**
 * 大纲树节点：树为主数据，流程图 = 树的自动布局视图（PRD D1）。
 * `id` 为前端态（编辑定位 / 与 mermaid 节点映射），序列化不落盘；
 * `collapsed` 为会话内 UI 态，同样不落盘。
 */
export interface OutlineNode {
  id: string;
  text: string;
  children: OutlineNode[];
  collapsed?: boolean;
  /** 节点在 Markdown 正文中的 0-based 行号（用于视图双击精准回写原行） */
  lineIndex?: number;
}

/** `ai://stream` 事件负载（ai::agent 模块推送） */
export type AiStreamEvent =
  | { requestId: string; type: "delta"; text: string }
  | { requestId: string; type: "toolStart"; callId: string; name: string; args: string }
  | {
      requestId: string;
      type: "toolDone";
      callId: string;
      name: string;
      ok: boolean;
      summary: string;
    }
  | { requestId: string; type: "done"; aborted: boolean }
  | { requestId: string; type: "error"; message: string };

// ---------------------------------------------------------------------------
// 流程管道（pipeline 域：存储 + 执行引擎，camelCase 契约见任务 design.md §1/§3.1）
// ---------------------------------------------------------------------------

/**
 * 管道步骤（PipelineStep，tagged 判别联合）：
 * - save-resource 原件存入资料库（可选分类）
 * - pdf-extract 提取 PDF 文本层
 * - ai-template 以模板结构调 LLM 填充（必选模板，附加指令可选）
 * - create-note 生成笔记（kind 必填；tags 缺省继承模板 frontmatter 标签）
 * - collect-period 收集时间窗内容作为文本输入（sources 缺省全部来源开启；
 *   仅可作为第一步；时间窗由定时触发注入或运行对话框手选）
 * - write-diary 把上游 AI 产出写入目标日记的固定小节（heading 缺省「AI 归纳」；
 *   前置链中必须有 ai-template）
 */
export type PipelineStep =
  | { type: "save-resource"; category?: string }
  | { type: "pdf-extract" }
  | { type: "ai-template"; templateFileName: string; extraInstruction?: string }
  | { type: "create-note"; kind: NoteKind; tags?: string[] }
  | { type: "collect-period"; sources?: PeriodSources }
  | { type: "write-diary"; heading?: string };

/** 管道定义（PipelineDef，pipelines_list 等返回，updatedAt 倒序） */
export interface PipelineDef {
  id: string;
  name: string;
  steps: PipelineStep[];
  updatedAt: string;
}

/** pipeline_save 入参（嵌套 `{ input }` 传给后端；重名由后端 -2 处理；编辑已有管道必须带 id，否则会新建） */
export interface PipelineSaveInput {
  id?: string;
  name: string;
  steps: PipelineStep[];
}

/** 运行状态（PipelineRunStatus） */
export type PipelineRunStatus = "running" | "done" | "aborted" | "failed";

/** 运行记录中的单文件结果（PipelineRunFileSummary） */
export interface PipelineRunFileSummary {
  fileName: string;
  ok: boolean;
  noteIds: string[];
  error: string | null;
}

/** 最近运行记录（PipelineRunRecord，pipeline_runs_list 返回） */
export interface PipelineRunRecord {
  id: string;
  pipelineName: string;
  status: PipelineRunStatus;
  totalFiles: number;
  okFiles: number;
  summary: PipelineRunFileSummary[];
  createdAt: string;
  finishedAt: string | null;
}

/** `pipeline://progress` 单事件中的文件步骤状态 */
export type PipelineStepState = "queued" | "running" | "ok" | "failed";

/**
 * `pipeline://progress` 事件负载（pipeline::executor 推送）。
 * 运行级收尾事件：`fileName === ""` 且 `stepType === "run"`，state 为整次运行终态
 * （"done" | "aborted" | "failed"），此后不再有事件——以此作为结束的权威信号。
 */
export interface PipelineProgressEvent {
  runId: string;
  fileName: string;
  stepIndex: number;
  stepType: PipelineStep["type"] | "run";
  state: PipelineStepState | "done" | "aborted";
  okFiles: number;
  totalFiles: number;
  message: string | null;
}

/** pipeline_run 返回 */
export interface PipelineRunHandle {
  runId: string;
}

// ---------------------------------------------------------------------------
// 管道定时任务（jobs 域：调度持久化 + 后台触发引擎，camelCase 契约见任务 design.md §2/§7/§8）
// ---------------------------------------------------------------------------

/** collect-period / 手动时间窗的内容来源开关（PeriodSources） */
export interface PeriodSources {
  diary: boolean;
  todos: boolean;
  notes: boolean;
}

/** 触发规则（trigger_kind）：每日 / 每周 */
export type TriggerKind = "daily" | "weekly";

/** 触发处置结果（outcome）：正常触发 / 补跑 / 跳过 / 失败 */
export type TriggerOutcome = "fired" | "catch_up" | "skipped" | "failed";

/** 定时调度配置（TriggerSchedule，schedules_list 等返回） */
export interface TriggerSchedule {
  id: string;
  pipelineId: string;
  name: string;
  triggerKind: TriggerKind;
  /** 本地时区 "HH:MM" */
  timeOfDay: string;
  /** 仅 weekly：0=周一 … 6=周日；daily 恒为 null */
  weekday: number | null;
  /** 仅 daily 语义：目标日 = 触发日 + dayOffset（默认 -1 = 归纳上一日） */
  dayOffset: number;
  catchUp: boolean;
  enabled: boolean;
  /** 最后一次已处置（触发或跳过）的槽位 "YYYY-MM-DDTHH:MM"（本地） */
  lastSlot: string | null;
  createdAt: string;
  updatedAt: string;
}

/** schedule_save 入参（嵌套 `{ input }` 传给后端；id 缺省 = 新建；可选字段缺省走后端默认值） */
export interface SaveScheduleInput {
  id?: string;
  pipelineId: string;
  name: string;
  triggerKind: TriggerKind;
  timeOfDay: string;
  weekday: number | null;
  dayOffset?: number;
  catchUp?: boolean;
  enabled?: boolean;
}

/** 定时触发记录（TriggerRunRecord，trigger_runs_list 返回，创建时间倒序） */
export interface TriggerRunRecord {
  id: string;
  scheduleId: string;
  scheduleName: string;
  pipelineId: string;
  /** 计划槽位 "YYYY-MM-DDTHH:MM"（本地） */
  plannedSlot: string;
  outcome: TriggerOutcome;
  /** 跳过/失败原因；fired 时为空串 */
  detail: string;
  /** outcome ∈ fired/catch_up 且成功启动时关联 pipeline_runs.id（后端 skip_serializing_if 缺省省略） */
  runId?: string | null;
  createdAt: string;
}

/** `scheduler://event` 事件负载（jobs::engine 推送，任何处置路径都会发） */
export interface SchedulerEventPayload {
  scheduleId: string;
  scheduleName: string;
  pipelineId: string;
  plannedSlot: string;
  outcome: TriggerOutcome;
  detail: string;
  /** 成功启动管道运行时携带 */
  runId?: string;
  /** outcome === "catch_up" 时为 true */
  catchUp: boolean;
}

/** 手动运行的时间窗（pipeline_run 可选 period 参数；后端据此组 PeriodContext） */
export interface RunPeriodInput {
  /** "YYYY-MM-DD" 本地自然日，含头含尾 */
  windowStartDate: string;
  windowEndDate: string;
  sources: PeriodSources;
}

// ---------------------------------------------------------------------------
// Zotero 集成（zotero 域：本地接收服务配置，camelCase 契约见任务 design.md §3.4）：
// save 即热重启监听；前端在 useZoteroConfig 内做字段漂移归一化。
// ---------------------------------------------------------------------------

/** 本地接收服务运行状态（serverStatus） */
export type ZoteroServerStatus = "running" | "stopped" | "error";

/** get_zotero_config 返回（ZoteroConfigPublic） */
export interface ZoteroConfigPublic {
  enabled: boolean;
  port: number;
  autoRunPipeline: boolean;
  defaultPipelineId: string | null;
  /** 接收服务当前状态（保存热重启后的快照）：running | stopped | error */
  serverStatus: ZoteroServerStatus;
  /** serverStatus=error 时的失败原因（后端漂移容错字段，可能为 null） */
  serverMessage?: string | null;
  /** 实际监听端口（服务未运行时为 null；配置端口为 0 由系统分配时以实际值为准） */
  serverPort?: number | null;
}

/** save_zotero_config 入参中的配置体（后端嵌套 `{ config }` 接收） */
export interface ZoteroConfigInput {
  enabled: boolean;
  port: number;
  autoRunPipeline: boolean;
  defaultPipelineId: string | null;
}

// ---------------------------------------------------------------------------
// PicGo 图床（picgo 域：本机 PicGo Server 上传，camelCase 契约见任务 design.md §3.1）：
// 配置存 app_settings(picgo_config)；前端在 usePicgoConfig 内做字段漂移归一化。
// ---------------------------------------------------------------------------

/** 粘贴图片行为（pasteImageMode）：存到资源库（默认）| 直接上传图床 */
export type PicgoPasteImageMode = "library" | "upload";

/** get_picgo_config / save_picgo_config 返回（PicgoConfigPublic） */
export interface PicgoConfigPublic {
  /** PicGo Server 地址（默认 http://127.0.0.1:36677） */
  serverUrl: string;
  pasteImageMode: PicgoPasteImageMode;
}

/** save_picgo_config 入参（后端嵌套 `{ config }` 接收） */
export interface PicgoConfigInput {
  serverUrl: string;
  pasteImageMode: PicgoPasteImageMode;
}

/** upload_picgo_image 返回：云端 URL（供粘贴/批量/悬浮上传替换 resource:// 引用） */
export interface PicgoUploadResult {
  url: string;
}

/** test_picgo_connection 返回（不可达也返回 ok:false，不抛命令错误） */
export interface PicgoTestResult {
  ok: boolean;
  message: string;
}

// ---------------------------------------------------------------------------
// MCP 服务（mcp 域：外部 AI 客户端经 Streamable HTTP 只读查询本地资料，
// camelCase 契约见任务 design.md）：save 即热重启监听；前端在 useMcpConfig
// 内做字段漂移归一化。
// ---------------------------------------------------------------------------

/** MCP 服务运行状态（serverStatus）：running | stopped | error */
export type McpServerStatus = "running" | "stopped" | "error";

/** get_mcp_config / save_mcp_config 返回（McpConfigPublic） */
export interface McpConfigPublic {
  enabled: boolean;
  /** 监听端口（仅绑定 127.0.0.1，合法范围 1024–65535，默认 23170） */
  port: number;
  /** MCP 服务当前状态（保存热重启后的快照）：running | stopped | error */
  serverStatus: McpServerStatus;
  /** serverStatus=error 时的失败原因（后端漂移容错字段，可能为 null） */
  serverMessage?: string | null;
  /** 实际监听端口（服务未运行时为 null） */
  serverPort?: number | null;
}

/** save_mcp_config 入参中的配置体（后端嵌套 `{ config }` 接收） */
export interface McpConfigInput {
  enabled: boolean;
  port: number;
}

// ---------------------------------------------------------------------------
// 日记（diary 域：一天一篇的纯文件 markdown 存储，camelCase 契约见任务
// design.md §2.3）：文件存于库根 diary/<YYYY-MM-DD>.md，文件名即日期；
// 模板存于 diary/templates/<模板名>.md，文件名即模板名，均无 frontmatter。
// ---------------------------------------------------------------------------

/** 日记列表项（DiaryEntryMeta）：diary_list 返回，仅顶层日期文件 */
export interface DiaryEntryMeta {
  /** 条目日期（YYYY-MM-DD，与文件名一致） */
  entryDate: string;
  /** 文件 mtime（毫秒 epoch） */
  updatedAt: number;
}

/** 单篇日记（DiaryEntry）：diary_get 返回；不存在时 exists=false、content 为空串 */
export interface DiaryEntry {
  entryDate: string;
  exists: boolean;
  content: string;
  /** 文件 mtime（毫秒 epoch）；不存在时为 0 */
  updatedAt: number;
}

/** 日记模板（DiaryTemplate）：diary_templates_list 返回，文件名 = 模板名 */
export interface DiaryTemplate {
  name: string;
  content: string;
  /** 文件 mtime（毫秒 epoch） */
  updatedAt: number;
}

/** diary_save 入参（SaveDiaryInput）：同日重复保存即覆盖（file 域无版本冲突面） */
export interface SaveDiaryInput {
  entryDate: string;
  content: string;
}

/** diary_templates_save 入参（SaveDiaryTemplateInput） */
export interface SaveDiaryTemplateInput {
  name: string;
  content: string;
}

/** diary_delete / diary_templates_delete 返回（DeleteResult，幂等） */
export interface DiaryDeleteResult {
  deleted: boolean;
}

// ---------------------------------------------------------------------------
// 待办（todos 域：单文件 todos/todos.json 存储，camelCase 契约见任务
// design.md §1/§2.3）：数组自包含、原子写；type 为四象限枚举（serde
// kebab-case 字符串）；date 为 YYYY-MM-DD 或 null；时间戳为毫秒 epoch
// （与文件域 mtime 口径一致），由 store 生成。
// ---------------------------------------------------------------------------

/** 待办四象限类型（TodoType，serde rename_all = "kebab-case"） */
export type TodoType =
  | "important-urgent"
  | "important-not-urgent"
  | "urgent-not-important"
  | "normal";

/** 待办条目（TodoItem）：todos_list / todos_upsert 返回项（date 升序 null 最后 + createdAt 排序） */
export interface TodoItem {
  id: string;
  title: string;
  done: boolean;
  type: TodoType;
  /** 关联日期（YYYY-MM-DD）；未关联为 null */
  date: string | null;
  /** 创建时间（毫秒 epoch，store 生成） */
  createdAt: number;
  /** 最近更新时间（毫秒 epoch，store 生成） */
  updatedAt: number;
}

/** todos_upsert 入参（UpsertTodoInput）：id null = 新建；后端返回排序后全量列表 */
export interface UpsertTodoInput {
  id: string | null;
  title: string;
  done: boolean;
  type: TodoType;
  date: string | null;
}

/** todos_delete 返回（DeleteResult，幂等） */
export interface TodoDeleteResult {
  deleted: boolean;
}
