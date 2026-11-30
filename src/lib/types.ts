// 与 Rust 端 serde 结构对齐的类型（serde 全部 rename_all = "camelCase"）。
// 字段一一对照 src-tauri/src/notes/model.rs，两端同文件对照修改（design.md §10）。

export type NoteKind = "card" | "long";

export type NoteStatus = "draft" | "archived";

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
  content: string;
  tags: string[];
}

/** create_note 入参（CreateNoteInput） */
export interface CreateNoteInput {
  kind: NoteKind;
  title: string;
  content?: string;
  tags?: string[];
}

/** save_note 入参：baseVersion 为读取时的保存版本，用于并发冲突检测（SaveInput） */
export interface SaveInput {
  id: string;
  baseVersion: number;
  title: string;
  kind: NoteKind;
  status?: NoteStatus;
  content: string;
  tags?: string[];
}

/** save_note 返回（SaveResult） */
export interface SaveResult {
  id: string;
  saveVersion: number;
  savedAt: string;
}

/** 恢复冲突项（RecoveryConflict） */
export interface RecoveryConflict {
  noteId: string;
  expectedNewHash: string;
  expectedPreviousHash: string;
  actualHash: string;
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
