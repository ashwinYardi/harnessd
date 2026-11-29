// The current view, read from the hash and kept in step with Back and Forward.
import { useCallback, useEffect, useState } from "react";
import { hrefFor, parseRoute, type Route, type View } from "../lib/route.ts";
import { ROUTES } from "../routes.tsx";

export function useRoute() {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash, ROUTES));
  useEffect(() => {
    const onHash = () => setRoute(parseRoute(location.hash, ROUTES));
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, []);
  const go = useCallback((next: Route | { view: View }) => {
    if (location.hash !== hrefFor(next, ROUTES)) location.hash = hrefFor(next, ROUTES);
  }, []);
  return { route, go };
}
