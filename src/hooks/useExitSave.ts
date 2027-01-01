import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { hasExitFlushes, runExitFlushes } from "../lib/autoSave";
import { editingDraft, preserveDraft } from "./useAutoSave";
import { api } from "../lib/api";

type Proceed = () => void | Promise<void>;

export function useExitSave() {
  const [blocked, setBlocked] = useState<Proceed | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const guard = useCallback(async (proceed: Proceed, explicit = false) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      if (await runExitFlushes(explicit)) {
        setBlocked(null);
        await proceed();
      } else {
        setBlocked(() => proceed);
        setMessage("仍有内容未保存。请检查编辑器中的提示，或重试保存后继续。");
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const win = getCurrentWindow();
    const closePromise = win.onCloseRequested((event) => {
      if (!hasExitFlushes()) return;
      event.preventDefault();
      void guard(() => win.destroy());
    });
    const onPageHide = () => { void runExitFlushes(); };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      void closePromise.then((unlisten) => unlisten());
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [guard]);

  const exportCopy = async () => {
    const value = editingDraft();
    if (!value) return;
    setBusy(true);
    try {
      const folder = await api.pickLibraryFolder();
      if (folder) setMessage("草稿已导出到 " + await api.exportDraft(folder, value));
    } catch (error) {
      setMessage("导出失败，当前编辑内容仍保留。" + String(error));
    } finally {
      setBusy(false);
    }
  };
  const leaveWithDraft = async (proceed: Proceed) => {
    setBusy(true);
    try {
      await preserveDraft();
      setBlocked(null);
      await proceed();
    } catch (error) {
      setMessage("草稿保存失败，请继续编辑或导出副本。" + String(error));
    } finally {
      setBusy(false);
    }
  };
  return { guard, blocked, message, busy, exportCopy, leaveWithDraft, cancel: () => setBlocked(null) };
}
