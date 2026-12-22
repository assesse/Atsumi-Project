import { useLayoutEffect, useState } from "react";

// The temporary Explore preference must not change the saved rail in other views.
export function useExploreRail(official: boolean, collapsed: boolean, toggle: () => void) {
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => { if (!official) setExpanded(false); }, [official]);
  return {
    collapsed: official ? !expanded : collapsed,
    toggle: official ? () => setExpanded(value => !value) : toggle,
    className: official ? " has-explore-rail" : "",
  };
}
