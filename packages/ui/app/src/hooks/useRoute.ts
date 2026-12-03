// The current view and Project, read from the hash and kept in step with Back and Forward.
// The hash is "#/<view>", or "#/p/<name>/<view>" with a Project (MET-410).
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  hashProject,
  hrefFor,
  parseRoute,
  projectHref,
  type Route,
  type View,
} from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";

export function useRoute() {
  const [hash, setHash] = useState(() => location.hash);
  useEffect(() => {
    const onHash = () => setHash(location.hash);
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  const route = useMemo<Route>(() => parseRoute(hash, ROUTES), [hash]);
  const project = hashProject(hash);
  /** Opens a view under the Project the hash names now. */
  const go = useCallback((next: Route | { view: View }) => {
    const href = hrefFor(next, ROUTES, hashProject(location.hash));
    if (location.hash !== href) location.hash = href;
  }, []);
  /**
   * Opens the same view under another Project. `replace` fixes the address in place, with no
   * history entry: a fallback or a hash that named no Project.
   */
  const goProject = useCallback((name: string | undefined, replace = false) => {
    const href = projectHref(location.hash, name);
    if (location.hash === href) return;
    if (replace) {
      history.replaceState(history.state, "", href);
      setHash(location.hash);
    } else {
      location.hash = href;
    }
  }, []);
  return { route, project, go, goProject };
}
