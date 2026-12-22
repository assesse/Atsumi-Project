import { useLayoutEffect, useRef, useState } from "react";

// The temporary Explore preference must not change the saved rail in other views.
export function useExploreRail(official: boolean, collapsed: boolean, toggle: () => void) {
  const shellRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    if (!official) {
      setExpanded(false);
      setReady(false);
      return;
    }
    if (ready) return;
    const shell = shellRef.current;
    let disposed = false;
    // Keep the ordinary grid transition until the first native view can be
    // presented. Recheck on cancellation (for example a mid-fold reversal).
    const settle = () => {
      if (disposed) return;
      const motions = [
        ...(shell?.getAnimations?.() ?? []),
        ...(shell?.querySelector(".brand-notch")?.getAnimations?.() ?? []),
      ].filter(a => "transitionProperty" in a &&
        (a.transitionProperty === "grid-template-columns" || a.transitionProperty === "transform") &&
        (a.playState === "running" || a.pending));
      if (!motions.length) {
        setReady(true);
        return;
      }
      void Promise.allSettled(motions.map(motion => motion.finished)).then(settle);
    };
    settle();
    return () => { disposed = true; };
  }, [official, expanded, ready]);

  return {
    shellRef,
    entering: official && !ready,
    collapsed: official ? !expanded : collapsed,
    toggle: official ? () => setExpanded(value => !value) : toggle,
    className: official && ready ? " has-explore-rail" : "",
  };
}
