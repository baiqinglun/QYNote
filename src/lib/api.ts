// Tauri invoke 封装：唯一的 IPC 出口（design.md §1）。
// 命令错误统一转换为 AppError（保留 code / currentVersion）。

import { invoke } from "@tauri-apps/api/core";
import {
  AppError,
  type CreateNoteInput,
  type NoteDetail,
  type NoteKind,
  type NoteSummary,
  type RecoveryReport,
  type SaveInput,
  type SaveResult,
  type AppErrorPayload,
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

export const api = {
  createNote(input: CreateNoteInput): Promise<NoteDetail> {
    return call<NoteDetail>("create_note", { input });
  },
  listNotes(kind?: NoteKind): Promise<NoteSummary[]> {
    return call<NoteSummary[]>("list_notes", { kind: kind ?? null });
  },
  getNote(id: string): Promise<NoteDetail> {
    return call<NoteDetail>("get_note", { id });
  },
  saveNote(input: SaveInput): Promise<SaveResult> {
    return call<SaveResult>("save_note", { input });
  },
  deleteNote(id: string): Promise<void> {
    return call<void>("delete_note", { id });
  },
  getRecoveryReport(): Promise<RecoveryReport> {
    return call<RecoveryReport>("get_recovery_report");
  },
};
