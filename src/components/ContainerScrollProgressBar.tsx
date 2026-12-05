import { useEffect, type RefObject } from "react";
import { useScrollProgress } from "../hooks/useScrollProgress";
import { ScrollProgressBar } from "./ScrollProgressBar";

interface Props {
  containerRef: RefObject<HTMLElement>;
  contentKey: string;
  label: string;
}

/** Keep frequent scroll updates local to the progress bar. */
export function ContainerScrollProgressBar({ containerRef, contentKey, label }: Props): JSX.Element {
  const { progress, scrollable, seekTo, handleScroll } = useScrollProgress(containerRef, contentKey);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        handleScroll();
      });
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      container.removeEventListener("scroll", onScroll);
    };
  }, [containerRef, handleScroll]);

  return <ScrollProgressBar progress={progress} scrollable={scrollable} onSeek={seekTo} label={label} />;
}
