import { useCallback, useEffect, useState } from "react";
import type { EditorMode, GridDensity, ResourceViewMode } from "../lib/constants";

export type InspectorTab = "properties" | "outline" | "links" | "changelog";
export type InspectorPlacement = "docked" | "floating";

export interface LayoutPrefs {
  railCollapsed: boolean;
  editorMode: EditorMode;
  gridDensity: GridDensity;
  resourceViewMode: ResourceViewMode;
  inspectorOpen: boolean;
  inspectorPlacement: InspectorPlacement;
  inspectorTab: InspectorTab;
  aiPanelOpen: boolean;
  latexHintsEnabled: boolean;
}

const LAYOUT_STORAGE_KEY = "qynote-layout";

const DEFAULT_PREFS: LayoutPrefs = {
  railCollapsed: false,
  editorMode: "edit",
  gridDensity: "comfortable",
  resourceViewMode: "grid",
  inspectorOpen: true,
  inspectorPlacement: "docked",
  inspectorTab: "properties",
  aiPanelOpen: false,
  latexHintsEnabled: true,
};

function isEditorMode(value: unknown): value is EditorMode {
  return value === "edit" || value === "split" || value === "preview";
}

function isGridDensity(value: unknown): value is GridDensity {
  return value === "comfortable" || value === "compact";
}

function isResourceViewMode(value: unknown): value is ResourceViewMode {
  return value === "grid" || value === "list";
}

function isInspectorTab(value: unknown): value is InspectorTab {
  return value === "properties" || value === "outline" || value === "links" || value === "changelog";
}

function loadLayoutPrefs(): LayoutPrefs {
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_PREFS;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return DEFAULT_PREFS;
    }
    const record = parsed as Record<string, unknown>;
    return {
      railCollapsed: typeof record.railCollapsed === "boolean" ? record.railCollapsed : false,
      editorMode: isEditorMode(record.editorMode) ? record.editorMode : "edit",
      gridDensity: isGridDensity(record.gridDensity) ? record.gridDensity : "comfortable",
      resourceViewMode: isResourceViewMode(record.resourceViewMode)
        ? record.resourceViewMode
        : "grid",
      inspectorOpen: typeof record.inspectorOpen === "boolean" ? record.inspectorOpen : true,
      inspectorPlacement: record.inspectorPlacement === "floating" ? "floating" : "docked",
      inspectorTab: isInspectorTab(record.inspectorTab) ? record.inspectorTab : "properties",
      aiPanelOpen: typeof record.aiPanelOpen === "boolean" ? record.aiPanelOpen : false,
      latexHintsEnabled:
        typeof record.latexHintsEnabled === "boolean" ? record.latexHintsEnabled : true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** 界面壳层布局偏好，持久化至 localStorage。 */
export function useLayoutPrefs(): {
  prefs: LayoutPrefs;
  isFocusMode: boolean;
  setRailCollapsed: (collapsed: boolean) => void;
  setEditorMode: (mode: EditorMode) => void;
  setGridDensity: (density: GridDensity) => void;
  setResourceViewMode: (mode: ResourceViewMode) => void;
  setInspectorOpen: (open: boolean) => void;
  setInspectorPlacement: (placement: InspectorPlacement) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setAiPanelOpen: (open: boolean) => void;
  setLatexHintsEnabled: (enabled: boolean) => void;
  toggleFocusMode: () => void;
} {
  const [prefs, setPrefs] = useState<LayoutPrefs>(loadLayoutPrefs);

  useEffect(() => {
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // 忽略写入异常
    }
  }, [prefs]);

  const setRailCollapsed = useCallback((railCollapsed: boolean) => {
    setPrefs((prev) => ({ ...prev, railCollapsed }));
  }, []);

  const setEditorMode = useCallback((editorMode: EditorMode) => {
    setPrefs((prev) => ({ ...prev, editorMode }));
  }, []);

  const setGridDensity = useCallback((gridDensity: GridDensity) => {
    setPrefs((prev) => ({ ...prev, gridDensity }));
  }, []);

  const setResourceViewMode = useCallback((resourceViewMode: ResourceViewMode) => {
    setPrefs((prev) => ({ ...prev, resourceViewMode }));
  }, []);

  const setInspectorOpen = useCallback((inspectorOpen: boolean) => {
    setPrefs((prev) => ({ ...prev, inspectorOpen }));
  }, []);

  const setInspectorPlacement = useCallback((inspectorPlacement: InspectorPlacement) => {
    setPrefs((prev) => ({ ...prev, inspectorPlacement }));
  }, []);

  const setInspectorTab = useCallback((inspectorTab: InspectorTab) => {
    setPrefs((prev) => ({ ...prev, inspectorTab }));
  }, []);

  const setAiPanelOpen = useCallback((aiPanelOpen: boolean) => {
    setPrefs((prev) => ({ ...prev, aiPanelOpen }));
  }, []);

  const setLatexHintsEnabled = useCallback((latexHintsEnabled: boolean) => {
    setPrefs((prev) => ({ ...prev, latexHintsEnabled }));
  }, []);

  const toggleFocusMode = useCallback(() => {
    setPrefs((prev) => ({
      ...prev,
      railCollapsed: !prev.railCollapsed,
    }));
  }, []);

  return {
    prefs,
    isFocusMode: prefs.railCollapsed,
    setRailCollapsed,
    setEditorMode,
    setGridDensity,
    setResourceViewMode,
    setInspectorOpen,
    setInspectorPlacement,
    setInspectorTab,
    setAiPanelOpen,
    setLatexHintsEnabled,
    toggleFocusMode,
  };
}
