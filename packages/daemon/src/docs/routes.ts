// The Docs routes (MET-1045, D-093): three read-only GETs in their unscoped form. app.ts
// passes them to projectRoutes, so /api/projects/<name>/docs... and the one-Project
// unscoped form both work. See docs/API.md.
import type { DocsFileBody, DocsSearchAnswer, DocsTree } from "@harnessd/shared";
import { HttpError, type Route } from "../server/router.ts";
import { DocsError, type DocsReader } from "./docs.ts";

async function answer<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DocsError) throw new HttpError(error.status, error.code, error.message);
    throw error;
  }
}

/** GET /api/docs, GET /api/docs/file?root=&path= and GET /api/docs/search?q=. */
export function docsRoutes(reader: DocsReader): Route[] {
  return [
    {
      method: "GET",
      path: "/api/docs",
      handler: (): Promise<DocsTree> => answer(() => reader.tree()),
    },
    {
      method: "GET",
      path: "/api/docs/file",
      handler: ({ query }): Promise<DocsFileBody> =>
        answer(() => reader.file(query?.get("root"), query?.get("path"))),
    },
    {
      method: "GET",
      path: "/api/docs/search",
      handler: ({ query }): Promise<DocsSearchAnswer> =>
        answer(async () => ({ hits: await reader.search(query?.get("q")) })),
    },
  ];
}
