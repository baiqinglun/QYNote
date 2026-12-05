import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  clampTagIntensity,
  DEFAULT_TAG_STYLE_PREFS,
  getTagPillAppearance,
  isTagColorKey,
  type TagColorKey,
  type TagColorMode,
  type TagPillAppearance,
  type TagStylePrefs,
} from "../lib/tagStyle";

const TAG_STYLE_STORAGE_KEY = "qynote-tag-style";

interface TagStyleContextValue {
  prefs: TagStylePrefs;
  setColorMode: (mode: TagColorMode) => void;
  setSingleColor: (color: TagColorKey) => void;
  setIntensity: (intensity: number) => void;
  resetTagStyle: () => void;
  getTagPillProps: (
    tag: string,
    options?: { active?: boolean; interactive?: boolean },
  ) => TagPillAppearance;
}

function loadTagStylePrefs(): TagStylePrefs {
  try {
    const raw = window.localStorage.getItem(TAG_STYLE_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_TAG_STYLE_PREFS;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return DEFAULT_TAG_STYLE_PREFS;
    }
    const record = parsed as Record<string, unknown>;
    return {
      colorMode:
        record.colorMode === "multi" || record.colorMode === "single"
          ? record.colorMode
          : DEFAULT_TAG_STYLE_PREFS.colorMode,
      singleColor: isTagColorKey(record.singleColor)
        ? record.singleColor
        : DEFAULT_TAG_STYLE_PREFS.singleColor,
      intensity:
        typeof record.intensity === "number"
          ? clampTagIntensity(record.intensity)
          : DEFAULT_TAG_STYLE_PREFS.intensity,
    };
  } catch {
    return DEFAULT_TAG_STYLE_PREFS;
  }
}

const TagStyleContext = createContext<TagStyleContextValue>({
  prefs: DEFAULT_TAG_STYLE_PREFS,
  setColorMode: () => {},
  setSingleColor: () => {},
  setIntensity: () => {},
  resetTagStyle: () => {},
  getTagPillProps: (tag, options) =>
    getTagPillAppearance(tag, DEFAULT_TAG_STYLE_PREFS, options),
});

/** 全局标签胶囊配色 Provider，将单色/多色与深浅偏好持久化至 localStorage。 */
export function TagStyleProvider({ children }: { children: ReactNode }): JSX.Element {
  const [prefs, setPrefs] = useState<TagStylePrefs>(loadTagStylePrefs);

  useEffect(() => {
    try {
      window.localStorage.setItem(TAG_STYLE_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // 忽略写入异常
    }
  }, [prefs]);

  const setColorMode = useCallback((colorMode: TagColorMode) => {
    setPrefs((prev) => ({ ...prev, colorMode }));
  }, []);

  const setSingleColor = useCallback((singleColor: TagColorKey) => {
    setPrefs((prev) => ({ ...prev, singleColor }));
  }, []);

  const setIntensity = useCallback((intensity: number) => {
    setPrefs((prev) => ({ ...prev, intensity: clampTagIntensity(intensity) }));
  }, []);

  const resetTagStyle = useCallback(() => {
    setPrefs(DEFAULT_TAG_STYLE_PREFS);
  }, []);

  const getTagPillProps = useCallback(
    (tag: string, options?: { active?: boolean; interactive?: boolean }) =>
      getTagPillAppearance(tag, prefs, options),
    [prefs],
  );

  const value = useMemo<TagStyleContextValue>(
    () => ({
      prefs,
      setColorMode,
      setSingleColor,
      setIntensity,
      resetTagStyle,
      getTagPillProps,
    }),
    [prefs, setColorMode, setSingleColor, setIntensity, resetTagStyle, getTagPillProps],
  );

  return <TagStyleContext.Provider value={value}>{children}</TagStyleContext.Provider>;
}

/** 读取与更新标签胶囊配色偏好。 */
export function useTagStyle(): TagStyleContextValue {
  return useContext(TagStyleContext);
}
