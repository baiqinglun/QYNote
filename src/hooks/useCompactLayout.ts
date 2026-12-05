import { useSyncExternalStore } from "react";

// Keep in sync with Tailwind's lg breakpoint and compact.css.
const compactQuery = "(width < 1024px)";

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(compactQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function getSnapshot(): boolean {
  return window.matchMedia(compactQuery).matches;
}

export function useCompactLayout(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot);
}
