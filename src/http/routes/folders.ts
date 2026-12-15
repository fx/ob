import type { Hono } from "hono";
import { createFolder } from "../../vault/folders.ts";
import { getParam } from "./params.ts";
import type { RouteDeps } from "./types.ts";

export function mountFolderRoutes(app: Hono, deps: RouteDeps): void {
  app.put("/v1/vaults/:slug/folders/:path{.+}", async (c) => {
    const slug = getParam(c, "slug");
    const result = await createFolder(deps, slug, getParam(c, "path"));
    return c.json(result);
  });
}
