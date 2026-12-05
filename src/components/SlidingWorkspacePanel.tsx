import { motion, useReducedMotion } from "motion/react";
import { workspaceEnter, workspaceExit } from "../lib/motionTiming";
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

interface Props {
  open: boolean;
  panel: "navigation" | "inspector" | "ai";
  floating?: boolean;
  children: ReactNode;
}

const panelWidth = { navigation: "13rem", inspector: "18rem", ai: "21.25rem" };

export function SlidingWorkspacePanel({ open, panel, floating = false, children }: Props): JSX.Element {
  const slotRef = useRef<HTMLDivElement>(null);
  const [retained, setRetained] = useState(open);
  const reducedMotion = useReducedMotion();

  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (slot) slot.inert = !open;
    if (open || reducedMotion) setRetained(open);
  }, [open, reducedMotion]);

  return (
    <motion.div
      ref={slotRef}
      className="sliding-workspace-panel"
      data-panel={panel}
      data-open={open}
      data-floating={floating || undefined}
      aria-hidden={!open}
      initial={false}
      style={{ "--qynote-panel-width": panelWidth[panel] } as CSSProperties}
      animate={{ width: open && !floating ? panelWidth[panel] : "0rem", opacity: open || !floating ? 1 : 0 }}
      transition={reducedMotion ? { duration: 0 } : open ? workspaceEnter : workspaceExit}
      onAnimationComplete={() => {
        if (!open) setRetained(false);
      }}
    >
      {(open || retained) && <div className="sliding-workspace-panel-content">{children}</div>}
    </motion.div>
  );
}
